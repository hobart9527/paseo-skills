// Deterministic Continuous-Flow Execution Supervisor (ADR-0010 + ADR-0011).
// Zero Node-spawning-Node waterfalls: calls freeze-check, lifecycle, brief, worker-check, merge-task, tier2-verify, and acceptance in-process.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { runGit, primaryWorktree, repoTopLevel, gitDirOf } from './git.mjs';
import { parseTasks, graphErrors, isFileWithinScopes, computeWaves, isTestPath } from './tasks.mjs';
import { readyIds, mergeDeps, pathWithin, LIVE_MODEL } from './schedule.mjs';
import { recommendedWorkerRole } from './roles.mjs';
import { readTaskGuard, writeTaskGuard, clearTaskGuard } from './hook-core.mjs';
import { readRepoAutoFixCmd } from './verify-policy.mjs';
import { runShell } from './verify-runner.mjs';
import { recordReview } from './review-record.mjs';
import { recordEvent } from './telemetry.mjs';
import { ensureIntegrationCheckout, prepareTask, hydrateWorktree, taskAttemptRefs } from './worktree-ops.mjs';
import {
  ensureLocalWorkspaceAsync, dispatchPaseoAgentAsync, waitPaseoAgentAsync, waitPaseoAgentUntilTerminalAsync,
  inspectAgentAsync, sendPaseoPromptAsync, getPaseoAgentLogsAsync,
  resolveProfileForRole, resolveHealthyProfileForRole, profilePair,
  isProviderFaultText, markProviderUnhealthy, parseAutoReviewOutput,
} from './paseo.mjs';

const RECOVERABLE_WORKER_EXIT = new Set([1, 20, 30, 31, 34, 36, 38, 39]);
const IN_PLACE_STEER_EXITS = new Set([1, 20, 30, 31, 34, 36, 39]);
const HINT_BY_CODE = {
  20: 'Fix the failing Verify command without altering frozen tests.',
  30: 'Revert/move out-of-scope edits so every changed file sits strictly inside your frozen Write scope.',
  31: 'Commit clean changes inside this task worktree with valid Pipeline-Author / Pipeline-Role trailers.',
  34: 'Base drifted; sync cleanly from integration branch and re-verify.',
  36: 'Install/hydrate missing dependencies in this worktree without weakening tests.',
  38: 'Restore modified pre-existing / ceshi Red tests to match base semantics.',
  39: 'Your new/modified tests passed against base without changing prod behavior (TAUTOLOGICAL_ORACLE). Tighten tests to assert the actual new behavior.',
};

export function resolveExecutionMode(changeDir, requestedMode = 'auto') {
  if (requestedMode === 'light' || requestedMode === 'full') return requestedMode;
  let meta = '';
  try { meta = fs.readFileSync(path.join(changeDir, '.openspec.yaml'), 'utf8'); } catch {}
  if (/^schema:\s*paseo-tier2\s*$/m.test(meta)) return 'light';
  if (/^schema:\s*paseo-pipeline-v2\s*$/m.test(meta)) return 'full';
  return !fs.existsSync(path.join(changeDir, 'proposal.md')) && !fs.existsSync(path.join(changeDir, 'acceptance.md')) ? 'light' : 'full';
}

const defaultPaseoDriver = () => ({
  ensureWorkspace: ensureLocalWorkspaceAsync,
  dispatchAgent: dispatchPaseoAgentAsync,
  waitAgent: waitPaseoAgentAsync,
  waitAgentUntilTerminal: waitPaseoAgentUntilTerminalAsync,
  inspectAgent: inspectAgentAsync,
  sendPrompt: sendPaseoPromptAsync,
  getAgentLogs: getPaseoAgentLogsAsync,
});
const buildSteerMessage = ({ task, checkResult, strictOracle }) => [
  `[supervisor steer] \`worker-check\` failed for ${task.id} (exit=${checkResult.status}${strictOracle ? ', --strict-oracle' : ''}).`,
  `Required fix: ${HINT_BY_CODE[checkResult.status] || 'Resolve every reported failure, commit cleanly in this worktree, and re-verify.'}`,
  '', 'Worker-check output:', '```', `${checkResult.stderr}\n${checkResult.stdout}`.trim().slice(-2400), '```', '',
  `Run \`worker-check\` (${task.id}) until exit 0 before replying.`,
].join('\n');

function resolveWriterUuid({ taskWorktree, baseSha, agentId, customOutcome, driver }) {
  if (agentId || customOutcome?.agentId || driver?.defaultAgentId) return agentId || customOutcome?.agentId || driver?.defaultAgentId;
  const res = runGit(taskWorktree, ['log', '--format=%(trailers:key=Pipeline-Author,valueonly)', ...(baseSha ? [`${baseSha}..HEAD`] : ['-n', '5'])]);
  return (res.status === 0 ? res.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean) : null) || null;
}

function dirtyFilesList(wt) {
  const res = runGit(wt, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (res.status !== 0 || !res.stdout) return [];
  const parts = res.stdout.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    const file = parts[i].slice(3).replace(/\\/g, '/');
    if (file) files.push(file);
    if (parts[i][0] === 'R' || parts[i][0] === 'C') i += 1;
  }
  return files;
}

function allDirtyFilesSafeForCommit(wt, task, change) {
  const files = dirtyFilesList(wt);
  if (!files.length) return false;
  const immutable = new Set(readTaskGuard(gitDirOf(wt))?.immutablePaths || []);
  return files.every((f) => !f.startsWith(`openspec/changes/${change}/`) && !immutable.has(f) && isFileWithinScopes(f, task.scope));
}

function commitWorktreeChanges(wt, msg, role, writerUuid) {
  return runGit(wt, ['add', '-A']).status === 0
    && runGit(wt, ['commit', '-qm', msg, '-m', `Pipeline-Role: ${role}`], { env: { ...process.env, PASEO_AGENT_ID: writerUuid } }).status === 0;
}

