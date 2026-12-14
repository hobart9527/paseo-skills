// Deterministic Continuous-Flow Execution Supervisor (ADR-0010 + ADR-0011).
// Runs event-driven ready-frontier scheduling via lib/schedule.mjs without wave barriers,
// applies role/cost routing + retry escalation, heals deterministic faults at zero token cost,
// serializes merge-task onto integration/<change>, and supports --auto-final closure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runGit, primaryWorktree, repoTopLevel, gitDirOf } from './git.mjs';
import { parseTasks, graphErrors, isFileWithinScopes, computeWaves } from './tasks.mjs';
import { readyIds, mergeDeps, pathWithin, LIVE_MODEL } from './schedule.mjs';
import { recommendedWorkerRole } from './roles.mjs';
import { readRepoAutoFixCmd } from './verify-policy.mjs';
import { runShell } from './verify-runner.mjs';
import { recordReview } from './review-record.mjs';
import { recordEvent } from './telemetry.mjs';
import {
  ensureLocalWorkspaceAsync, dispatchPaseoAgentAsync, waitPaseoAgentAsync,
  sendPaseoPromptAsync, getPaseoAgentLogsAsync, resolveProfileForRole, parseReviewVerdict,
} from './paseo.mjs';

const execFileAsync = promisify(execFile);
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = (name) => path.join(SKILL_DIR, name);
const RECOVERABLE_WORKER_EXIT = new Set([1, 20, 30, 31, 34, 36, 38, 39]);
const IN_PLACE_STEER_EXITS = new Set([1, 20, 30, 31, 34, 36, 39]);
const ROLE_LABELS = { gongbu: 'gongbu', gaogong: 'gaogong', jiangzuo: 'jiangzuo', ceshi: 'ceshi' };

const HINT_BY_CODE = {
  20: 'Fix the failing Verify command without altering frozen tests.',
  30: 'Revert/move out-of-scope edits so every changed file sits strictly inside your frozen Write scope.',
  31: 'Commit clean changes inside this task worktree with valid Pipeline-Author / Pipeline-Role trailers.',
  34: 'Base drifted; sync cleanly from integration branch and re-verify.',
  36: 'Install/hydrate missing dependencies in this worktree without weakening tests.',
  38: 'Restore modified pre-existing / ceshi Red tests to match base semantics.',
  39: 'Your new/modified tests passed against base without changing prod behavior (TAUTOLOGICAL_ORACLE). Tighten tests to assert the actual new behavior.',
};

function runNodeSync(scriptPath, args, { cwd, env } = {}) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], { cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env });
  let json = null;
  if (args.includes('--json') && res.stdout) try { json = JSON.parse(res.stdout); } catch {}
  return { status: res.status ?? 1, stdout: res.stdout || '', stderr: res.stderr || '', json };
}

async function runNodeAsync(scriptPath, args, { cwd, env } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env, maxBuffer: 4 * 1024 * 1024,
    });
    const out = stdout || '';
    let json = null;
    if (args.includes('--json') && out) try { json = JSON.parse(out); } catch {}
    return { status: 0, stdout: out, stderr: stderr || '', json };
  } catch (err) {
    const out = err.stdout || '';
    let json = null;
    if (args.includes('--json') && out) try { json = JSON.parse(out); } catch {}
    return { status: typeof err.code === 'number' ? err.code : 1, stdout: out, stderr: err.stderr || err.message || '', json };
  }
}

export function resolveExecutionMode(changeDir, requestedMode = 'auto') {
  if (requestedMode === 'light' || requestedMode === 'full') return requestedMode;
  try {
    if (/^schema:\s*paseo-tier2\s*$/m.test(fs.readFileSync(path.join(changeDir, '.openspec.yaml'), 'utf8'))) return 'light';
  } catch {}
  return !fs.existsSync(path.join(changeDir, 'proposal.md')) && !fs.existsSync(path.join(changeDir, 'acceptance.md')) ? 'light' : 'full';
}

const defaultPaseoDriver = () => ({
  ensureWorkspace: ensureLocalWorkspaceAsync,
  dispatchAgent: dispatchPaseoAgentAsync,
  waitAgent: waitPaseoAgentAsync,
  sendPrompt: sendPaseoPromptAsync,
  getAgentLogs: getPaseoAgentLogsAsync,
});

function buildSteerMessage({ task, checkResult, strictOracle }) {
  const diagnostic = `${checkResult.stderr}\n${checkResult.stdout}`.trim().slice(-2400);
  return [
    `[supervisor steer] \`worker-check\` failed for ${task.id} (exit=${checkResult.status}${strictOracle ? ', --strict-oracle' : ''}).`,
    `Required fix: ${HINT_BY_CODE[checkResult.status] || 'Resolve every reported failure, commit cleanly in this worktree, and re-verify.'}`,
    '', 'Worker-check output:', '```', diagnostic, '```', '',
    `Run \`worker-check\` (${task.id}) until exit 0 before replying.`,
  ].join('\n');
}

function resolveWriterUuid({ taskWorktree, baseSha, agentId, customOutcome, driver }) {
  if (agentId) return agentId;
  if (customOutcome?.agentId) return customOutcome.agentId;
  if (driver?.defaultAgentId) return driver.defaultAgentId;
  const range = baseSha ? `${baseSha}..HEAD` : '-n 5';
  const res = runGit(taskWorktree, ['log', '--format=%(trailers:key=Pipeline-Author,valueonly)', ...(baseSha ? [range] : ['-n', '5'])]);
  const found = res.status === 0 ? res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : null;
  return found || null;
}

