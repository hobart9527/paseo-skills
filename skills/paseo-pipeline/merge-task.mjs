#!/usr/bin/env node
// Safe merge gate. The only writer of integration history.
// Dependencies, scope, provenance, frozen Verify, regression, then --no-ff.
import fs from 'node:fs';
import path from 'node:path';
import { parseOptions, parseTimeout, isMain } from './lib/cli.mjs';
import { parseTaskLine, isFileWithinScopes, isTestPath, verifyLegs } from './lib/tasks.mjs';
import { mergeDeps, regressionReplays } from './lib/schedule.mjs';
import { runGit, primaryWorktree, defaultBranchOf, diffNamesZ, repoTopLevel, resolveCommit, commitTrailers, worktreeForBranch } from './lib/git.mjs';
import { writeMergeState, clearMergeState } from './lib/merge-state.mjs';
import { patchIdOf as patchIdFor, samePatchCommits as samePatchCommitsFor } from './lib/provenance.mjs';
import { loadValidatedTask, validateTaskRange } from './lib/task-gate.mjs';
import { filterDirtyPorcelain } from './lib/paths.mjs';
import { runVerifyCommand, runShell } from './lib/verify-runner.mjs';
import { resolveTaskStaticCheck } from './lib/verify-policy.mjs';
import { verifyInterfaceExports, readOracleProof, runRedProof } from './lib/oracle-check.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const USAGE = 'Usage: merge-task.mjs <branch> <task-id> [<legacy-review-tag>] [--timeout ms] [--allow-test-infra] [--strict-oracle]';
const REASONS = {
  2: 'usage', 3: 'state_error', 10: 'merge_conflict', 20: 'verify_failed', 21: 'regression_failed',
  30: 'scope_violation', 31: 'provenance_error', 34: 'base_drift', 35: 'dep_not_done',
  36: 'missing_deps', 37: 'retry_cap', 38: 'oracle_tampering', 39: 'tautological_oracle',
};
const CHERRY_PICK = /\(cherry picked from commit ([0-9a-f]{7,64})\)/i;
const s7 = (sha) => sha.slice(0, 7);