async function tryDeterministicHeal({ task, change, taskWorktree, originRoot, checkRes, activeRole, writerUuid, agentId = null, driver = null }) {
  if (!checkRes || checkRes.status === 0) return null;
  const combined = `${checkRes.stderr}\n${checkRes.stdout}`;
  if (checkRes.status === 1 && /uncommitted changes/i.test(combined)) {
    if (agentId && typeof driver?.inspectAgent === 'function') {
      const insp = await driver.inspectAgent(agentId).catch(() => null);
      const st = String(insp?.status || insp?.lastStatus || '').toLowerCase();
      if (st === 'running' || st === 'busy') return null;
    }
    return writerUuid && allDirtyFilesSafeForCommit(taskWorktree, task, change) && commitWorktreeChanges(taskWorktree, `chore(${task.id}): auto-commit in-scope worker edits`, activeRole, writerUuid) ? 'auto_commit_dirty' : null;
  }
  if (checkRes.status === 36) return hydrateWorktree(taskWorktree).ok ? 'hydrate_deps' : null;
  if (checkRes.status === 34) {
    if (dirtyFilesList(taskWorktree).length || !writerUuid) return null;
    const intBranch = `integration/${change}`;
    if (runGit(taskWorktree, ['merge-base', '--is-ancestor', intBranch, 'HEAD']).status !== 0) {
      const m = runGit(taskWorktree, ['merge', '--no-ff', '--no-commit', intBranch], { env: { ...process.env, GIT_EDITOR: 'true' } });
      if (m.status === 0 && commitWorktreeChanges(taskWorktree, `chore(${task.id}): sync ${intBranch}`, activeRole, writerUuid)) return 'sync_base_drift';
      runGit(taskWorktree, ['merge', '--abort']);
    }
    return null;
  }
  if (checkRes.status === 20 && /STATIC_CHECK_FAILED/.test(combined)) {
    const autoFix = readRepoAutoFixCmd(originRoot);
    if (!autoFix || !writerUuid || (await runShell(autoFix.command, { cwd: taskWorktree, timeout: 60_000, capture: true })).status !== 0) return null;
    if (!dirtyFilesList(taskWorktree).length) return 'auto_fix_static';
    return allDirtyFilesSafeForCommit(taskWorktree, task, change) && commitWorktreeChanges(taskWorktree, `chore(${task.id}): auto-fix static check`, activeRole, writerUuid) ? 'auto_fix_static' : null;
  }
  return null;
}

function profileLaunchArgs(roleName, { excludePairs = [] } = {}) {
  const resolved = resolveHealthyProfileForRole(roleName, { excludePairs });
  const prof = resolved.profile || resolveProfileForRole(roleName) || resolveProfileForRole('gongbu') || resolveProfileForRole('worker');
  return {
    args: prof ? { provider: prof.provider, model: prof.model, thinkingOptionId: prof.thinkingOptionId, modeId: prof.modeId } : {},
    pair: profilePair(prof),
    roleUsed: resolved.roleUsed || roleName,
    failedOver: Boolean(resolved.failedOver),
  };
}

async function dispatchPaseoRole({ driver, roleName, title, wsTitle, change, worktree, prompt, labels = {}, excludePairs = [], originRoot = null }) {
  const ws = await driver.ensureWorkspace(worktree, { title: wsTitle });
  if (!ws?.ok) return { ok: false, exit: 3, error: ws?.error || 'workspace setup failed', pair: null };
  const launch = profileLaunchArgs(roleName, { excludePairs });
  if (launch.failedOver && originRoot) {
    recordEvent('provider_failover', { tier: '3', ok: true, reasonCode: `${roleName}->${launch.roleUsed}`, repo: originRoot }, { cwd: originRoot });
  }
  const disp = await driver.dispatchAgent({ role: launch.roleUsed, ...launch.args, title: title.slice(0, 60), prompt, workspaceId: ws.workspaceId, cwd: worktree, labels: { 'pipeline.change': change, 'pipeline.role': roleName, ...labels } });
  return disp?.ok && disp.agentId
    ? { ok: true, agentId: disp.agentId, pair: launch.pair, roleUsed: launch.roleUsed }
    : { ok: false, exit: 1, error: disp?.error || 'dispatch failed', pair: launch.pair, roleUsed: launch.roleUsed };
}

