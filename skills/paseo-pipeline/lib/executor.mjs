// Deterministic State-Machine Execution Supervisor (Phase 3).
// Drives Git + Paseo ready-frontier waves, auto-steers recoverable worker-check failures,
// serializes merge-task onto integration/<change>, and closes in `light` or `full` mode.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runGit, primaryWorktree, repoTopLevel } from './git.mjs';
import { parseTasks, graphErrors } from './tasks.mjs';
import { ensureLocalWorkspace, dispatchPaseoAgent, waitPaseoAgent, sendPaseoPrompt, resolveProfileForRole } from './paseo.mjs';

const execFileAsync = promisify(execFile);
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = (name) => path.join(SKILL_DIR, name);
const RECOVERABLE_WORKER_EXIT = new Set([20, 30, 31, 36, 38, 39]);

const HINT_BY_CODE = {
  20: 'Fix the failing Verify command without altering frozen tests.',
  30: 'Revert/move out-of-scope edits so every changed file sits strictly inside your frozen Write scope.',
  31: 'Commit clean changes inside this task worktree with valid Pipeline-Author / Pipeline-Role trailers.',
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
    return { status: 0, stdout: stdout || '', stderr: stderr || '' };
  } catch (err) {
    return { status: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout || '', stderr: err.stderr || err.message || '' };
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
  ensureWorkspace: ensureLocalWorkspace,
  dispatchAgent: dispatchPaseoAgent,
  waitAgent: waitPaseoAgent,
  sendPrompt: sendPaseoPrompt,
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

async function runSingleTask({ task, change, intChangeDir, taskWorktree, taskBranch, baseSha, repoRoot, strictOracle, maxSteers, timeoutMs, pollTimeoutSec, driver }) {
  const briefRes = runNodeSync(script('brief.mjs'), ['worker', '--change', change, '--repo', repoRoot, '--task', task.id, '--base', baseSha || 'HEAD', '--json'], { cwd: repoRoot });
  const briefPrompt = briefRes.json?.prompt || `Implement ${task.id}: ${task.title}\nScope: ${task.scope.join(', ')}\nVerify: ${task.verify}`;
  const customMode = typeof driver.runTask === 'function';
  let agentId = null;
  let lastOutcome = null;
  let dispatchErr = null;
  let initExit = 1;

  const invokeCustom = (attempt, steerFeedback) => driver.runTask({
    task, change, worktree: taskWorktree, branch: taskBranch, base: baseSha, brief: briefPrompt, attempt, steerFeedback, strictOracle,
  });

  if (customMode) {
    lastOutcome = await invokeCustom(1, null);
  } else {
    const ws = await driver.ensureWorkspace(taskWorktree, { title: `[${change}] ${task.id}` });
    if (!ws?.ok) {
      dispatchErr = ws?.error || 'workspace setup failed';
      initExit = 3;
    } else {
      const prof = resolveProfileForRole('worker');
      const hints = prof ? { provider: prof.provider, model: prof.model, thinkingOptionId: prof.thinkingOptionId, modeId: prof.modeId } : {};
      const disp = await driver.dispatchAgent({
        role: 'worker', ...hints, title: `[Pipeline] ${task.id} ${change}`, prompt: briefPrompt,
        workspaceId: ws.workspaceId, cwd: taskWorktree,
        labels: { 'pipeline.change': change, 'pipeline.task': task.id, 'pipeline.role': 'worker' },
      });
      if (!disp?.ok || !disp.agentId) dispatchErr = disp?.error || 'dispatch failed';
      else {
        agentId = disp.agentId;
        const waited = await driver.waitAgent(agentId, { timeoutSeconds: pollTimeoutSec });
        if (waited?.status === 'permission' || waited?.status === 'error') dispatchErr = waited.message || waited.error || waited.status;
      }
    }
  }
  const outcome = (ok, steered, exitCode, diagnostic, extra = {}) => ({
    taskId: task.id, ...(agentId ? { agentId } : {}), branch: taskBranch, worktree: taskWorktree,
    ok, steered, exitCode, diagnostic, ...extra,
  });
  if (dispatchErr) return outcome(false, 0, initExit, dispatchErr);

  const wcArgs = [intChangeDir, task.id, '--timeout', String(timeoutMs), ...(strictOracle ? ['--strict-oracle'] : [])];
  let checkRes = await runNodeAsync(script('worker-check.mjs'), wcArgs, { cwd: taskWorktree });
  let steered = 0;
  while (checkRes.status !== 0 && RECOVERABLE_WORKER_EXIT.has(checkRes.status) && steered < maxSteers) {
    steered += 1;
    const steerFeedback = buildSteerMessage({ task, checkResult: checkRes, strictOracle });
    if (customMode) lastOutcome = await invokeCustom(1 + steered, steerFeedback);
    else await driver.sendPrompt(agentId, steerFeedback, { wait: true });
    checkRes = await runNodeAsync(script('worker-check.mjs'), wcArgs, { cwd: taskWorktree });
  }
  const diag = checkRes.status === 0 ? '' : `${checkRes.stderr}\n${checkRes.stdout}`.trim().slice(-1200);
  return outcome(checkRes.status === 0, steered, checkRes.status, diag, customMode ? { agentResult: lastOutcome ?? null } : {});
}

export async function runExecute({
  changeDir, mode = 'auto', workerCap = 3, maxSteers = 1, dryRun = false, once = false,
  strictOracle = false, base = 'main', pollTimeoutSec = 600, timeoutMs = 1_800_000, driver = null,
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
  const initialDone = new Set(initialParsed.tasks.filter((t) => t.checked && t.done).map((t) => t.id));
  const initialReady = initialParsed.tasks.filter((t) => !t.checked && !t.done && t.depends.every((d) => initialDone.has(d))).map((t) => t.id);

  if (dryRun) {
    return {
      ok: freezeOk, dryRun: true, mode: resolvedMode, change, repo: originRoot,
      route: freezeSummary.route ?? null, waves: freezeSummary.waves || [],
      ready: initialReady, wouldDispatch: initialReady.slice(0, cap),
      blocking: freezeSummary.blocking || [], advisories: freezeSummary.advisories || [],
    };
  }
  if (!freezeOk) return failOut({ route: freezeSummary.route ?? null, blocking: freezeSummary.blocking || [], error: `freeze-check rejected ${change} (${resolvedMode})` });

  const prepInt = runNodeSync(script('pipeline-run.mjs'), ['prepare-integration', absChangeDir, '--hydrate', '--json'], { cwd: originRoot });
  const intWorktreeRaw = prepInt.json?.worktree || prepInt.json?.integrationWorktree;
  if (prepInt.status !== 0 || !intWorktreeRaw) return failOut({ error: `prepare-integration failed: ${prepInt.stderr || prepInt.stdout}` });

  const intWorktree = fs.realpathSync(intWorktreeRaw);
  const intChangeDir = path.join(intWorktree, path.relative(originRoot, fs.realpathSync(absChangeDir)));
  const intTasksFile = path.join(intChangeDir, 'tasks.md');
  const activeDriver = driver || defaultPaseoDriver();
  const wavesExecuted = [];
  const taskOutcomes = [];
  let stalledReason = null;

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
    if (!openTasks.length) break;
    const ready = openTasks.filter((t) => t.depends.every((d) => byId.get(d)?.checked && byId.get(d)?.done));
    if (!ready.length) {
      stalledReason = `no ready tasks while ${openTasks.length} remain open (${openTasks.map((t) => t.id).join(', ')})`;
      break;
    }

    const batch = ready.slice(0, cap);
    const preparedBatch = [];
    for (const task of batch) {
      const prepTask = runNodeSync(script('pipeline-run.mjs'), ['prepare-task', intChangeDir, task.id, '--worktree-root', path.join(originRoot, '.claude', 'worktrees'), '--hydrate', '--json'], { cwd: intWorktree });
      if (prepTask.status !== 0 || !prepTask.json?.worktree) {
        stalledReason = `prepare-task failed for ${task.id}: ${prepTask.stderr || prepTask.stdout}`;
        break;
      }
      preparedBatch.push({ task, worktree: fs.realpathSync(prepTask.json.worktree), branch: prepTask.json.branch, baseSha: runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim() });
    }
    if (stalledReason) break;

    const waveResults = await Promise.all(preparedBatch.map((item) => runSingleTask({
      task: item.task, change, intChangeDir, taskWorktree: item.worktree, taskBranch: item.branch, baseSha: item.baseSha,
      repoRoot: originRoot, strictOracle, maxSteers: steerLimit, timeoutMs, pollTimeoutSec, driver: activeDriver,
    })));

    const [merged, failed] = [[], []];
    for (const res of waveResults) {
      taskOutcomes.push(res);
      if (!res.ok) {
        failed.push(res);
        continue;
      }
      const mergeRes = runNodeSync(script('pipeline-run.mjs'), ['merge', intChangeDir, res.taskId, '--timeout', String(timeoutMs)], { cwd: intWorktree });
      if (mergeRes.status === 0) merged.push(res.taskId);
      else failed.push({ ...res, ok: false, mergeExit: mergeRes.status, diagnostic: `${mergeRes.stderr}\n${mergeRes.stdout}`.trim().slice(-1200) });
    }
    wavesExecuted.push({ wave: wavesExecuted.length + 1, dispatched: batch.map((t) => t.id), merged, failed: failed.map((f) => ({ taskId: f.taskId, exitCode: f.mergeExit ?? f.exitCode })) });
    if (failed.length > 0 && merged.length === 0) {
      stalledReason = `wave ${wavesExecuted.length} made no forward progress (${failed.map((f) => `${f.taskId}:exit=${f.mergeExit ?? f.exitCode}`).join(', ')})`;
      break;
    }
    if (once) break;
  }

  const finalParsed = fs.existsSync(intTasksFile) ? parseTasks(fs.readFileSync(intTasksFile, 'utf8')) : { tasks: [] };
  const allDone = finalParsed.tasks.length > 0 && finalParsed.tasks.every((t) => t.checked && t.done);
  let closure = null;

  if (allDone && !stalledReason && !once) {
    if (resolvedMode === 'light') {
      const verifyEnv = process.env.PIPELINE_AUTO_REVIEW_CMD ? { PIPELINE_AUTO_REVIEW_CMD: process.env.PIPELINE_AUTO_REVIEW_CMD } : undefined;
      const t2Args = [base, '--change-dir', intChangeDir, '--cwd', intWorktree, '--json', ...(strictOracle ? ['--strict-oracle'] : []), ...(process.env.PIPELINE_AUTO_REVIEW_CMD ? ['--auto-review'] : [])];
      const t2v = runNodeSync(script('tier2-verify.mjs'), t2Args, { cwd: intWorktree, env: verifyEnv });
      closure = { kind: 'tier2-verify', verdict: t2v.json?.verdict || (t2v.status === 0 ? 'PASS' : 'FAIL'), ok: t2v.status === 0, report: t2v.json };
    } else {
      const intHeadSha = runGit(intWorktree, ['rev-parse', 'HEAD']).stdout.trim();
      const evidencePath = path.join(os.tmpdir(), `paseo-acceptance-${change}-${intHeadSha.slice(0, 7)}-${process.pid}.json`);
      const accRun = runNodeSync(script('pipeline-run.mjs'), ['acceptance', 'run', intChangeDir, '--evidence', evidencePath, '--source', intHeadSha, '--execute', '--timeout', String(timeoutMs)], { cwd: intWorktree });
      const accCheck = accRun.status === 0 ? runNodeSync(script('pipeline-run.mjs'), ['acceptance', 'check', intChangeDir, '--evidence', evidencePath], { cwd: intWorktree }) : { status: 1 };
      closure = { kind: 'ready_for_final', ok: accRun.status === 0 && accCheck.status === 0, evidencePath, runExit: accRun.status, checkExit: accCheck.status };
    }
  }

  return {
    ok: !stalledReason && (once ? true : (allDone && (closure ? closure.ok : true))),
    mode: resolvedMode, route: freezeSummary.route ?? null, change, repo: originRoot,
    integrationWorktree: intWorktree, wavesExecuted, taskOutcomes, allDone, stalledReason, closure,
  };
}