export async function runMergeTask(argv = process.argv.slice(2), { cwd = process.cwd(), quiet = false } = {}) {
  const repoOrigin = primaryWorktree(cwd) || cwd;
  const [out, err] = [[], []];
  let mergeState = null;
  const fail = (message, code = 1, reasonOverride = null) => {
    if (mergeState) {
      try { writeMergeState(cwd, mergeState.change, mergeState.task, { tip: mergeState.tip, status: 'failed', code }); }
      catch (e) { const m = `[merge-task] cannot record failure: ${e.message}`; err.push(m); if (!quiet) console.error(m); }
    }
    recordEvent('merge_task', { tier: '3', ok: false, exit: code, reasonCode: reasonOverride || REASONS[code] || 'merge_failed', repo: repoOrigin }, { cwd: repoOrigin });
    const m = `[merge-task] Error: ${message}`;
    err.push(m);
    if (!quiet) console.error(m);
    return { status: code, stdout: out.join('\n'), stderr: err.join('\n') };
  };
  const git = (args) => {
    const r = runGit(cwd, args);
    if (r.error) throw { msg: `git ${args[0]} failed: ${r.error.message}`, code: 1 };
    if (r.status !== 0) throw { msg: `git ${args.join(' ')} failed\n${r.stdout}${r.stderr}`, code: 1 };
    return r.stdout.trim();
  };
  const mergeHead = () => { const r = runGit(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']); return r.status === 0 ? r.stdout.trim() : null; };
  const gitAdapter = (d, a, o) => runGit(d || cwd, a, o);
  const authorKey = (commit) => commitTrailers(cwd, commit, 'Pipeline-Author').map((id) => id.toLowerCase()).sort().join(',');
  const patchIdOf = (c) => patchIdFor(c, { git: gitAdapter });
  const samePatchCommits = (c) => samePatchCommitsFor(c, { git: gitAdapter });

  const [timing, startedAt] = [{}, Date.now()];
  let parsedArgs;
  try { parsedArgs = parseOptions(argv, { timeout: 'value', 'allow-attempt-over': 'boolean', 'allow-test-infra': 'boolean', 'strict-oracle': 'boolean' }); }
  catch (e) { return fail(e.message, 2); }
  const allowAttemptOver = !!parsedArgs.options['allow-attempt-over'];
  const allowTestInfra = !!parsedArgs.options['allow-test-infra'];
  const strictOracle = Boolean(parsedArgs.options['strict-oracle']) || process.env.PIPELINE_ORACLE_MODE === 'strict';
  const timeout = parseTimeout(parsedArgs.options.timeout, '1800000');
  if (timeout === null) return fail('--timeout needs a positive integer in milliseconds (maximum 2147483647)', 2);
  const [branch, taskId, baseHint] = parsedArgs.positional;
  if (!branch || !taskId || parsedArgs.positional.length > 3) return fail(USAGE, 2);

  const match = branch.match(/^task\/([^/]+)\/([A-Za-z][A-Za-z0-9]*-\d+)(?:-a(\d+))?$/);
  if (!match) return fail(`branch must be task/<change>/<task-id>[-aN]: ${branch}`);
  const change = match[1];
  if (match[2] !== taskId) return fail(`branch task ID ${match[2]} does not match requested ${taskId}`);
  if (Number(match[3] ?? 1) > 3 && !allowAttemptOver) return fail(`${branch} is attempt ${match[3]}; breaker allows 3 without human approval (pass --allow-attempt-over)`, 37);

  try {
    if (git(['branch', '--show-current']) !== `integration/${change}`) return fail(`current branch must be integration/${change}`);
    const preMergeHead = git(['rev-parse', 'HEAD']);
    const tip = git(['rev-parse', '--verify', `${branch}^{commit}`]);
    if (mergeHead()) return fail('MERGE_HEAD is not owned by this merge; stop and reconcile integration state', 3);

    const tasksFile = path.join(cwd, 'openspec', 'changes', change, 'tasks.md');
    const runLog = path.join(cwd, 'openspec', 'changes', change, 'run-log.md');
    const isDirty = filterDirtyPorcelain(git(['status', '--porcelain=v1', '--untracked-files=all'])).dirtyText !== '';
    const loaded = !isDirty && fs.existsSync(tasksFile) ? loadValidatedTask(tasksFile, taskId) : null;
    if (loaded?.ok && loaded.task.done) return fail(`${taskId} is already Done (${loaded.task.done.source}); do not re-dispatch`);

    try { writeMergeState(cwd, change, taskId, { tip, status: 'pending' }); mergeState = { change, task: taskId, tip }; }
    catch (e) { return fail(`cannot record merge state: ${e.message}`, 3); }
    if (isDirty) return fail('integration worktree must be clean');

    const checkTask = loaded || loadValidatedTask(tasksFile, taskId);
    if (!checkTask.ok) return fail(checkTask.message);
    const { parsed, task } = checkTask;
    if (task.done) return fail(`${taskId} is already Done (${task.done.source}); do not re-dispatch`);
    for (const dep of mergeDeps(task)) {
      if (!parsed.tasks.find((i) => i.id === dep)?.done) return fail(`${taskId} ${task.depends.includes(dep) ? 'dependency' : 'Uses'} ${dep} is not Done`, 35);
    }

    const base = baseHint
      ? git(['rev-parse', '--verify', `${(String(baseHint).match(/@([0-9a-f]{7,40})\/([0-9a-f]{7,40})\)$/)?.[2] || baseHint)}^{commit}`])
      : git(['merge-base', preMergeHead, tip]);
    if (runGit(cwd, ['merge-base', '--is-ancestor', base, tip]).status !== 0) return fail('tip is inconsistent', 34);
    if (runGit(cwd, ['merge-base', '--is-ancestor', base, preMergeHead]).status !== 0) return fail('base is not an ancestor of integration HEAD; rebase the task branch', 34);

    const callerAgentId = String(process.env.PASEO_AGENT_ID || '').trim().toLowerCase();
    const range = validateTaskRange({ cwd, base, tip, task, taskId, allowTestInfra, callerAgentId });
    if (!range.ok) {
      if (range.kind === 'test_infra') return fail(`test infrastructure changes require human approval (--allow-test-infra): ${range.testInfra.join(', ')}`, 38);
      if (range.kind === 'scope') return fail(`${range.escaped} is outside ${taskId} Write scope`, 30);
      if (range.kind === 'no_commits') return fail('task branch has no commits', 31);
      if (range.kind === 'self_author') return fail(`${s7(range.prov.commit)} was authored by the calling orchestrator (${callerAgentId.slice(0, 8)}); main session must never edit or commit task code — dispatch the task worker instead`, 31, 'orchestrator_self_author');
      if (range.kind === 'bad_commit_files') return fail(`cannot inspect files in commit ${s7(range.prov.commit)}`, 31);
      if (range.kind === 'ceshi_tampered') return fail(`${s7(range.prov.commit)} modifies ceshi Red-test path(s) (${range.prov.tampered.join(', ')}); pass --allow-test-infra after human ruling`, 38);
      if (range.kind === 'git') return fail(`git rev-list failed: ${range.stderr}`);
      return fail(`${s7(range.prov.commit)} lacks valid writer Pipeline-Role/Pipeline-Author trailers`, 31);
    }
    const { files, commits, authors } = range;

    // Single batched git log for commit bodies (cherry-pick markers).
    const bodies = new Map();
    const rawBodies = git(['log', '--no-walk=unsorted', '--format=%H%x00%B%x1e', ...commits]);
    for (const rec of rawBodies.split('\x1e')) {
      const idx = rec.indexOf('\0');
      if (idx > 0) bodies.set(rec.slice(0, idx).trim(), rec.slice(idx + 1));
    }
    for (const commit of commits) {
      const picked = (bodies.get(commit) || '').match(CHERRY_PICK);
      if (picked) {
        const sourceSha = resolveCommit(cwd, `${picked[1]}^{commit}`);
        if (!sourceSha) return fail(`${s7(commit)} claims cherry picked from ${picked[1]}, which does not exist`, 31);
        if (patchIdOf(commit) !== patchIdOf(sourceSha)) return fail(`${s7(commit)} cherry-pick patch-id differs from ${s7(sourceSha)}; the pick changed the diff`, 31);
        if (authorKey(commit) !== authorKey(sourceSha)) return fail(`${s7(commit)} cherry-pick Pipeline-Author (${authorKey(commit) || 'none'}) differs from ${s7(sourceSha)} (${authorKey(sourceSha) || 'none'})`, 31);
      } else {
        const samePatch = samePatchCommits(commit);
        if (samePatch === null) return fail(`${s7(commit)}: cannot verify cherry-pick provenance (git log/patch-id failed or the history scan exceeded its buffer); refusing to merge an unverified commit`, 31);
        const other = samePatch.find((sha) => authorKey(sha) !== authorKey(commit));
        if (other) return fail(`${s7(commit)} restates ${s7(other)} but Pipeline-Author differs and no "(cherry picked from commit ...)" marker is present; replay with git cherry-pick -x`, 31);
      }
    }

    if (base !== preMergeHead) {
      const integrationFiles = new Set(diffNamesZ(cwd, ['--no-renames', `${base}..${preMergeHead}`]));
      if (files.some((f) => integrationFiles.has(f))) return fail('integration drift overlaps task files; re-run after rebasing', 34);
    }
    const defaultBranch = defaultBranchOf(cwd);
    if (defaultBranch) {
      const clash = diffNamesZ(cwd, ['--no-renames', `HEAD...${defaultBranch}`]).filter((f) => isFileWithinScopes(f, task.scope) || files.includes(f));
      if (clash.length) return fail(`${defaultBranch} advanced on task scope (${clash.join(', ')}); sync integration/${change} with \`git merge --no-ff ${defaultBranch}\` and re-verify`, 34);
    }

    const abortOwnedMerge = () => {
      const cur = mergeHead();
      if (cur && cur !== tip) return fail('MERGE_HEAD is not owned by this merge; stop and reconcile integration state', 3);
      if (cur === tip) runGit(cwd, ['merge', '--abort']);
      return null;
    };
    const checkPreMergeHead = () => {
      const cur = mergeHead();
      if (cur && cur !== tip) return fail('MERGE_HEAD is not owned by this merge; stop and reconcile integration state', 3);
      if (git(['rev-parse', 'HEAD']) !== preMergeHead) return fail('integration HEAD changed during merge; stop and reconcile integration state', 3);
      return null;
    };

    if (runGit(cwd, ['merge', '--no-ff', '--no-commit', tip]).status !== 0) {
      const ab = abortOwnedMerge(); if (ab) return ab;
      return fail('merge conflict', 10);
    }
    const ifaceCheck = verifyInterfaceExports(cwd, task);
    if (!ifaceCheck.ok) {
      const ab = abortOwnedMerge(); if (ab) return ab;
      return fail(`missing declared Interface export(s): ${ifaceCheck.missing.map((m) => `${m.spec} (${m.reason})`).join(', ')}`, 20, 'missing_interface_export');
    }
    if (strictOracle) {
      const taskWt = worktreeForBranch(cwd, branch);
      let proof = readOracleProof(taskWt || cwd, tip);
      if (!proof && files.some(isTestPath)) proof = { tip, redProof: await runRedProof({ cwd: taskWt || cwd, base, head: tip, verifyCommands: [task.verify], timeout }) };
      if (proof?.redProof?.tautological) {
        const ab = abortOwnedMerge(); if (ab) return ab;
        return fail(`strict oracle rejected tautological Red-Proof for ${taskId} @ ${s7(tip)} (${(proof.redProof.testedFiles || []).join(', ')})`, 39, 'tautological_oracle');
      }
    }

    const porcelain = () => git(['status', '--porcelain=v1', '--untracked-files=all']);
    const before = porcelain();
    const runGateCheck = async (cmd, timingKey, label, reasonOverride) => {
      const res = await runVerifyCommand(cmd, { cwd, timeout, streamToStdout: !quiet, checkDirty: true });
      timing[timingKey] = res.durationMs;
      if (!res.dirtyChanged && res.status !== 0 && res.missingMessage) { const ab = abortOwnedMerge(); return ab || fail(`${label}: ${res.missingMessage}`, 36); }
      if (!res.dirtyChanged && !res.error && !res.signal && !res.timedOut && !res.overflow && res.testSummary?.empty) { const ab = abortOwnedMerge(); return ab || fail(`${label} EMPTY_TEST_RUN: test runner executed 0 tests for ${cmd}`, 20, 'verify_empty_tests'); }
      if (!res.ok) { const ab = abortOwnedMerge(); return ab || fail(`${label} failed or changed worktree: ${cmd}`, 20, reasonOverride); }
      return null;
    };

    let gateErr = await runGateCheck(task.verify, 'verify', 'frozen Verify');
    if (gateErr) return gateErr;
    const staticCfg = resolveTaskStaticCheck(task.verify, { repoRoot: repoTopLevel(cwd) });
    if (staticCfg) {
      if (!staticCfg.valid) { const ab = abortOwnedMerge(); return ab || fail(`static_check is unprovable: ${staticCfg.reason || staticCfg.command}`, 20, 'static_check_unprovable'); }
      gateErr = await runGateCheck(staticCfg.command, 'staticCheck', 'static_check', 'static_check_failed');
      if (gateErr) return gateErr;
    }

    const headErr = checkPreMergeHead(); if (headErr) return headErr;
    const changedFiles = diffNamesZ(cwd, ['--no-renames', 'HEAD']);
    const doneTasks = parsed.tasks.filter((item) => item.done && item.verify);
    const replayIds = new Set(regressionReplays(task, doneTasks, changedFiles));
    const regressionStart = Date.now();
    let replayed = 0;
    for (const prior of doneTasks) {
      if (prior.id === taskId || !replayIds.has(prior.id)) continue;
      const legs = verifyLegs(prior.verify).filter((leg) => !leg.broad);
      if (!legs.length) continue;
      replayed += 1;
      const regCmd = legs.map((leg) => leg.command).join(' && ');
      const reg = await runShell(regCmd, { cwd, timeout, capture: quiet });
      if (reg.error || reg.status !== 0 || reg.signal || reg.timedOut || reg.overflow) {
        const ab = abortOwnedMerge(); if (ab) return ab;
        return fail(`merge would regress already-Done ${prior.id}: ${regCmd}\n  If the replay failed because the environment it needs is absent (service, port, package, env var),\n  fix the environment and re-run merge. Do not edit the Verify command or the tests.`, 21);
      }
    }
    if (replayed > 0 && porcelain() !== before) { const ab = abortOwnedMerge(); return ab || fail('regression check changed worktree', 21); }
    timing.regression = Date.now() - regressionStart;
    timing.replayed = replayed;
    timing.total = Date.now() - startedAt;

    const headErr2 = checkPreMergeHead(); if (headErr2) return headErr2;
    const lines = fs.readFileSync(tasksFile, 'utf8').split('\n');
    const index = task.line - 1;
    const parsedLine = parseTaskLine(lines[index]);
    if (!parsedLine || parsedLine.id !== taskId || parsedLine.checked) return fail(`cannot locate unfinished ${taskId} at frozen line ${task.line}`);
    lines[index] = lines[index].replace(/^(\s*[-*]\s*\[) /, '$1x');
    lines.splice(index + 1, 0, `  - Done: source=${s7(tip)} review=worker`);
    fs.writeFileSync(tasksFile, lines.join('\n'));
    fs.mkdirSync(path.dirname(runLog), { recursive: true });
    fs.appendFileSync(runLog, `- ${new Date().toISOString()} merge task=${taskId} source=${tip} verify=${JSON.stringify(task.verify)} timing_ms=${JSON.stringify(timing)}\n`);
    git(['add', tasksFile, runLog]);
    git(['commit', '-m', `merge(${taskId}): ${branch}`, '-m', [
      `Pipeline-Task: ${taskId}`, `Pipeline-Source: ${tip}`,
      ...[...authors].sort().map((id) => `Pipeline-Author: ${id}`),
      `Pipeline-Role: ${task.review === 'mechanical' ? 'mechanical' : task.review}`,
    ].join('\n')]);
    try { clearMergeState(cwd, change, taskId); mergeState = null; }
    catch (e) { const m = `[merge-task] merged, but cannot clear merge state: ${e.message}`; err.push(m); if (!quiet) console.error(m); return { status: 3, stdout: out.join('\n'), stderr: err.join('\n') }; }

    recordEvent('merge_task', { tier: '3', ok: true, exit: 0, durationMs: timing.total, count: replayed, repo: repoOrigin }, { cwd: repoOrigin });
    const msg = `[merge-task] merged ${taskId} from ${s7(tip)} as ${s7(git(['rev-parse', 'HEAD']))}`;
    out.push(msg);
    if (!quiet) console.log(msg);
    return { status: 0, stdout: out.join('\n'), stderr: err.join('\n') };
  } catch (e) {
    return fail(e?.msg || e?.message || String(e), e?.code || 1);
  }
}

if (isMain(import.meta.url)) runMergeTask().then((r) => process.exit(r.status));