function cleanupAdversarialWorktree(repoRoot, dir) {
  if (!dir) return;
  runGit(repoRoot, ['worktree', 'remove', '--force', dir]);
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

export async function startAdversarialTester({ task, change, intChangeDir, repoRoot, originRoot, baseSha, driver, resolvedMode }) {
  if (!baseSha || !repoRoot) return { ok: false, reason: 'missing_base_or_repo' };
  const dir = path.join(os.tmpdir(), `paseo-adv-${change}-${task.id}-${process.pid}-${Date.now()}`);
  const add = runGit(repoRoot, ['worktree', 'add', '--detach', dir, baseSha]);
  if (add.status !== 0) return { ok: false, reason: `worktree_add_failed: ${(add.stderr || '').trim().slice(0, 160)}` };
  let advDir = dir;
  try { advDir = fs.realpathSync(dir); hydrateWorktree(advDir); } catch {}
  const prompt = [
    `[adversarial tester] ${task.id} ${task.title} (change ${change})`,
    'You are an INDEPENDENT adversarial test author running in parallel with the implementer. Do NOT edit production code or any non-test file.',
    `Frozen contract specs live at ${path.join(intChangeDir, 'specs')}; task scenarios: ${task.scenarios.join(', ') || '(none)'}.`,
    `Read the specs and baseline code at your worktree ${advDir}. Write narrow adversarial tests (boundary, invalid input, idempotency, concurrency, authorization) covering the listed scenarios, in test files allowed by Write scope: ${task.scope.filter(isTestPath).join(', ') || task.scope.join(', ')}.`,
    'Run your tests only to confirm they fail against the unimplemented baseline for missing behavior (not syntax/import errors).',
    `Commit your tests: \`git add -A && git commit -m "test(adversarial): ${task.id} independent tests" -m "Pipeline-Role: ceshi"\`. Do not merge, rebase, or touch other branches.`,
    'Return a brief summary: files changed, scenarios covered, commit SHA.',
  ].join('\n');
  const d = await dispatchPaseoRole({ driver, roleName: 'ceshi', title: `[Pipeline] adversarial ${task.id} ${change}`, wsTitle: `[${change}] ${task.id} adv`, change, worktree: advDir, prompt, labels: { 'pipeline.task': task.id, 'pipeline.role': 'adversarial' }, originRoot });
  if (!d.ok || !d.agentId) { cleanupAdversarialWorktree(originRoot || repoRoot, advDir); return { ok: false, reason: `dispatch_failed: ${d.error || 'no agentId'}` }; }
  recordEvent('adversarial_dispatch', { tier: resolvedMode === 'light' ? '2' : '3', ok: true, reasonCode: task.id, repo: originRoot }, { cwd: originRoot || repoRoot });
  return { dir: advDir, agentId: d.agentId, baseSha, repoRoot: originRoot || repoRoot };
}

export async function finishAdversarialTester({ adv, task, taskWorktree, driver, pollTimeoutSec, originRoot, resolvedMode }) {
  const result = { ok: false, files: [], reason: '', terminal: false };
  try {
    const waited = typeof driver.waitAgentUntilTerminal === 'function'
      ? await driver.waitAgentUntilTerminal(adv.agentId, { sliceSec: Math.min(120, pollTimeoutSec), stallSec: Math.max(120, Math.min(360, pollTimeoutSec)), maxWallSec: Math.max(pollTimeoutSec, 2400) })
      : await driver.waitAgent(adv.agentId, { timeoutSeconds: pollTimeoutSec });
    const st = String(waited?.status || '').toLowerCase();
    result.terminal = Boolean(waited?.terminal) || ['idle', 'closed', 'error', 'permission'].includes(st);
    if (waited?.ok === false || (st && !['idle', 'closed'].includes(st))) { result.reason = `tester_status=${st || 'error'}`; return result; }
    runGit(adv.dir, ['add', '-A']);
    const names = runGit(adv.dir, ['diff', '--cached', '--name-only', '--no-renames', adv.baseSha]).stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    if (!names.length) { result.reason = 'empty'; return result; }
    const invalid = names.filter((n) => !isTestPath(n) || !isFileWithinScopes(n, task.scope));
    if (invalid.length) { result.reason = `non_test_or_out_of_scope: ${invalid.slice(0, 5).join(', ')}`; return result; }
    const patch = runGit(adv.dir, ['diff', '--cached', '--no-renames', '--binary', adv.baseSha]);
    if (patch.status !== 0 || !patch.stdout) { result.reason = 'patch_failed'; return result; }
    const applied = runGit(taskWorktree, ['apply', '--binary', '--3way', '--whitespace=nowarn', '-'], { input: patch.stdout });
    if (applied.status !== 0) { result.reason = `apply_failed: ${(applied.stderr || '').trim().slice(0, 200)}`; return result; }
    runGit(taskWorktree, ['add', '--', ...names]);
    const commit = runGit(taskWorktree, ['commit', '--no-verify', '-qm', `test(adversarial): ${task.id} independent tests`, '-m', 'Pipeline-Role: ceshi', '-m', `Pipeline-Author: ${adv.agentId}`], { env: { ...process.env, PASEO_AGENT_ID: adv.agentId } });
    if (commit.status !== 0) { result.reason = `commit_failed: ${(commit.stderr || '').trim().slice(0, 200)}`; return result; }
    const gitDir = gitDirOf(taskWorktree);
    const guard = readTaskGuard(gitDir);
    if (guard) writeTaskGuard(gitDir, { ...guard, immutablePaths: [...new Set([...(guard.immutablePaths || []), ...names])], ceshiAuthors: [...new Set([...(guard.ceshiAuthors || []), adv.agentId])] });
    result.ok = true; result.files = names;
    return result;
  } finally {
    if (result.terminal) cleanupAdversarialWorktree(adv.repoRoot || originRoot, adv.dir);
    else result.leftWorktree = adv.dir;
    recordEvent('adversarial_result', { tier: resolvedMode === 'light' ? '2' : '3', ok: result.ok, reasonCode: result.reason || (result.files.length ? 'merged' : 'empty'), count: result.files.length, repo: originRoot }, { cwd: originRoot || adv.repoRoot });
  }
}

async function runSingleTask({
  task, change, intChangeDir, taskWorktree, taskBranch, baseSha, repoRoot, originRoot, briefRepoRoot = null,
  initialPrompt = null, strictOracle, maxSteers, timeoutMs, pollTimeoutSec, driver, resolvedMode, worktreeRoot, initialRole, initialBriefKind,
}) {
  const [{ runBrief }, { runWorkerCheck }] = await Promise.all([import('../brief.mjs'), import('../worker-check.mjs')]);
  const customMode = typeof driver.runTask === 'function';
  let activeRole = initialRole || (driver.selectRole ? driver.selectRole(task) : recommendedWorkerRole(task));
  let [escalated, agentId, lastOutcome, dispatchErr, initExit] = [false, null, null, null, 1];
  const healedAll = [];

  const dispatchAndWait = async (roleName, prompt) => {
    const excludePairs = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const d = await dispatchPaseoRole({ driver, roleName, title: `[Pipeline] ${roleName} ${task.id} ${change}`, wsTitle: `[${change}] ${task.id}`, change, worktree: taskWorktree, prompt, labels: { 'pipeline.task': task.id }, excludePairs, originRoot });
      if (!d.ok) {
        if (attempt < 2 && d.pair && isProviderFaultText(d.error)) {
          markProviderUnhealthy(d.pair, { reason: d.error });
          excludePairs.push(d.pair);
          recordEvent('provider_failover', { tier: resolvedMode === 'light' ? '2' : '3', ok: false, reasonCode: 'dispatch_fault', repo: originRoot }, { cwd: originRoot });
          continue;
        }
        dispatchErr = d.error; initExit = d.exit; return null;
      }
      const waited = typeof driver.waitAgentUntilTerminal === 'function'
        ? await driver.waitAgentUntilTerminal(d.agentId, { sliceSec: Math.min(120, pollTimeoutSec), stallSec: Math.max(120, Math.min(360, pollTimeoutSec)), maxWallSec: Math.max(pollTimeoutSec, 2400) })
        : await driver.waitAgent(d.agentId, { timeoutSeconds: pollTimeoutSec });
      const status = String(waited?.status || '').toLowerCase();
      const finishedCleanly = waited?.ok !== false && (!status || status === 'idle' || status === 'closed');
      if (!finishedCleanly) {
        const errText = waited?.error || waited?.message || `agent did not finish cleanly (status=${status || 'unknown'})`;
        if (attempt < 2 && d.pair && isProviderFaultText(errText)) {
          markProviderUnhealthy(d.pair, { reason: errText });
          excludePairs.push(d.pair);
          recordEvent('provider_failover', { tier: resolvedMode === 'light' ? '2' : '3', ok: false, reasonCode: 'runtime_fault', repo: originRoot }, { cwd: originRoot });
          continue;
        }
        dispatchErr = errText;
        return d.agentId;
      }
      return d.agentId;
    }
    return null;
  };

  if (initialBriefKind === 'tester' && (!customMode || driver.supportsRedPhase === true)) {
    const redBrief = await runBrief(['tester', '--change', change, '--repo', repoRoot, '--task', task.id, '--base', baseSha || 'HEAD', '--json'], { cwd: repoRoot, quiet: true });
    const redPrompt = redBrief.data?.prompt || `Write failing Red tests for ${task.id}: ${task.title}`;
    if (customMode) await driver.runTask({ task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha, brief: redPrompt, attempt: 0, phase: 'red', role: 'ceshi', steerFeedback: null, strictOracle, escalated: false });
    else await dispatchAndWait('ceshi', redPrompt);
    if (!dispatchErr) {
      try { const rePrep = await prepareTask([intChangeDir, task.id, '--worktree-root', worktreeRoot, '--json'], { cwd: taskWorktree, quiet: true }); if (rePrep.data?.role && rePrep.data.role !== 'ceshi') activeRole = rePrep.data.role; } catch {}
    }
  } else if (activeRole === 'ceshi' && customMode && !driver.supportsRedPhase) {
    activeRole = driver.selectRole ? driver.selectRole(task) : recommendedWorkerRole(task);
  }

  let cachedInitialPrompt = typeof initialPrompt === 'string' && initialPrompt.trim() ? initialPrompt : null;
  const renderWorkerBrief = async () => {
    if (cachedInitialPrompt) { const p = cachedInitialPrompt; cachedInitialPrompt = null; return p; }
    for (const root of [...new Set([briefRepoRoot || repoRoot, repoRoot])]) {
      const res = await runBrief(['worker', '--change', change, '--repo', root, '--task', task.id, '--base', baseSha || 'HEAD', '--json'], { cwd: root, quiet: true });
      if (res.data?.prompt) return res.data.prompt;
    }
    return `Implement ${task.id}: ${task.title}\nScope: ${task.scope.join(', ')}\nVerify: ${task.verify}`;
  };

  let advRun = null;
  let advStartErr = null;
  if (task.review === 'adversarial' && !customMode && !dispatchErr) {
    try {
      advRun = await startAdversarialTester({ task, change, intChangeDir, repoRoot, originRoot, baseSha, driver, resolvedMode });
      if (!advRun?.agentId) { advStartErr = advRun?.reason || 'dispatch_failed'; advRun = null; }
    } catch (e) { advStartErr = e?.message || 'start_failed'; advRun = null; }
  }
  if (!dispatchErr) {
    const briefPrompt = await renderWorkerBrief();
    if (customMode) {
      lastOutcome = await driver.runTask({ task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha, brief: briefPrompt, attempt: 1, phase: 'impl', role: activeRole, steerFeedback: null, strictOracle, escalated: false });
      if (lastOutcome?.agentId) agentId = lastOutcome.agentId;
    } else agentId = await dispatchAndWait(activeRole, briefPrompt);
  }
  let adversarial = null;
  if (advRun) {
    adversarial = await finishAdversarialTester({ adv: advRun, task, taskWorktree, driver, pollTimeoutSec, originRoot, resolvedMode });
  }
  const advErr = advStartErr || (advRun && !adversarial?.ok ? `adversarial tester failed: ${adversarial?.reason || 'unknown'}${adversarial?.leftWorktree ? ` (worktree kept at ${adversarial.leftWorktree})` : ''}` : null);

  const outcome = (ok, steered, exitCode, diagnostic, extra = {}) => ({
    taskId: task.id, role: activeRole, escalated, ...(agentId ? { agentId } : {}),
    branch: taskBranch, worktree: taskWorktree, ok, steered, healed: healedAll, exitCode, diagnostic, ...(adversarial ? { adversarial } : {}), ...extra,
  });
  if (dispatchErr) return outcome(false, 0, initExit, dispatchErr);
  if (advErr) return outcome(false, 0, 1, advErr);

  const wcArgs = [intChangeDir, task.id, '--timeout', String(timeoutMs), ...(strictOracle ? ['--strict-oracle'] : [])];
  const runHealLoop = async (res) => {
    const writerUuid = resolveWriterUuid({ taskWorktree, baseSha, agentId, customOutcome: lastOutcome, driver });
    const healed = [];
    let cur = res;
    for (let pass = 0; pass < 2 && cur.status !== 0; pass += 1) {
      const action = await tryDeterministicHeal({ task, change, taskWorktree, originRoot, checkRes: cur, activeRole, writerUuid, agentId, driver });
      if (!action || healed.includes(action)) break;
      healed.push(action);
      cur = await runWorkerCheck(wcArgs, { cwd: taskWorktree, quiet: true });
    }
    if (healed.length) {
      healedAll.push(...healed);
      recordEvent('supervisor_heal', { tier: resolvedMode === 'light' ? '2' : '3', ok: cur.status === 0, reasonCode: healed.join('+'), count: healed.length, repo: originRoot }, { cwd: originRoot });
    }
    return cur;
  };

  let checkRes = await runHealLoop(await runWorkerCheck(wcArgs, { cwd: taskWorktree, quiet: true }));
  let steered = 0;
  while (checkRes.status !== 0 && RECOVERABLE_WORKER_EXIT.has(checkRes.status) && steered < maxSteers) {
    steered += 1;
    let newlyEscalated = false;
    if (!(steered === 1 && IN_PLACE_STEER_EXITS.has(checkRes.status)) && activeRole !== 'gaogong') { activeRole = 'gaogong'; escalated = newlyEscalated = true; }
    const steerFeedback = buildSteerMessage({ task, checkResult: checkRes, strictOracle });
    if (customMode) {
      lastOutcome = await driver.runTask({ task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha, brief: await renderWorkerBrief(), attempt: 1 + steered, phase: 'impl', role: activeRole, steerFeedback, strictOracle, escalated });
      if (lastOutcome?.agentId) agentId = lastOutcome.agentId;
    } else {
      let steeredLive = false;
      if (!newlyEscalated && agentId && typeof driver.sendPrompt === 'function') steeredLive = (await driver.sendPrompt(agentId, steerFeedback, { wait: true, timeout: (pollTimeoutSec + 15) * 1000 }))?.ok !== false;
      if (!steeredLive) {
        if (activeRole !== 'gaogong') { activeRole = 'gaogong'; escalated = true; }
        const escId = await dispatchAndWait(activeRole, `${await renderWorkerBrief()}\n\n${steerFeedback}`);
        if (escId) agentId = escId;
      }
    }
    checkRes = await runHealLoop(await runWorkerCheck(wcArgs, { cwd: taskWorktree, quiet: true }));
  }
  return outcome(checkRes.status === 0, steered, checkRes.status, checkRes.status === 0 ? '' : `${checkRes.stderr}\n${checkRes.stdout}`.trim().slice(-1200), customMode ? { agentResult: lastOutcome ?? null } : {});
}