function dirtyFilesList(taskWorktree) {
  const res = runGit(taskWorktree, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (res.status !== 0 || !res.stdout) return [];
  const parts = res.stdout.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i].slice(0, 2);
    const file = parts[i].slice(3).replace(/\\/g, '/');
    if (file) files.push(file);
    if (code[0] === 'R' || code[0] === 'C') i += 1;
  }
  return files;
}

function readWorktreeGuard(taskWorktree) {
  const gDir = gitDirOf(taskWorktree);
  if (!gDir) return null;
  try { return JSON.parse(fs.readFileSync(path.join(gDir, 'paseo-task-guard.json'), 'utf8')); } catch { return null; }
}

function allDirtyFilesSafeForCommit(taskWorktree, task, change) {
  const files = dirtyFilesList(taskWorktree);
  if (!files.length) return false;
  const guard = readWorktreeGuard(taskWorktree);
  const immutable = new Set(guard?.immutablePaths || []);
  return files.every((f) => !f.startsWith(`openspec/changes/${change}/`) && !immutable.has(f) && isFileWithinScopes(f, task.scope));
}

function commitWorktreeChanges(taskWorktree, msg, role, writerUuid) {
  const add = runGit(taskWorktree, ['add', '-A']);
  if (add.status !== 0) return false;
  const res = runGit(taskWorktree, ['commit', '-qm', msg, '-m', `Pipeline-Role: ${role}`], {
    env: { ...process.env, PASEO_AGENT_ID: writerUuid },
  });
  return res.status === 0;
}

async function tryDeterministicHeal({ task, change, taskWorktree, baseSha, originRoot, checkRes, activeRole, writerUuid }) {
  if (!checkRes || checkRes.status === 0) return null;
  const combined = `${checkRes.stderr}\n${checkRes.stdout}`;

  if (checkRes.status === 1 && /uncommitted changes/i.test(combined)) {
    if (writerUuid && allDirtyFilesSafeForCommit(taskWorktree, task, change)) {
      if (commitWorktreeChanges(taskWorktree, `chore(${task.id}): auto-commit in-scope worker edits`, activeRole, writerUuid)) {
        return 'auto_commit_dirty';
      }
    }
    return null;
  }

  if (checkRes.status === 36) {
    const hyd = await runNodeAsync(script('pipeline-run.mjs'), ['hydrate', taskWorktree, '--json'], { cwd: taskWorktree });
    return hyd.status === 0 && hyd.json?.ok ? 'hydrate_deps' : null;
  }

  if (checkRes.status === 34) {
    if (dirtyFilesList(taskWorktree).length > 0 || !writerUuid) return null;
    const intBranch = `integration/${change}`;
    if (runGit(taskWorktree, ['merge-base', '--is-ancestor', intBranch, 'HEAD']).status !== 0) {
      const m = runGit(taskWorktree, ['merge', '--no-ff', '--no-commit', intBranch], { env: { ...process.env, GIT_EDITOR: 'true' } });
      if (m.status === 0 && commitWorktreeChanges(taskWorktree, `chore(${task.id}): sync ${intBranch}`, activeRole, writerUuid)) {
        return 'sync_base_drift';
      }
      runGit(taskWorktree, ['merge', '--abort']);
    }
    return null;
  }

  if (checkRes.status === 20 && /STATIC_CHECK_FAILED/.test(combined)) {
    const autoFix = readRepoAutoFixCmd(originRoot);
    if (!autoFix || !writerUuid) return null;
    const fixRes = await runShell(autoFix.command, { cwd: taskWorktree, timeout: 60_000, capture: true });
    if (fixRes.status !== 0) return null;
    if (dirtyFilesList(taskWorktree).length === 0) return 'auto_fix_static';
    if (allDirtyFilesSafeForCommit(taskWorktree, task, change)
      && commitWorktreeChanges(taskWorktree, `chore(${task.id}): auto-fix static check`, activeRole, writerUuid)) {
      return 'auto_fix_static';
    }
    return null;
  }
  return null;
}

async function runDeterministicHealers({ task, change, taskWorktree, baseSha, originRoot, checkRes, activeRole, writerUuid, wcArgs, resolvedMode }) {
  const healed = [];
  let current = checkRes;
  for (let pass = 0; pass < 2 && current.status !== 0; pass += 1) {
    const action = await tryDeterministicHeal({ task, change, taskWorktree, baseSha, originRoot, checkRes: current, activeRole, writerUuid });
    if (!action || healed.includes(action)) break;
    healed.push(action);
    current = await runNodeAsync(script('worker-check.mjs'), wcArgs, { cwd: taskWorktree });
  }
  if (healed.length) {
    recordEvent('supervisor_heal', {
      tier: resolvedMode === 'light' ? '2' : '3', ok: current.status === 0,
      reasonCode: healed.join('+'), count: healed.length, repo: originRoot,
    }, { cwd: originRoot });
  }
  return { checkRes: current, healed };
}

function profileLaunchArgs(roleName) {
  const prof = resolveProfileForRole(roleName) || resolveProfileForRole('gongbu') || resolveProfileForRole('worker');
  return prof ? { provider: prof.provider, model: prof.model, thinkingOptionId: prof.thinkingOptionId, modeId: prof.modeId } : {};
}

