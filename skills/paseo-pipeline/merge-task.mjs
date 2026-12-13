#!/usr/bin/env node
// Safe merge gate. The only writer of integration history.
// Dependencies, scope, provenance, frozen Verify, regression, then --no-ff.
// Task-level review is gone: quality is owned by the FINAL integrated review.
// The optional third argument is a legacy review tag, used only as a base hint.

import { parseOptions } from './lib/cli.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { parseTasks, parseTaskLine, isFileWithinScopes, isTestPath, graphErrors, taskErrorsFor, verifyLegs, auditTestInfra } from './lib/tasks.mjs';
import { mergeDeps, regressionReplays } from './lib/schedule.mjs';
import {
  runGit, primaryWorktree, defaultBranchOf, diffNamesZ, repoTopLevel, resolveCommit, commitTrailers, worktreeForBranch,
} from './lib/git.mjs';
import { writeMergeState, clearMergeState } from './lib/merge-state.mjs';
import { patchIdOf as patchIdFor, samePatchCommits as samePatchCommitsFor, scanWriterCommits } from './lib/provenance.mjs';
import { missingDependency, dependencyMessage } from './lib/toolchain.mjs';
import { filterDirtyPorcelain } from './lib/paths.mjs';
import { runShell, parseTestOutput } from './lib/verify-runner.mjs';
import { resolveTaskStaticCheck } from './lib/verify-policy.mjs';
import { verifyInterfaceExports, readOracleProof, runRedProof } from './lib/oracle-check.mjs';
import { recordEvent } from './lib/telemetry.mjs';
const usage = 'Usage: merge-task.mjs <branch> <task-id> [<legacy-review-tag>] [--timeout ms] [--allow-test-infra] [--strict-oracle]';
const repoOrigin = primaryWorktree(process.cwd()) || process.cwd();
const REASONS = {
  2: 'usage', 3: 'state_error', 10: 'merge_conflict', 20: 'verify_failed', 21: 'regression_failed',
  30: 'scope_violation', 31: 'provenance_error', 34: 'base_drift', 35: 'dep_not_done',
  36: 'missing_deps', 37: 'retry_cap', 38: 'oracle_tampering', 39: 'tautological_oracle',
};
let mergeState = null;
function fail(message, code = 1, reasonOverride = null) {
  if (mergeState) {
    try { writeMergeState(undefined, mergeState.change, mergeState.task, { tip: mergeState.tip, status: 'failed', code }); }
    catch (error) { console.error(`[merge-task] cannot record failure: ${error.message}`); }
  }
  recordEvent('merge_task', { tier: '3', ok: false, exit: code, reasonCode: reasonOverride || REASONS[code] || 'merge_failed', repo: repoOrigin }, { cwd: repoOrigin });
  console.error(`[merge-task] Error: ${message}`);
  process.exit(code);
}