async function runFullAutoFinalClosure({ change, intWorktree, intChangeDir, base, pollTimeoutSec, driver, evidencePath, runAcceptanceFn }) {
  const { runBrief } = await import('../brief.mjs');
  let [curEvidence, finalVerdict, finalReviewer, finalReason, rounds] = [evidencePath, null, 'anchasi-auto', '', 0];
  for (let round = 1; round <= 2; round += 1) {
    rounds = round;
    const curHead = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
    const briefOut = await runBrief(['final', '--change', change, '--repo', intWorktree, '--base', base, '--json'], { cwd: intWorktree, quiet: true });
    const briefPrompt = briefOut.data?.prompt || `Review FINAL ${change} (${base}...${curHead}) and return VERDICT: PASS or BLOCKED.`;
    let [rawText, reviewerId, dispatchErr] = ['', 'anchasi-auto', null];
    if (typeof driver.runFinalReview === 'function') {
      const res = await driver.runFinalReview({ change, intWorktree, intChangeDir, sha: curHead, base, brief: briefPrompt, round });
      rawText = typeof res === 'string' ? res : JSON.stringify(res || {});
    } else if (process.env.PIPELINE_AUTO_REVIEW_CMD) {
      const r = spawnSync('sh', ['-c', process.env.PIPELINE_AUTO_REVIEW_CMD], { cwd: intWorktree, encoding: 'utf8', input: briefPrompt, env: { ...process.env, PIPELINE_REVIEW_SHA: curHead, PIPELINE_REVIEW_BASE: base, PIPELINE_REVIEW_CWD: intWorktree, PIPELINE_REVIEW_ROUND: String(round) } });
      if (r.status !== 0) dispatchErr = (r.stderr || `exit ${r.status}`).trim();
      rawText = (r.stdout || '').trim();
      if (process.env.PIPELINE_AUTO_REVIEW_ID) reviewerId = process.env.PIPELINE_AUTO_REVIEW_ID;
    } else {
      const d = await dispatchPaseoRole({ driver, roleName: 'anchasi', title: `[Pipeline] anchasi FINAL ${change}`, wsTitle: `[${change}] FINAL`, change, worktree: intWorktree, prompt: briefPrompt });
      if (!d.ok) dispatchErr = d.error;
      else {
        reviewerId = d.agentId;
        const waited = await driver.waitAgent(d.agentId, { timeoutSeconds: pollTimeoutSec });
        if (!waited?.ok) dispatchErr = waited?.error || waited?.message || 'wait failed';
        rawText = (driver.getAgentLogs ? await driver.getAgentLogs(d.agentId, { tail: 20, filter: 'text' }) : null)?.lastText || waited?.message || '';
      }
    }
    const parsed = parseAutoReviewOutput(rawText, reviewerId);
    [finalReviewer, finalVerdict, finalReason] = [parsed.reviewerId, parsed.verdict, parsed.reason || dispatchErr || ''];
    if (!dispatchErr && ['PASS', 'BLOCKED', 'INCOMPLETE'].includes(finalVerdict)) {
      recordReview({ cwd: intWorktree, mode: 'final', verdict: finalVerdict, reviewer: finalReviewer, sha: curHead, changeDir: intChangeDir, writeReviewMd: true, reason: finalReason });
      const relReview = path.relative(intWorktree, path.join(intChangeDir, 'review.md'));
      if (runGit(intWorktree, ['status', '--porcelain', '--', relReview]).stdout.trim()) { runGit(intWorktree, ['add', relReview]); runGit(intWorktree, ['commit', '-qm', `chore(review): record FINAL ${finalVerdict}`]); }
    } else { finalVerdict = finalVerdict || 'INCOMPLETE'; break; }
    if (finalVerdict === 'PASS' || round === 2 || finalVerdict !== 'BLOCKED') break;

    if (typeof driver.runFinalRepair === 'function') await driver.runFinalRepair({ change, intWorktree, intChangeDir, sha: curHead, reason: finalReason, round });
    else if (typeof driver.dispatchAgent === 'function') {
      const intGitDir = gitDirOf(intWorktree);
      const prevGuard = intGitDir ? readTaskGuard(intGitDir) : null;
      if (intGitDir) {
        let scopes = [];
        try { const tp = path.join(intChangeDir, 'tasks.md'); if (fs.existsSync(tp)) scopes = [...new Set(parseTasks(fs.readFileSync(tp, 'utf8')).tasks.flatMap((t) => t.scope || []))]; } catch {}
        writeTaskGuard(intGitDir, { taskId: 'FINAL-repair', role: 'gaogong', change, scopes, immutablePaths: [] });
      }
      let [repairStopped, repairFailure] = [false, null];
      try {
        const d = await dispatchPaseoRole({ driver, roleName: 'gaogong', title: `[Pipeline] gaogong FINAL ${change}`, wsTitle: `[${change}] FINAL-repair`, change, worktree: intWorktree, prompt: `Fix all FINAL blockers on ${intWorktree} (${change}) and commit with Pipeline-Role: gaogong:\n${finalReason}` });
        if (!d.ok) { repairStopped = true; repairFailure = `FINAL repair dispatch failed: ${d.error}`; }
        else {
          const waited = await driver.waitAgent(d.agentId, { timeoutSeconds: pollTimeoutSec });
          if (Boolean(waited?.ok) && (!waited.status || waited.status === 'idle' || waited.status === 'closed')) repairStopped = true;
          else repairFailure = `FINAL repair agent ${d.agentId} did not finish cleanly (status=${waited?.status || 'unknown'}: ${waited?.error || waited?.message || 'wait failed'}); paseo-task-guard.json kept active`;
        }
      } finally { if (intGitDir && repairStopped) { if (prevGuard) writeTaskGuard(intGitDir, prevGuard); else clearTaskGuard(intGitDir); } }
      if (repairFailure) return { kind: 'final_reviewed', ok: false, verdict: 'BLOCKED', rounds, reviewer: finalReviewer, reason: repairFailure, evidencePath: curEvidence, cp2Ready: false };
    } else break;
    const acc = await runAcceptanceFn();
    curEvidence = acc.evidencePath;
    if (!acc.ok) return { kind: 'final_reviewed', ok: false, verdict: 'BLOCKED', rounds, reviewer: finalReviewer, reason: 'post-repair acceptance failed', evidencePath: curEvidence, cp2Ready: false };
  }
  return { kind: 'final_reviewed', ok: finalVerdict === 'PASS', verdict: finalVerdict || 'INCOMPLETE', rounds, reviewer: finalReviewer, ...(finalReason ? { reason: finalReason } : {}), evidencePath: curEvidence, cp2Ready: finalVerdict === 'PASS' };
}