async function dispatchPaseoRole({ driver, roleName, task, change, taskWorktree, prompt, labels = {} }) {
  const ws = await driver.ensureWorkspace(taskWorktree, { title: `[${change}] ${task.id}` });
  if (!ws?.ok) return { ok: false, exit: 3, error: ws?.error || 'workspace setup failed' };
  const hints = profileLaunchArgs(roleName);
  const disp = await driver.dispatchAgent({
    role: ROLE_LABELS[roleName] || roleName, ...hints,
    title: `[Pipeline] ${roleName} ${task.id} ${change}`.slice(0, 60), prompt,
    workspaceId: ws.workspaceId, cwd: taskWorktree,
    labels: { 'pipeline.change': change, 'pipeline.task': task.id, 'pipeline.role': roleName, ...labels },
  });
  if (!disp?.ok || !disp.agentId) return { ok: false, exit: 1, error: disp?.error || 'dispatch failed' };
  return { ok: true, agentId: disp.agentId };
}

async function runSingleTask({
  task, change, intChangeDir, taskWorktree, taskBranch, baseSha, repoRoot, originRoot,
  briefRepoRoot = null, initialPrompt = null,
  strictOracle, maxSteers, timeoutMs, pollTimeoutSec, driver, resolvedMode, worktreeRoot, initialRole, initialBriefKind,
}) {
  const customMode = typeof driver.runTask === 'function';
  let activeRole = initialRole || (driver.selectRole ? driver.selectRole(task) : recommendedWorkerRole(task));
  let escalated = false;
  let agentId = null;
  let lastOutcome = null;
  let dispatchErr = null;
  let initExit = 1;
  const healedAll = [];

  if (initialBriefKind === 'tester' && (!customMode || driver.supportsRedPhase === true)) {
    const redBrief = await runNodeAsync(script('brief.mjs'), ['tester', '--change', change, '--repo', repoRoot, '--task', task.id, '--base', baseSha || 'HEAD', '--json'], { cwd: repoRoot });
    const redPrompt = redBrief.json?.prompt || `Write failing Red tests for ${task.id}: ${task.title}`;
    if (customMode) {
      await driver.runTask({
        task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha,
        brief: redPrompt, attempt: 0, phase: 'red', role: 'ceshi', steerFeedback: null, strictOracle, escalated: false,
      });
    } else {
      const redDisp = await dispatchPaseoRole({ driver, roleName: 'ceshi', task, change, taskWorktree, prompt: redPrompt });
      if (!redDisp.ok) { dispatchErr = redDisp.error; initExit = redDisp.exit; }
      else {
        const waited = await driver.waitAgent(redDisp.agentId, { timeoutSeconds: pollTimeoutSec });
        if (waited?.status === 'permission' || waited?.status === 'error') dispatchErr = waited.message || waited.error || waited.status;
      }
    }
    if (!dispatchErr) {
      const rePrep = await runNodeAsync(script('pipeline-run.mjs'), ['prepare-task', intChangeDir, task.id, '--worktree-root', worktreeRoot, '--json'], { cwd: taskWorktree });
      if (rePrep.json?.role && rePrep.json.role !== 'ceshi') activeRole = rePrep.json.role;
    }
  } else if (activeRole === 'ceshi' && customMode && !driver.supportsRedPhase) {
    activeRole = driver.selectRole ? driver.selectRole(task) : recommendedWorkerRole(task);
  }

  const briefRoot = briefRepoRoot || repoRoot;
  let cachedInitialPrompt = typeof initialPrompt === 'string' && initialPrompt.trim() ? initialPrompt : null;
  const renderWorkerBrief = async () => {
    if (cachedInitialPrompt) {
      const p = cachedInitialPrompt;
      cachedInitialPrompt = null;
      return p;
    }
    const res = await runNodeAsync(script('brief.mjs'), ['worker', '--change', change, '--repo', briefRoot, '--task', task.id, '--base', baseSha || 'HEAD', '--json'], { cwd: briefRoot });
    if (res.json?.prompt) return res.json.prompt;
    if (briefRoot !== repoRoot) {
      const fallback = await runNodeAsync(script('brief.mjs'), ['worker', '--change', change, '--repo', repoRoot, '--task', task.id, '--base', baseSha || 'HEAD', '--json'], { cwd: repoRoot });
      if (fallback.json?.prompt) return fallback.json.prompt;
    }
    return `Implement ${task.id}: ${task.title}\nScope: ${task.scope.join(', ')}\nVerify: ${task.verify}`;
  };

  if (!dispatchErr) {
    const briefPrompt = await renderWorkerBrief();
    if (customMode) {
      lastOutcome = await driver.runTask({
        task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha,
        brief: briefPrompt, attempt: 1, phase: 'impl', role: activeRole, steerFeedback: null, strictOracle, escalated: false,
      });
      if (lastOutcome?.agentId) agentId = lastOutcome.agentId;
    } else {
      const implDisp = await dispatchPaseoRole({ driver, roleName: activeRole, task, change, taskWorktree, prompt: briefPrompt });
      if (!implDisp.ok) { dispatchErr = implDisp.error; initExit = implDisp.exit; }
      else {
        agentId = implDisp.agentId;
        const waited = await driver.waitAgent(agentId, { timeoutSeconds: pollTimeoutSec });
        if (waited?.status === 'permission' || waited?.status === 'error') dispatchErr = waited.message || waited.error || waited.status;
      }
    }
  }

  const outcome = (ok, steered, exitCode, diagnostic, extra = {}) => ({
    taskId: task.id, role: activeRole, escalated, ...(agentId ? { agentId } : {}),
    branch: taskBranch, worktree: taskWorktree, ok, steered, healed: healedAll, exitCode, diagnostic, ...extra,
  });
  if (dispatchErr) return outcome(false, 0, initExit, dispatchErr);

  const wcArgs = [intChangeDir, task.id, '--timeout', String(timeoutMs), ...(strictOracle ? ['--strict-oracle'] : [])];
  const runHealLoop = async (res) => {
    const writerUuid = resolveWriterUuid({ taskWorktree, baseSha, agentId, customOutcome: lastOutcome, driver });
    const h = await runDeterministicHealers({
      task, change, taskWorktree, baseSha, originRoot, checkRes: res, activeRole, writerUuid, wcArgs, resolvedMode,
    });
    healedAll.push(...h.healed);
    return h.checkRes;
  };

  let checkRes = await runHealLoop(await runNodeAsync(script('worker-check.mjs'), wcArgs, { cwd: taskWorktree }));
  let steered = 0;
  while (checkRes.status !== 0 && RECOVERABLE_WORKER_EXIT.has(checkRes.status) && steered < maxSteers) {
    steered += 1;
    const canSteerInPlace = steered === 1 && IN_PLACE_STEER_EXITS.has(checkRes.status);
    let newlyEscalated = false;
    if (!canSteerInPlace && activeRole !== 'gaogong') {
      activeRole = 'gaogong';
      escalated = true;
      newlyEscalated = true;
    }
    const steerFeedback = buildSteerMessage({ task, checkResult: checkRes, strictOracle });
    if (customMode) {
      lastOutcome = await driver.runTask({
        task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha,
        brief: await renderWorkerBrief(), attempt: 1 + steered, phase: 'impl', role: activeRole, steerFeedback, strictOracle, escalated,
      });
      if (lastOutcome?.agentId) agentId = lastOutcome.agentId;
    } else {
      let steeredLive = false;
      if (!newlyEscalated && agentId && typeof driver.sendPrompt === 'function') {
        const sent = await driver.sendPrompt(agentId, steerFeedback, { wait: true, timeout: (pollTimeoutSec + 15) * 1000 });
        steeredLive = sent?.ok !== false;
      }
      if (!steeredLive) {
        if (activeRole !== 'gaogong') {
          activeRole = 'gaogong';
          escalated = true;
        }
        const escDisp = await dispatchPaseoRole({ driver, roleName: activeRole, task, change, taskWorktree, prompt: `${await renderWorkerBrief()}\n\n${steerFeedback}` });
        if (escDisp.ok) {
          agentId = escDisp.agentId;
          await driver.waitAgent(agentId, { timeoutSeconds: pollTimeoutSec });
        }
      }
    }
    checkRes = await runHealLoop(await runNodeAsync(script('worker-check.mjs'), wcArgs, { cwd: taskWorktree }));
  }

  const diag = checkRes.status === 0 ? '' : `${checkRes.stderr}\n${checkRes.stdout}`.trim().slice(-1200);
  return outcome(checkRes.status === 0, steered, checkRes.status, diag, customMode ? { agentResult: lastOutcome ?? null } : {});
}