function git(args) {
  const result = runGit(undefined, args);
  if (result.error) fail(`git ${args[0]} failed: ${result.error.message}`);
  if (result.status !== 0) fail(`git ${args.join(' ')} failed\n${result.stdout}${result.stderr}`);
  return result.stdout.trim();
}
const mergeHead = () => {
  const r = runGit(undefined, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
  return r.status === 0 ? r.stdout.trim() : null;
};
// Anomaly guard only; this does not provide mutual exclusion.
function abortOwnedMerge() {
  const current = mergeHead();
  if (current && current !== tip) fail('MERGE_HEAD is not owned by this merge; stop and reconcile integration state', 3);
  if (current === tip) runGit(undefined, ['merge', '--abort']);
}
function requirePreMergeHead() {
  const current = mergeHead();
  if (current && current !== tip) fail('MERGE_HEAD is not owned by this merge; stop and reconcile integration state', 3);
  if (git(['rev-parse', 'HEAD']) !== preMergeHead) fail('integration HEAD changed during merge; stop and reconcile integration state', 3);
}

const CHERRY_PICK = /\(cherry picked from commit ([0-9a-f]{7,64})\)/i;
const authorKey = (commit) => commitTrailers(undefined, commit, 'Pipeline-Author').map((id) => id.toLowerCase()).sort().join(',');
const gitAdapter = (cwd, args, options) => runGit(cwd, args, options);
const patchIdOf = (commit) => patchIdFor(commit, { git: gitAdapter });
const samePatchCommits = (commit) => samePatchCommitsFor(commit, { git: gitAdapter });
const s7 = (sha) => sha.slice(0, 7);

const timing = {};
const startedAt = Date.now();
let parsedArgs;
try { parsedArgs = parseOptions(process.argv.slice(2), { timeout: 'value', 'allow-attempt-over': 'boolean', 'allow-test-infra': 'boolean', 'strict-oracle': 'boolean' }); }
catch (error) { fail(error.message, 2); }
const allowAttemptOver = !!parsedArgs.options['allow-attempt-over'];
const allowTestInfra = !!parsedArgs.options['allow-test-infra'];
const strictOracle = Boolean(parsedArgs.options['strict-oracle']) || process.env.PIPELINE_ORACLE_MODE === 'strict';
const timeoutRaw = parsedArgs.options.timeout ?? '1800000';
const timeout = Number(timeoutRaw);
if (!/^\d+$/.test(timeoutRaw) || !Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2147483647) fail('--timeout needs a positive integer in milliseconds (maximum 2147483647)', 2);
const args = parsedArgs.positional;
const [branch, taskId, baseHint] = args;
if (!branch || !taskId || args.length > 3) fail(usage, 2);

const match = branch.match(/^task\/([^/]+)\/([A-Za-z][A-Za-z0-9]*-\d+)(?:-a(\d+))?$/);
if (!match) fail(`branch must be task/<change>/<task-id>[-aN]: ${branch}`);
const change = match[1];
if (match[2] !== taskId) fail(`branch task ID ${match[2]} does not match requested ${taskId}`);
if (Number(match[3] ?? 1) > 3 && !allowAttemptOver) fail(`${branch} is attempt ${match[3]}; breaker allows 3 without human approval (pass --allow-attempt-over)`, 37);

if (git(['branch', '--show-current']) !== `integration/${change}`) fail(`current branch must be integration/${change}`);
const preMergeHead = git(['rev-parse', 'HEAD']);
const tip = git(['rev-parse', '--verify', `${branch}^{commit}`]);
if (mergeHead()) fail('MERGE_HEAD is not owned by this merge; stop and reconcile integration state', 3);
const doneFile = path.join('openspec', 'changes', change, 'tasks.md');
if (filterDirtyPorcelain(git(['status', '--porcelain=v1', '--untracked-files=all'])).dirtyText === '' && fs.existsSync(doneFile)) {
  const prior = parseTasks(fs.readFileSync(doneFile, 'utf8'));
  if (!graphErrors(prior.errors).length) {
    const completed = prior.tasks.find((item) => item.id === taskId)?.done;
    if (completed) fail(`${taskId} is already Done (${completed.source}); do not re-dispatch`);
  }
}
try {
  writeMergeState(undefined, change, taskId, { tip, status: 'pending' });
  mergeState = { change, task: taskId, tip };
} catch (error) { fail(`cannot record merge state: ${error.message}`, 3); }
if (filterDirtyPorcelain(git(['status', '--porcelain=v1', '--untracked-files=all'])).dirtyText !== '') fail('integration worktree must be clean');

const tasksFile = path.join('openspec', 'changes', change, 'tasks.md');
const runLog = path.join('openspec', 'changes', change, 'run-log.md');
if (!fs.existsSync(tasksFile)) fail(`missing ${tasksFile}`);
const parsed = parseTasks(fs.readFileSync(tasksFile, 'utf8'));
const graph = graphErrors(parsed.errors);
if (graph.length) fail(`invalid tasks graph:\n${graph.map((x) => `${x.code}: ${x.message}`).join('\n')}`);
const task = parsed.tasks.find((item) => item.id === taskId);
if (!task) fail(`unknown task ${taskId}`);
const taskErrors = taskErrorsFor(parsed.errors, taskId);
if (taskErrors.length) fail(`invalid task ${taskId}:\n${taskErrors.map((x) => `${x.code}: ${x.message}`).join('\n')}`);
if (task.done) fail(`${taskId} is already Done (${task.done.source}); do not re-dispatch`);
for (const dep of mergeDeps(task)) {
  const parent = parsed.tasks.find((item) => item.id === dep);
  if (!parent?.done) fail(`${taskId} ${task.depends.includes(dep) ? 'dependency' : 'Uses'} ${dep} is not Done`, 35);
}

const base = baseHint
  ? git(['rev-parse', '--verify', `${(String(baseHint).match(/@([0-9a-f]{7,40})\/([0-9a-f]{7,40})\)$/)?.[2] || baseHint)}^{commit}`])
  : git(['merge-base', preMergeHead, tip]);
for (const [ref, label] of [[base, 'base'], [tip, 'tip']]) {
  if (runGit(undefined, ['merge-base', '--is-ancestor', base, ref]).status !== 0) fail(`${label} is inconsistent`, 34);
}
if (runGit(undefined, ['merge-base', '--is-ancestor', base, preMergeHead]).status !== 0) fail('base is not an ancestor of integration HEAD; rebase the task branch', 34);

const files = diffNamesZ(undefined, ['--no-renames', `${base}..${tip}`]);
const testInfra = auditTestInfra(files);
if (testInfra.length && !allowTestInfra) fail(`test infrastructure changes require human approval (--allow-test-infra): ${testInfra.join(', ')}`, 38);
for (const file of files) if (!isFileWithinScopes(file, task.scope)) fail(`${file} is outside ${taskId} Write scope`, 30);

const commits = git(['rev-list', '--reverse', `${base}..${tip}`]).split(/\r?\n/).filter(Boolean);
if (!commits.length) fail('task branch has no commits', 31);
const callerAgentId = String(process.env.PASEO_AGENT_ID || '').trim().toLowerCase();
const prov = scanWriterCommits({ cwd: undefined, commits, allowTestInfra, callerAgentId });
if (!prov.ok) {
  if (prov.kind === 'self_author') fail(`${s7(prov.commit)} was authored by the calling orchestrator (${callerAgentId.slice(0, 8)}); main session must never edit or commit task code — dispatch the task worker instead`, 31, 'orchestrator_self_author');
  if (prov.kind === 'bad_commit_files') fail(`cannot inspect files in commit ${s7(prov.commit)}`, 31);
  if (prov.kind === 'ceshi_tampered') fail(`${s7(prov.commit)} modifies ceshi Red-test path(s) (${prov.tampered.join(', ')}); pass --allow-test-infra after human ruling`, 38);
  fail(`${s7(prov.commit)} lacks valid writer Pipeline-Role/Pipeline-Author trailers`, 31);
}
const authors = prov.authors;
for (const commit of commits) {
  const picked = git(['show', '-s', '--format=%B', commit]).match(CHERRY_PICK);
  if (picked) {
    const sourceSha = resolveCommit(undefined, `${picked[1]}^{commit}`);
    if (!sourceSha) fail(`${s7(commit)} claims cherry picked from ${picked[1]}, which does not exist`, 31);
    if (patchIdOf(commit) !== patchIdOf(sourceSha)) fail(`${s7(commit)} cherry-pick patch-id differs from ${s7(sourceSha)}; the pick changed the diff`, 31);
    if (authorKey(commit) !== authorKey(sourceSha)) fail(`${s7(commit)} cherry-pick Pipeline-Author (${authorKey(commit) || 'none'}) differs from ${s7(sourceSha)} (${authorKey(sourceSha) || 'none'})`, 31);
  } else {
    const samePatch = samePatchCommits(commit);
    if (samePatch === null) fail(`${s7(commit)}: cannot verify cherry-pick provenance (git log/patch-id failed or the history scan exceeded its buffer); refusing to merge an unverified commit`, 31);
    const other = samePatch.find((sha) => authorKey(sha) !== authorKey(commit));
    if (other) fail(`${s7(commit)} restates ${s7(other)} but Pipeline-Author differs and no "(cherry picked from commit ...)" marker is present; replay with git cherry-pick -x`, 31);
  }
}

if (base !== preMergeHead) {
  const integrationFiles = new Set(diffNamesZ(undefined, ['--no-renames', `${base}..${preMergeHead}`]));
  if (files.some((file) => integrationFiles.has(file))) fail('integration drift overlaps task files; re-run after rebasing', 34);
}
const defaultBranch = defaultBranchOf(undefined);
if (defaultBranch) {
  const clash = diffNamesZ(undefined, ['--no-renames', `HEAD...${defaultBranch}`]).filter((f) => isFileWithinScopes(f, task.scope) || files.includes(f));
  if (clash.length) fail(`${defaultBranch} advanced on task scope (${clash.join(', ')}); sync integration/${change} with \`git merge --no-ff ${defaultBranch}\` and re-verify`, 34);
}

if (runGit(undefined, ['merge', '--no-ff', '--no-commit', tip]).status !== 0) {
  abortOwnedMerge();
  fail('merge conflict', 10);
}
const ifaceCheck = verifyInterfaceExports(process.cwd(), task);
if (!ifaceCheck.ok) {
  abortOwnedMerge();
  fail(`missing declared Interface export(s): ${ifaceCheck.missing.map((m) => `${m.spec} (${m.reason})`).join(', ')}`, 20, 'missing_interface_export');
}
if (strictOracle) {
  const taskWt = worktreeForBranch(undefined, branch);
  let proof = readOracleProof(taskWt || process.cwd(), tip);
  if (!proof && files.some(isTestPath)) {
    const rp = await runRedProof({ cwd: taskWt || process.cwd(), base, head: tip, verifyCommands: [task.verify], timeout });
    proof = { tip, redProof: rp };
  }
  if (proof?.redProof?.tautological) {
    abortOwnedMerge();
    fail(`strict oracle rejected tautological Red-Proof for ${taskId} @ ${s7(tip)} (${(proof.redProof.testedFiles || []).join(', ')})`, 39, 'tautological_oracle');
  }
}
const porcelain = () => git(['status', '--porcelain=v1', '--untracked-files=all']);
const before = porcelain();

async function runGateCheck(cmd, timingKey, label, reasonOverride) {
  const t0 = Date.now();
  const res = await runShell(cmd, { timeout, capture: true, streamToStdout: true });
  timing[timingKey] = Date.now() - t0;
  const dirtyChanged = porcelain() !== before;
  if (!dirtyChanged && res.status !== 0) {
    const missing = missingDependency(res.output);
    if (missing) {
      abortOwnedMerge();
      fail(`${label}: ${dependencyMessage(missing)}`, 36);
    }
  }
  if (!dirtyChanged && res.status !== 0) {
    const missing = missingDependency(res.output);
    if (missing) {
      abortOwnedMerge();
      fail(`${label}: ${dependencyMessage(missing)}`, 36);
    }
  }
  const testSummary = !dirtyChanged && !res.error && !res.signal && !res.timedOut && !res.overflow
    ? parseTestOutput(res.output)
    : null;
  if (testSummary?.empty) {
    abortOwnedMerge();
    fail(`${label} EMPTY_TEST_RUN: test runner executed 0 tests for ${cmd}`, 20, 'verify_empty_tests');
  }
  if (res.error || res.status !== 0 || res.signal || res.timedOut || res.overflow || dirtyChanged) {
    abortOwnedMerge();
    fail(`${label} failed or changed worktree: ${cmd}`, 20, reasonOverride);
  }
}

await runGateCheck(task.verify, 'verify', 'frozen Verify');
const staticCfg = resolveTaskStaticCheck(task.verify, { repoRoot: repoTopLevel(undefined) });
if (staticCfg) {
  if (!staticCfg.valid) {
    abortOwnedMerge();
    fail(`static_check is unprovable: ${staticCfg.reason || staticCfg.command}`, 20, 'static_check_unprovable');
  }
  await runGateCheck(staticCfg.command, 'staticCheck', 'static_check', 'static_check_failed');
}

requirePreMergeHead();
const changedFiles = diffNamesZ(undefined, ['--no-renames', 'HEAD']);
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
  const regression = await runShell(regCmd, { timeout, capture: false });
  if (regression.error || regression.status !== 0 || regression.signal || regression.timedOut || regression.overflow) {
    abortOwnedMerge();
    // A replay failure has two causes and the gate cannot tell them apart: a real regression from
    // this merge, or an environment the Verify needed (a service, a port, a package) that is not
    // present here. Naming both stops the operator from "fixing" a test that is not broken.
    fail(`merge would regress already-Done ${prior.id}: ${regCmd}\n`
      + '  If the replay failed because the environment it needs is absent (service, port, package, env var),\n'
      + '  fix the environment and re-run merge. Do not edit the Verify command or the tests.', 21);
  }
}
if (porcelain() !== before) {
  abortOwnedMerge();
  fail('regression check changed worktree', 21);
}
timing.regression = Date.now() - regressionStart;
timing.replayed = replayed;
timing.total = Date.now() - startedAt;