export async function runExecute({
  changeDir, mode = 'auto', workerCap = 5, maxSteers = 1, dryRun = false, once = false,
  strictOracle = false, autoFinal = false, base = 'main', pollTimeoutSec = 600, timeoutMs = 1_800_000, driver = null,
} = {}) {
  const absChangeDir = path.resolve(changeDir);
  if (!fs.existsSync(absChangeDir)) return { ok: false, error: `missing change directory: ${absChangeDir}` };
  const repoRoot = repoTopLevel(absChangeDir);
  if (!repoRoot) return { ok: false, error: `not a git repository: ${absChangeDir}` };

  const [originRoot, change, resolvedMode] = [primaryWorktree(repoRoot) || repoRoot, path.basename(absChangeDir), resolveExecutionMode(absChangeDir, mode)];
  const [cap, steerLimit] = [Math.max(1, Number(workerCap) || 3), Math.max(0, Number(maxSteers) ?? 1)];
  const failOut = (extra) => ({ ok: false, mode: resolvedMode, change, repo: originRoot, ...extra });

  const { runFreezeCheck } = await import('../freeze-check.mjs');
  const freezeArgs = [absChangeDir, '--json', ...(resolvedMode === 'light' ? ['--light'] : (dryRun && !fs.existsSync(path.join(absChangeDir, 'review.md')) ? ['--structural'] : []))];
  const freezeRes = await runFreezeCheck(freezeArgs, { quiet: true });
  const freezeSummary = freezeRes.data || { blocking: ['FREEZE_CHECK_INVALID'], waves: [], route: null };
  const freezeOk = freezeRes.status === 0;

  const initialParsed = parseTasks(fs.existsSync(path.join(absChangeDir, 'tasks.md')) ? fs.readFileSync(path.join(absChangeDir, 'tasks.md'), 'utf8') : '');
  const initialReady = readyIds(initialParsed.tasks, initialParsed.tasks.filter((t) => t.checked && t.done).map((t) => t.id), LIVE_MODEL);
  if (dryRun) return { ok: freezeOk, dryRun: true, mode: resolvedMode, change, repo: originRoot, route: freezeSummary.route ?? null, waves: freezeSummary.waves || [], ready: initialReady, wouldDispatch: initialReady.slice(0, cap), blocking: freezeSummary.blocking || [], advisories: freezeSummary.advisories || [] };
  if (!freezeOk) return failOut({ route: freezeSummary.route ?? null, blocking: freezeSummary.blocking || [], error: `freeze-check rejected ${change} (${resolvedMode})` });

  const runStartedAt = Date.now();
  let prepInt;
  try { prepInt = ensureIntegrationCheckout({ dir: absChangeDir, root: originRoot, hydrate: true, quiet: true }); }
  catch (e) { return failOut({ error: `prepare-integration failed: ${e.message}` }); }

  const intWorktree = fs.realpathSync(prepInt.worktree);
  const absReal = fs.realpathSync(absChangeDir);
  const intChangeDir = path.join(intWorktree, absReal.startsWith(`${intWorktree}${path.sep}`) ? path.relative(intWorktree, absReal) : path.relative(originRoot, absReal));
  const intTasksFile = path.join(intChangeDir, 'tasks.md');
  const worktreeRoot = path.join(originRoot, '.claude', 'worktrees');
  const activeDriver = driver || defaultPaseoDriver();

  const waveOf = new Map();
  for (const [w, ids] of computeWaves(initialParsed.tasks)) for (const id of ids) waveOf.set(id, w);

  const [dispatched, inFlight, inFlightTasks, pendingMerge, taskOutcomesMap, failedTasks, waveBuckets] = [new Set(), new Map(), new Map(), new Map(), new Map(), new Map(), new Map()];
  const ensureWave = (w) => waveBuckets.get(w) ?? waveBuckets.set(w, { wave: w, dispatched: [], merged: [], failed: [] }).get(w);
  let [stalledReason, mergingCount, mergeChain, wakeMergeResolve] = [null, 0, Promise.resolve(), null];
  let mergeWakePromise = new Promise((r) => { wakeMergeResolve = r; });
  const signalMergeEvent = () => { const prev = wakeMergeResolve; mergeWakePromise = new Promise((r) => { wakeMergeResolve = r; }); prev?.(); };
  const scopesClash = (a, b) => (a.scope || []).some((x) => (b.scope || []).some((y) => pathWithin(x, y)));
  const { runMergeTask } = await import('../merge-task.mjs');

  const enqueueMerge = (item) => {
    mergingCount += 1;
    mergeChain = mergeChain.then(async () => {
      const branch = taskAttemptRefs(intWorktree, change, item.task.id).at(-1);
      const mRes = branch
        ? await runMergeTask([branch, item.task.id, `--timeout=${timeoutMs}`, ...(strictOracle ? ['--strict-oracle'] : [])], { cwd: intWorktree, quiet: true })
        : { status: 3, stdout: '', stderr: `no branch for ${item.task.id} under task/${change}/` };
      const wb = ensureWave(waveOf.get(item.task.id) || 1);
      if (mRes.status === 0) { wb.merged.push(item.task.id); item.timeline.mergedAt = Date.now(); }
      else {
        const failed = { ...item.outcome, ok: false, mergeExit: mRes.status, diagnostic: `${mRes.stderr}\n${mRes.stdout}`.trim().slice(-1200) };
        taskOutcomesMap.set(item.task.id, failed);
        failedTasks.set(item.task.id, failed);
        wb.failed.push({ taskId: item.task.id, exitCode: mRes.status });
      }
      const doneNow = new Set(parseTasks(fs.readFileSync(intTasksFile, 'utf8')).tasks.filter((t) => t.checked && t.done).map((t) => t.id));
      for (const [tid, pending] of [...pendingMerge.entries()]) if (mergeDeps(pending.task).every((d) => doneNow.has(d))) { pendingMerge.delete(tid); enqueueMerge(pending); }
    }).finally(() => { mergingCount -= 1; signalMergeEvent(); });
  };

  let initialDispatched = false;
  for (;;) {
    if (!fs.existsSync(intTasksFile)) { stalledReason = `missing ${intTasksFile} on integration worktree`; break; }
    const parsed = parseTasks(fs.readFileSync(intTasksFile, 'utf8'));
    if (graphErrors(parsed.errors).length) { stalledReason = `invalid tasks graph in ${intTasksFile}`; break; }
    const byId = new Map(parsed.tasks.map((t) => [t.id, t]));
    const openTasks = parsed.tasks.filter((t) => !t.checked || !t.done);
    if (!openTasks.length && !inFlight.size && !mergingCount && !pendingMerge.size) break;

    if (!once || !initialDispatched) {
      const doneNow = parsed.tasks.filter((t) => t.checked && t.done).map((t) => t.id);
      const batch = [];
      for (const tid of readyIds(parsed.tasks, doneNow, LIVE_MODEL)) {
        if (inFlight.size + batch.length >= cap) break;
        if (dispatched.has(tid) || failedTasks.has(tid)) continue;
        const task = byId.get(tid);
        if (!task || [...inFlightTasks.values(), ...batch.map((b) => b.task)].some((r) => scopesClash(task, r))) continue;
        batch.push({ tid, task });
      }
      if (batch.length) {
        const baseSha = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
        for (const { tid, task } of batch) {
          let prep;
          try { prep = (await prepareTask([intChangeDir, tid, '--worktree-root', worktreeRoot, '--hydrate', '--json'], { cwd: intWorktree, quiet: true })).data; }
          catch (e) { stalledReason = `prepare-task failed for ${tid}: ${e.message}`; break; }
          dispatched.add(tid);
          inFlightTasks.set(tid, task);
          const w = waveOf.get(tid) || 1;
          ensureWave(w).dispatched.push(tid);
          const taskWorktree = fs.realpathSync(prep.worktree);
          const timeline = { taskId: tid, wave: w, startedAt: Date.now(), finishedAt: null, mergedAt: null, role: prep.role, escalated: false, healed: [], steered: 0, ok: false, exitCode: null };
          const job = runSingleTask({
            task, change, intChangeDir, taskWorktree, taskBranch: prep.branch, baseSha, repoRoot: originRoot, originRoot,
            briefRepoRoot: intWorktree, initialPrompt: prep.prompt || null, strictOracle, maxSteers: steerLimit, timeoutMs,
            pollTimeoutSec, driver: activeDriver, resolvedMode, worktreeRoot, initialRole: prep.role, initialBriefKind: prep.briefKind,
          }).then((outcome) => {
            inFlight.delete(tid);
            inFlightTasks.delete(tid);
            Object.assign(timeline, { finishedAt: Date.now(), role: outcome.role, escalated: outcome.escalated, healed: outcome.healed || [], steered: outcome.steered, ok: outcome.ok, exitCode: outcome.exitCode });
            taskOutcomesMap.set(tid, { ...outcome, timeline });
            if (!outcome.ok) { failedTasks.set(tid, outcome); ensureWave(w).failed.push({ taskId: tid, exitCode: outcome.exitCode }); return; }
            const doneSet = new Set(parseTasks(fs.readFileSync(intTasksFile, 'utf8')).tasks.filter((t) => t.checked && t.done).map((t) => t.id));
            const entry = { task, outcome, timeline };
            if (mergeDeps(task).every((d) => doneSet.has(d))) enqueueMerge(entry); else pendingMerge.set(tid, entry);
          });
          inFlight.set(tid, job);
        }
      }
      initialDispatched = true;
      if (stalledReason) break;
    }

    if (inFlight.size) { await Promise.race([...inFlight.values(), ...(mergingCount > 0 ? [mergeWakePromise] : [])]); continue; }
    if (mergingCount > 0) { await mergeChain; continue; }
    if (once) break;
    if (pendingMerge.size) { stalledReason = `pending merge dependency deadlock (${[...pendingMerge.keys()].join(', ')}; done=${parseTasks(fs.readFileSync(intTasksFile, 'utf8')).tasks.filter((t) => t.checked && t.done).map((t) => t.id).join(',')})`; break; }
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
      const { runTier2Verify } = await import('../tier2-verify.mjs');
      const t2Args = [base, '--change-dir', intChangeDir, '--cwd', intWorktree, '--json', ...(process.env.PIPELINE_RED_PROOF === 'off' ? ['--no-red-proof'] : ['--red-proof']), ...(strictOracle ? ['--strict-oracle'] : []), ...(process.env.PIPELINE_AUTO_REVIEW_CMD ? ['--auto-review'] : [])];
      const t2v = await runTier2Verify(t2Args, { cwd: intWorktree, quiet: true });
      closure = { kind: 'tier2-verify', verdict: t2v.data?.verdict || (t2v.status === 0 ? 'PASS' : 'FAIL'), ok: t2v.status === 0, report: t2v.data };
    } else {
      const { runAcceptance } = await import('../acceptance-run.mjs');
      let accIdx = 0;
      const runAcceptanceFn = async () => {
        accIdx += 1;
        const intHeadSha = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
        const evidencePath = path.join(os.tmpdir(), `paseo-acceptance-${change}-${intHeadSha.slice(0, 7)}-${process.pid}-${accIdx}.json`);
        const accRun = await runAcceptance(['run', intChangeDir, '--evidence', evidencePath, '--source', intHeadSha, '--execute', '--timeout', String(timeoutMs)], { cwd: intWorktree, quiet: true });
        const accCheck = accRun.status === 0 ? await runAcceptance(['check', intChangeDir, '--evidence', evidencePath], { cwd: intWorktree, quiet: true }) : { status: 1 };
        return { ok: accRun.status === 0 && accCheck.status === 0, evidencePath, runExit: accRun.status, checkExit: accCheck.status };
      };
      const acc = await runAcceptanceFn();
      closure = !acc.ok || !autoFinal ? { kind: 'ready_for_final', ...acc } : await runFullAutoFinalClosure({ change, intWorktree, intChangeDir, base, pollTimeoutSec, driver: activeDriver, evidencePath: acc.evidencePath, runAcceptanceFn });
    }
  }

  const runOk = !stalledReason && (once ? true : (allDone && (closure ? closure.ok : true)));
  const durationMs = Math.max(0, Date.now() - runStartedAt);
  const taskWallSumMs = dispatchTimeline.reduce((s, i) => (typeof i.startedAt === 'number' && typeof i.finishedAt === 'number' && i.finishedAt >= i.startedAt ? s + (i.finishedAt - i.startedAt) : s), 0);
  const speedupX = taskWallSumMs > 0 && durationMs > 0 ? Number((taskWallSumMs / durationMs).toFixed(2)) : null;
  if (!once) recordEvent('execute_run', { tier: resolvedMode === 'light' ? '2' : '3', ok: runOk, verdict: resolvedMode, reasonCode: stalledReason ? 'stalled' : (runOk ? 'completed' : 'failed'), count: taskOutcomes.length, durationMs, ...(speedupX !== null ? { speedupX } : {}), repo: originRoot }, { cwd: originRoot });
  return { ok: runOk, mode: resolvedMode, route: freezeSummary.route ?? null, change, repo: originRoot, integrationWorktree: intWorktree, wavesExecuted, taskOutcomes, dispatchTimeline, allDone, stalledReason, closure, metrics: { durationMs, taskWallSumMs, speedupX } };
}