function parseAutoReviewOutput(rawText, defaultReviewer = 'anchasi-auto') {
  let reviewerId = defaultReviewer;
  let parsedRev = parseReviewVerdict(rawText);
  try {
    const asJson = JSON.parse(rawText);
    if (asJson && typeof asJson.verdict === 'string') {
      parsedRev = { verdict: asJson.verdict.toUpperCase(), reason: String(asJson.reason || '') };
      if (asJson.reviewer) reviewerId = String(asJson.reviewer);
    }
  } catch {}
  return { ...parsedRev, reviewerId };
}

async function runFullAutoFinalClosure({
  change, intWorktree, intChangeDir, base, timeoutMs, pollTimeoutSec, driver, evidencePath, runAcceptanceFn,
}) {
  let curEvidence = evidencePath;
  let finalVerdict = null;
  let finalReviewer = 'anchasi-auto';
  let finalReason = '';
  let rounds = 0;

  for (let round = 1; round <= 2; round += 1) {
    rounds = round;
    const curHead = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
    const briefOut = runNodeSync(script('brief.mjs'), ['final', '--change', change, '--repo', intWorktree, '--base', base, '--json'], { cwd: intWorktree });
    const briefPrompt = briefOut.json?.prompt || `Review FINAL ${change} (${base}...${curHead}) and return VERDICT: PASS or BLOCKED.`;

    let rawText = '';
    let reviewerId = 'anchasi-auto';
    let dispatchErr = null;
    if (typeof driver.runFinalReview === 'function') {
      const res = await driver.runFinalReview({ change, intWorktree, intChangeDir, sha: curHead, base, brief: briefPrompt, round });
      rawText = typeof res === 'string' ? res : JSON.stringify(res || {});
    } else if (process.env.PIPELINE_AUTO_REVIEW_CMD) {
      const cmdRes = spawnSync('sh', ['-c', process.env.PIPELINE_AUTO_REVIEW_CMD], {
        cwd: intWorktree, encoding: 'utf8', input: briefPrompt,
        env: { ...process.env, PIPELINE_REVIEW_SHA: curHead, PIPELINE_REVIEW_BASE: base, PIPELINE_REVIEW_CWD: intWorktree, PIPELINE_REVIEW_ROUND: String(round) },
      });
      if (cmdRes.status !== 0) dispatchErr = (cmdRes.stderr || `exit ${cmdRes.status}`).trim();
      rawText = (cmdRes.stdout || '').trim();
      if (process.env.PIPELINE_AUTO_REVIEW_ID) reviewerId = process.env.PIPELINE_AUTO_REVIEW_ID;
    } else {
      const ws = await driver.ensureWorkspace(intWorktree, { title: `[${change}] FINAL` });
      const disp = ws?.ok ? await driver.dispatchAgent({
        role: 'anchasi', ...profileLaunchArgs('anchasi'), title: `[Pipeline] anchasi FINAL ${change}`.slice(0, 60),
        prompt: briefPrompt, workspaceId: ws.workspaceId, cwd: intWorktree, labels: { 'pipeline.change': change, 'pipeline.role': 'anchasi' },
      }) : null;
      if (!ws?.ok) dispatchErr = ws?.error || 'workspace setup failed';
      else if (!disp?.ok || !disp.agentId) dispatchErr = disp?.error || 'dispatch failed';
      else {
        reviewerId = disp.agentId;
        const waited = await driver.waitAgent(disp.agentId, { timeoutSeconds: pollTimeoutSec });
        if (!waited?.ok) dispatchErr = waited?.error || waited?.message || 'wait failed';
        const logs = driver.getAgentLogs ? await driver.getAgentLogs(disp.agentId, { tail: 20, filter: 'text' }) : { lastText: '' };
        rawText = logs?.lastText || waited?.message || '';
      }
    }

    const parsed = parseAutoReviewOutput(rawText, reviewerId);
    finalReviewer = parsed.reviewerId;
    finalVerdict = parsed.verdict;
    finalReason = parsed.reason || dispatchErr || '';

    if (!dispatchErr && ['PASS', 'BLOCKED', 'INCOMPLETE'].includes(finalVerdict)) {
      recordReview({
        cwd: intWorktree, mode: 'final', verdict: finalVerdict, reviewer: finalReviewer,
        sha: curHead, changeDir: intChangeDir, writeReviewMd: true, reason: finalReason,
      });
      const relReview = path.relative(intWorktree, path.join(intChangeDir, 'review.md'));
      if (runGit(intWorktree, ['status', '--porcelain', '--', relReview]).stdout.trim()) {
        runGit(intWorktree, ['add', relReview]);
        runGit(intWorktree, ['commit', '-qm', `chore(review): record FINAL ${finalVerdict}`]);
      }
    } else {
      finalVerdict = finalVerdict || 'INCOMPLETE';
      break;
    }
    if (finalVerdict === 'PASS' || round === 2 || finalVerdict !== 'BLOCKED') break;

    if (typeof driver.runFinalRepair === 'function') {
      await driver.runFinalRepair({ change, intWorktree, intChangeDir, sha: curHead, reason: finalReason, round });
    } else if (typeof driver.dispatchAgent === 'function') {
      const ws = await driver.ensureWorkspace(intWorktree, { title: `[${change}] FINAL-repair` });
      if (!ws?.ok) break;
      const intGitDir = gitDirOf(intWorktree);
      const guardPath = intGitDir ? path.join(intGitDir, 'paseo-task-guard.json') : null;
      let prevGuard = null;
      if (guardPath) {
        try { prevGuard = fs.readFileSync(guardPath, 'utf8'); } catch {}
        let repairScopes = [];
        try {
          const tPath = path.join(intChangeDir, 'tasks.md');
          if (fs.existsSync(tPath)) {
            repairScopes = [...new Set(parseTasks(fs.readFileSync(tPath, 'utf8')).tasks.flatMap((t) => t.scope || []))];
          }
        } catch {}
        fs.writeFileSync(guardPath, `${JSON.stringify({
          taskId: 'FINAL-repair',
          role: 'gaogong',
          change,
          scopes: repairScopes,
          immutablePaths: [],
        })}\n`);
      }
      let repairStopped = false;
      let repairFailure = null;
      try {
        const disp = await driver.dispatchAgent({
          role: 'gaogong', ...profileLaunchArgs('gaogong'), title: `[Pipeline] gaogong FINAL ${change}`.slice(0, 60),
          prompt: `Fix all FINAL blockers on ${intWorktree} (${change}) and commit with Pipeline-Role: gaogong:\n${finalReason}`,
          workspaceId: ws.workspaceId, cwd: intWorktree, labels: { 'pipeline.change': change, 'pipeline.role': 'gaogong' },
        });
        if (!disp?.ok || !disp.agentId) {
          repairStopped = true;
          repairFailure = `FINAL repair dispatch failed: ${disp?.error || 'no agentId'}`;
        } else {
          const waited = await driver.waitAgent(disp.agentId, { timeoutSeconds: pollTimeoutSec });
          const repairIdle = Boolean(waited?.ok) && (!waited.status || waited.status === 'idle' || waited.status === 'closed');
          if (!repairIdle) {
            repairFailure = `FINAL repair agent ${disp.agentId} did not finish cleanly (status=${waited?.status || 'unknown'}: ${waited?.error || waited?.message || 'wait failed'}); paseo-task-guard.json kept active`;
          } else {
            repairStopped = true;
          }
        }
      } finally {
        if (guardPath && repairStopped) {
          try {
            if (prevGuard !== null) fs.writeFileSync(guardPath, prevGuard);
            else fs.rmSync(guardPath, { force: true });
          } catch {}
        }
      }
      if (repairFailure) {
        return { kind: 'final_reviewed', ok: false, verdict: 'BLOCKED', rounds, reviewer: finalReviewer, reason: repairFailure, evidencePath: curEvidence, cp2Ready: false };
      }
    } else break;

    const acc = runAcceptanceFn();
    curEvidence = acc.evidencePath;
    if (!acc.ok) {
      return { kind: 'final_reviewed', ok: false, verdict: 'BLOCKED', rounds, reviewer: finalReviewer, reason: 'post-repair acceptance failed', evidencePath: curEvidence, cp2Ready: false };
    }
  }

  return {
    kind: 'final_reviewed', ok: finalVerdict === 'PASS', verdict: finalVerdict || 'INCOMPLETE',
    rounds, reviewer: finalReviewer, ...(finalReason ? { reason: finalReason } : {}),
    evidencePath: curEvidence, cp2Ready: finalVerdict === 'PASS',
  };
}