requirePreMergeHead();
const lines = fs.readFileSync(tasksFile, 'utf8').split('\n');
const index = task.line - 1;
const parsedLine = parseTaskLine(lines[index]);
if (!parsedLine || parsedLine.id !== taskId || parsedLine.checked) fail(`cannot locate unfinished ${taskId} at frozen line ${task.line}`);
lines[index] = lines[index].replace(/^(\s*[-*]\s*\[) /, '$1x');
lines.splice(index + 1, 0, `  - Done: source=${tip.slice(0, 7)} review=worker`);
fs.writeFileSync(tasksFile, lines.join('\n'));
fs.mkdirSync(path.dirname(runLog), { recursive: true });
fs.appendFileSync(runLog, `- ${new Date().toISOString()} merge task=${taskId} source=${tip} verify=${JSON.stringify(task.verify)} timing_ms=${JSON.stringify(timing)}\n`);
git(['add', tasksFile, runLog]);
git(['commit', '-m', `merge(${taskId}): ${branch}`, '-m', [
  `Pipeline-Task: ${taskId}`,
  `Pipeline-Source: ${tip}`,
  ...[...authors].sort().map((id) => `Pipeline-Author: ${id}`),
  `Pipeline-Role: ${task.review === 'mechanical' ? 'mechanical' : task.review}`,
].join('\n')]);
try {
  clearMergeState(undefined, change, taskId);
  mergeState = null;
} catch (error) {
  console.error(`[merge-task] merged, but cannot clear merge state: ${error.message}`);
  process.exit(3);
}
recordEvent('merge_task', { tier: '3', ok: true, exit: 0, durationMs: timing.total, count: replayed, repo: repoOrigin }, { cwd: repoOrigin });
console.log(`[merge-task] merged ${taskId} from ${s7(tip)} as ${s7(git(['rev-parse', 'HEAD']))}`);