export async function runExecute({
  changeDir, mode = 'auto', workerCap = 3, maxSteers = 1, dryRun = false, once = false,
  strictOracle = false, autoFinal = false, base = 'main', pollTimeoutSec = 600, timeoutMs = 1_800_000, driver = null,
} = {}) {
  const absChangeDir = path.resolve(changeDir);
  if (!fs.existsSync(absChangeDir)) return { ok: false, error: `missing change directory: ${absChangeDir}` };
  const repoRoot = repoTopLevel(absChangeDir);
  if (!repoRoot) return { ok: false, error: `not a git repository: ${absChangeDir}` };

  const originRoot = primaryWorktree(repoRoot) || repoRoot;
  const change = path.basename(absChangeDir);
  const resolvedMode = resolveExecutionMode(absChangeDir, mode);
  const cap = Math.max(1, Number(workerCap) || 3);
  const steerLimit = Math.max(0, Number(maxSteers) ?? 1);
  const failOut = (extra) => ({ ok: false, mode: resolvedMode, change, repo: originRoot, ...extra });

  const freezeArgs = [absChangeDir, '--json'];
  if (resolvedMode === 'light') freezeArgs.push('--light');
  else if (dryRun && !fs.existsSync(path.join(absChangeDir, 'review.md'))) freezeArgs.push('--structural');
  const freezeRes = runNodeSync(script('freeze-check.mjs'), freezeArgs, { cwd: originRoot });
  const freezeSummary = freezeRes.json || { blocking: ['FREEZE_CHECK_INVALID'], waves: [], route: null };
  const freezeOk = freezeRes.status === 0;

  const rawTasks = fs.existsSync(path.join(absChangeDir, 'tasks.md')) ? fs.readFileSync(path.join(absChangeDir, 'tasks.md'), 'utf8') : '';
  const initialParsed = parseTasks(rawTasks);
  const initialDone = initialParsed.tasks.filter((t) => t.checked && t.done).map((t) => t.id);
  const initialReady = readyIds(initialParsed.tasks, initialDone, LIVE_MODEL);

  if (dryRun) {
    return {
      ok: freezeOk, dryRun: true, mode: resolvedMode, change, repo: originRoot,
      route: freezeSummary.route ?? null, waves: freezeSummary.waves || [],
      ready: initialReady, wouldDispatch: initialReady.slice(0, cap),
      blocking: freezeSummary.blocking || [], advisories: freezeSummary.advisories || [],
    };
  }
  if (!freezeOk) return failOut({ route: freezeSummary.route ?? null, blocking: freezeSummary.blocking || [], error: `freeze-check rejected ${change} (${resolvedMode})` });

  const runStartedAt = Date.now();
  const prepInt = await runNodeAsync(script('pipeline-run.mjs'), ['prepare-integration', absChangeDir, '--hydrate', '--json'], { cwd: originRoot });
  const intWorktreeRaw = prepInt.json?.worktree || prepInt.json?.integrationWorktree;
  if (prepInt.status !== 0 || !intWorktreeRaw) return failOut({ error: `prepare-integration failed: ${prepInt.stderr || prepInt.stdout}` });

  const intWorktree = fs.realpathSync(intWorktreeRaw);
  const absReal = fs.realpathSync(absChangeDir);
  const relChange = absReal.startsWith(`${intWorktree}${path.sep}`)
    ? path.relative(intWorktree, absReal)
    : path.relative(originRoot, absReal);
  const intChangeDir = path.join(intWorktree, relChange);
  const intTasksFile = path.join(intChangeDir, 'tasks.md');
  const worktreeRoot = path.join(originRoot, '.claude', 'worktrees');
  const activeDriver = driver || defaultPaseoDriver();

  const waveOf = new Map();
  for (const [w, ids] of computeWaves(initialParsed.tasks)) for (const id of ids) waveOf.set(id, w);

  const dispatched = new Set();
  const inFlight = new Map();
  const inFlightTasks = new Map();
  const pendingMerge = new Map();
  const taskOutcomesMap = new Map();
  const failedTasks = new Map();
  const waveBuckets = new Map();
  const ensureWave = (w) => waveBuckets.get(w) ?? waveBuckets.set(w, { wave: w, dispatched: [], merged: [], failed: [] }).get(w);
  let stalledReason = null;
  let mergingCount = 0;
  let mergeChain = Promise.resolve();
  let wakeMergeResolve = null;
  let mergeWakePromise = new Promise((r) => { wakeMergeResolve = r; });
  const signalMergeEvent = () => {
    const prev = wakeMergeResolve;
    mergeWakePromise = new Promise((r) => { wakeMergeResolve = r; });
    prev?.();
  };

  const scopesClash = (a, b) => (a.scope || []).some((x) => (b.scope || []).some((y) => pathWithin(x, y)));

  const enqueueMerge = (item) => {
    mergingCount += 1;
    mergeChain = mergeChain.then(async () => {
      const mRes = await runNodeAsync(script('pipeline-run.mjs'), [
        'merge', intChangeDir, item.task.id, '--timeout', String(timeoutMs), ...(strictOracle ? ['--strict-oracle'] : []),
      ], { cwd: intWorktree });
      const wb = ensureWave(waveOf.get(item.task.id) || 1);
      if (mRes.status === 0) {
        wb.merged.push(item.task.id);
        item.timeline.mergedAt = Date.now();
      } else {
        const failed = { ...item.outcome, ok: false, mergeExit: mRes.status, diagnostic: `${mRes.stderr}\n${mRes.stdout}`.trim().slice(-1200) };
        taskOutcomesMap.set(item.task.id, failed);
        failedTasks.set(item.task.id, failed);
        wb.failed.push({ taskId: item.task.id, exitCode: mRes.status });
      }
      const curParsed = parseTasks(fs.readFileSync(intTasksFile, 'utf8'));
      const doneNow = new Set(curParsed.tasks.filter((t) => t.checked && t.done).map((t) => t.id));
      for (const [tid, pending] of [...pendingMerge.entries()]) {
        if (mergeDeps(pending.task).every((d) => doneNow.has(d))) {
          pendingMerge.delete(tid);
          enqueueMerge(pending);
        }
      }
    }).finally(() => {
      mergingCount -= 1;
      signalMergeEvent();
    });
  };

  let initialDispatched = false;
  for (;;) {
    if (!fs.existsSync(intTasksFile)) {
      stalledReason = `missing ${intTasksFile} on integration worktree`;
      break;
    }
    const parsed = parseTasks(fs.readFileSync(intTasksFile, 'utf8'));
    if (graphErrors(parsed.errors).length) {
      stalledReason = `invalid tasks graph in ${intTasksFile}`;
      break;
    }
    const byId = new Map(parsed.tasks.map((t) => [t.id, t]));
    const openTasks = parsed.tasks.filter((t) => !t.checked || !t.done);
    if (!openTasks.length && inFlight.size === 0 && mergingCount === 0 && pendingMerge.size === 0) break;

    if (!once || !initialDispatched) {
      const doneNow = parsed.tasks.filter((t) => t.checked && t.done).map((t) => t.id);
      const readyOrder = readyIds(parsed.tasks, doneNow, LIVE_MODEL);
      for (const tid of readyOrder) {
        if (inFlight.size >= cap) break;
        if (dispatched.has(tid) || failedTasks.has(tid)) continue;
        const task = byId.get(tid);
        if (!task || [...inFlightTasks.values()].some((runningTask) => scopesClash(task, runningTask))) continue;

        const prepTask = await runNodeAsync(script('pipeline-run.mjs'), ['prepare-task', intChangeDir, tid, '--worktree-root', worktreeRoot, '--hydrate', '--json'], { cwd: intWorktree });
        if (prepTask.status !== 0 || !prepTask.json?.worktree) {
          stalledReason = `prepare-task failed for ${tid}: ${prepTask.stderr || prepTask.stdout}`;
          break;
        }
        dispatched.add(tid);
        inFlightTasks.set(tid, task);
        const w = waveOf.get(tid) || 1;
        ensureWave(w).dispatched.push(tid);
        const baseSha = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
        const taskWorktree = fs.realpathSync(prepTask.json.worktree);
        const timeline = { taskId: tid, wave: w, startedAt: Date.now(), finishedAt: null, mergedAt: null, role: prepTask.json.role, escalated: false, healed: [], steered: 0, ok: false, exitCode: null };

        const job = runSingleTask({
          task, change, intChangeDir, taskWorktree, taskBranch: prepTask.json.branch, baseSha,
          repoRoot: originRoot, originRoot, briefRepoRoot: intWorktree, initialPrompt: prepTask.json.prompt || null,
          strictOracle, maxSteers: steerLimit, timeoutMs, pollTimeoutSec,
          driver: activeDriver, resolvedMode, worktreeRoot,
          initialRole: prepTask.json.role, initialBriefKind: prepTask.json.briefKind,
        }).then((outcome) => {
          inFlight.delete(tid);
          inFlightTasks.delete(tid);
          timeline.finishedAt = Date.now();
          timeline.role = outcome.role;
          timeline.escalated = outcome.escalated;
          timeline.healed = outcome.healed || [];
          timeline.steered = outcome.steered;
          timeline.ok = outcome.ok;
          timeline.exitCode = outcome.exitCode;
          taskOutcomesMap.set(tid, { ...outcome, timeline });
          if (!outcome.ok) {
            failedTasks.set(tid, outcome);
            ensureWave(w).failed.push({ taskId: tid, exitCode: outcome.exitCode });
            return;
          }
          const liveNow = parseTasks(fs.readFileSync(intTasksFile, 'utf8'));
          const doneSet = new Set(liveNow.tasks.filter((t) => t.checked && t.done).map((t) => t.id));
          const entry = { task, outcome, timeline };
          if (mergeDeps(task).every((d) => doneSet.has(d))) enqueueMerge(entry);
          else pendingMerge.set(tid, entry);
        });
        inFlight.set(tid, job);
      }
      initialDispatched = true;
      if (stalledReason) break;
    }

    if (inFlight.size > 0) {
      await Promise.race([...inFlight.values(), ...(mergingCount > 0 ? [mergeWakePromise] : [])]);
      continue;
    }
    if (mergingCount > 0) {
      await mergeChain;
      continue;
    }
    if (once) break;
    if (pendingMerge.size > 0) {
      const curDone = new Set(parseTasks(fs.readFileSync(intTasksFile, 'utf8')).tasks.filter((t) => t.checked && t.done).map((t) => t.id));
      const blockedList = [...pendingMerge.keys()].join(', ');
      stalledReason = `pending merge dependency deadlock (${blockedList}; done=${[...curDone].join(',')})`;
      break;
    }
    stalledReason = `DAG stalled while ${openTasks.length} remain open (${openTasks.map((t) => t.id).join(', ')})`;
    break;
  }

  await Promise.allSettled([...inFlight.values()]);
  await mergeChain;

  const wavesExecuted = [...waveBuckets.values()].sort((a, b) => a.wave - b.wave);
  const taskOutcomes = [...taskOutcomesMap.values()];
  const dispatchTimeline = taskOutcomes.map((o) => o.timeline).filter(Boolean).sort((a, b) => a.startedAt - b.startedAt);
  const finalParsed = fs.existsSync(intTasksFile) ? parseTasks(fs.readFileSync(intTasksFile, 'utf8')) : { tasks: [] };
  const allDone = finalParsed.tasks.length > 0 && finalParsed.tasks.every((t) => t.checked && t.done);
  let closure = null;

  if (allDone && !stalledReason && !once) {
    if (resolvedMode === 'light') {
      const verifyEnv = process.env.PIPELINE_AUTO_REVIEW_CMD ? { PIPELINE_AUTO_REVIEW_CMD: process.env.PIPELINE_AUTO_REVIEW_CMD } : undefined;
      const t2Args = [
        base, '--change-dir', intChangeDir, '--cwd', intWorktree, '--json',
        ...(process.env.PIPELINE_RED_PROOF === 'off' ? ['--no-red-proof'] : ['--red-proof']),
        ...(strictOracle ? ['--strict-oracle'] : []),
        ...(process.env.PIPELINE_AUTO_REVIEW_CMD ? ['--auto-review'] : []),
      ];
      const t2v = runNodeSync(script('tier2-verify.mjs'), t2Args, { cwd: intWorktree, env: verifyEnv });
      closure = { kind: 'tier2-verify', verdict: t2v.json?.verdict || (t2v.status === 0 ? 'PASS' : 'FAIL'), ok: t2v.status === 0, report: t2v.json };
    } else {
      let accIdx = 0;
      const runAcceptance = () => {
        accIdx += 1;
        const intHeadSha = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
        const evidencePath = path.join(os.tmpdir(), `paseo-acceptance-${change}-${intHeadSha.slice(0, 7)}-${process.pid}-${accIdx}.json`);
        const accRun = runNodeSync(script('pipeline-run.mjs'), ['acceptance', 'run', intChangeDir, '--evidence', evidencePath, '--source', intHeadSha, '--execute', '--timeout', String(timeoutMs)], { cwd: intWorktree });
        const accCheck = accRun.status === 0 ? runNodeSync(script('pipeline-run.mjs'), ['acceptance', 'check', intChangeDir, '--evidence', evidencePath], { cwd: intWorktree }) : { status: 1 };
        return { ok: accRun.status === 0 && accCheck.status === 0, evidencePath, runExit: accRun.status, checkExit: accCheck.status };
      };
      const acc = runAcceptance();
      if (!acc.ok || !autoFinal) {
        closure = { kind: 'ready_for_final', ...acc };
      } else {
        closure = await runFullAutoFinalClosure({
          change, intWorktree, intChangeDir, base, timeoutMs, pollTimeoutSec, driver: activeDriver,
          evidencePath: acc.evidencePath, runAcceptanceFn: runAcceptance,
        });
      }
    }
  }

  const runOk = !stalledReason && (once ? true : (allDone && (closure ? closure.ok : true)));
  const durationMs = Math.max(0, Date.now() - runStartedAt);
  const taskWallSumMs = dispatchTimeline.reduce((sum, item) => (
    typeof item.startedAt === 'number' && typeof item.finishedAt === 'number' && item.finishedAt >= item.startedAt
      ? sum + (item.finishedAt - item.startedAt)
      : sum
  ), 0);
  const speedupX = taskWallSumMs > 0 && durationMs > 0
    ? Number((taskWallSumMs / durationMs).toFixed(2))
    : null;
  if (!once) {
    recordEvent('execute_run', {
      tier: resolvedMode === 'light' ? '2' : '3',
      ok: runOk,
      verdict: resolvedMode,
      reasonCode: stalledReason ? 'stalled' : (runOk ? 'completed' : 'failed'),
      count: taskOutcomes.length,
      durationMs,
      ...(speedupX !== null ? { speedupX } : {}),
      repo: originRoot,
    }, { cwd: originRoot });
  }

  return {
    ok: runOk,
    mode: resolvedMode, route: freezeSummary.route ?? null, change, repo: originRoot,
    integrationWorktree: intWorktree, wavesExecuted, taskOutcomes, dispatchTimeline, allDone, stalledReason, closure,
    metrics: { durationMs, taskWallSumMs, speedupX },
  };
}
