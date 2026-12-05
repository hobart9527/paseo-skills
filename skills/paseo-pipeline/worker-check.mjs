#!/usr/bin/env node
// Worker pre-delivery self-check: scope (30), trailers (31), ceshi tampering (38), Verify (20/36).
import fs from 'node:fs';
import path from 'node:path';
import { parseTasks, isFileWithinScopes, taskErrorsFor, graphErrors, auditTestInfra } from './lib/tasks.mjs';
import { runGit, primaryWorktree, defaultBranchOf, diffNamesZ, repoTopLevel, resolveCommit } from './lib/git.mjs';
import { filterDirtyPorcelain } from './lib/paths.mjs';
import { scanWriterCommits } from './lib/provenance.mjs';
import { runVerifyCommand } from './lib/verify-runner.mjs';
import { resolveTaskStaticCheck } from './lib/verify-policy.mjs';
import { parseOptions } from './lib/cli.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const usage = 'Usage: worker-check.mjs <change-dir> <task-id> [--timeout ms] [--allow-test-infra] [--static-check cmd] [--red-proof] [--strict-oracle] [--mutate]';
const repoOrigin = primaryWorktree(process.cwd()) || process.cwd();

function fail(message, code = 1, reasonCode = 'check_failed') {
  console.error(message);
  recordEvent('worker_check', { ok: false, exit: code, reasonCode, repo: repoOrigin }, { cwd: repoOrigin });
  process.exit(code);
}

let parsedArgs;
try {
  parsedArgs = parseOptions(process.argv.slice(2), {
    timeout: 'value', 'allow-test-infra': 'boolean', 'static-check': 'value',
    'red-proof': 'boolean', 'strict-oracle': 'boolean', mutate: 'boolean',
  });
} catch (error) {
  console.error(`[worker-check] ${error.message}\n${usage}`);
  process.exit(2);
}

const [changeDirArg, taskId] = parsedArgs.positional;
if (!changeDirArg || !taskId || parsedArgs.positional.length > 2) {
  console.error(usage);
  process.exit(2);
}

const timeout = Number(parsedArgs.options.timeout ?? '1800000');
const changeDir = path.resolve(changeDirArg);
const change = path.basename(changeDir);
const allowTestInfra = Boolean(parsedArgs.options['allow-test-infra']);

function git(args) {
  const res = runGit(process.cwd(), args);
  if (res.status !== 0) fail(`[worker-check] git ${args.join(' ')} failed: ${res.stderr}`, 1, 'git_error');
  return res.stdout.trim();
}

const dirtyState = filterDirtyPorcelain(git(['status', '--porcelain=v1', '--untracked-files=all']));
if (dirtyState.dirtyText) fail('[worker-check] worktree has uncommitted changes; commit your work first', 1, 'dirty_worktree');
if (dirtyState.scratchUntracked.length) console.log(`[worker-check] ADVISE ignoring ephemeral scratch: ${dirtyState.scratchUntracked.join(', ')}`);

const tasksFile = path.join(changeDir, 'tasks.md');
if (!fs.existsSync(tasksFile)) fail(`[worker-check] missing ${tasksFile}`, 1, 'missing_tasks');
const parsed = parseTasks(fs.readFileSync(tasksFile, 'utf8'));
if (graphErrors(parsed.errors).length) fail('[worker-check] invalid tasks graph', 1, 'invalid_graph');
const task = parsed.tasks.find((item) => item.id === taskId);
if (!task) fail(`[worker-check] unknown task ${taskId}`, 1, 'unknown_task');
if (taskErrorsFor(parsed.errors, taskId).length) fail(`[worker-check] invalid task ${taskId}`, 1, 'invalid_task');

const integrationRef = `refs/heads/integration/${change}`;
const hasIntegration = Boolean(resolveCommit(process.cwd(), integrationRef));
const defaultBranch = defaultBranchOf(process.cwd());
let base = null;
if (hasIntegration) {
  base = git(['merge-base', integrationRef, 'HEAD']);
} else if (defaultBranch) {
  const mb = runGit(process.cwd(), ['merge-base', defaultBranch, 'HEAD']);
  if (mb.status === 0 && mb.stdout.trim()) base = mb.stdout.trim();
}
if (!base) base = git(['rev-list', '--max-parents=0', 'HEAD']).split('\n')[0];
const tip = git(['rev-parse', 'HEAD']);

const changedFiles = diffNamesZ(process.cwd(), ['--no-renames', `${base}..${tip}`]);
const testInfra = auditTestInfra(changedFiles);
if (testInfra.length && !allowTestInfra) {
  fail(`[worker-check] TEST_ORACLE_TAMPERING: test infrastructure changes require human approval (--allow-test-infra): ${testInfra.join(', ')}`, 38, 'oracle_tampering');
}
for (const file of changedFiles) {
  if (!isFileWithinScopes(file, task.scope)) fail(`[worker-check] SCOPE_VIOLATION: ${file} is outside ${taskId} Write scope`, 30, 'scope_violation');
}
if (defaultBranch) {
  const mainFiles = diffNamesZ(process.cwd(), ['--no-renames', `${base}...${defaultBranch}`]);
  const clash = mainFiles.filter((file) => isFileWithinScopes(file, task.scope) || changedFiles.includes(file));
  if (clash.length) fail(`[worker-check] BASE_DRIFT: ${defaultBranch} advanced on task scope (${clash.join(', ')}); sync base and re-verify`, 34, 'base_drift');
}

const commits = git(['rev-list', '--reverse', `${base}..${tip}`]).split(/\r?\n/).filter(Boolean);
if (!commits.length) fail('[worker-check] no commits ahead of integration base', 31, 'no_commits');

const prov = scanWriterCommits({ cwd: process.cwd(), commits, allowTestInfra });
if (!prov.ok) {
  if (prov.kind === 'ceshi_tampered') {
    fail(`[worker-check] TEST_ORACLE_TAMPERING: ${prov.commit.slice(0, 7)} modified ceshi-authored Red test file(s): ${prov.tampered.join(', ')}`, 38, 'oracle_tampering');
  }
  fail(`[worker-check] PROVENANCE_ERROR: ${prov.commit.slice(0, 7)} lacks valid Pipeline-Role / Pipeline-Author trailers`, 31, 'provenance_error');
}

async function runGateVerify(cmd, failCode, reasonCode) {
  const res = await runVerifyCommand(cmd, { cwd: process.cwd(), timeout, streamToStdout: true });
  if (!res.ok) {
    if (res.missingMessage) fail(`[worker-check] MISSING_DEPS: ${res.missingMessage}`, 36, 'missing_deps');
    fail(`[worker-check] ${failCode}: ${cmd}${res.dirtyChanged ? ' (modified worktree)' : ''}`, 20, reasonCode);
  }
  return res.durationMs || 0;
}

const verifyDurationMs = await runGateVerify(task.verify, 'VERIFY_FAILED', 'verify_failed');
const staticCfg = resolveTaskStaticCheck(task.verify, {
  repoRoot: repoTopLevel(process.cwd()),
  explicitCmd: parsedArgs.options['static-check'],
});
let staticDurationMs = 0;
if (staticCfg) {
  if (!staticCfg.valid) fail(`[worker-check] STATIC_CHECK_UNPROVABLE: ${staticCfg.reason || staticCfg.command}`, 20, 'static_check_unprovable');
  staticDurationMs = await runGateVerify(staticCfg.command, 'STATIC_CHECK_FAILED', 'static_check_failed');
}

const strictOracle = Boolean(parsedArgs.options['strict-oracle']) || process.env.PIPELINE_ORACLE_MODE === 'strict';
const wantRedProof = Boolean(parsedArgs.options['red-proof']) || strictOracle;
const wantMutate = Boolean(parsedArgs.options.mutate);
if (wantRedProof || wantMutate) {
  const { runRedProof, runMicroMutation, writeOracleProof } = await import('./lib/oracle-check.mjs');
  let redProof = null;
  let mutation = null;
  if (wantRedProof) {
    redProof = await runRedProof({ cwd: process.cwd(), base, head: tip, verifyCommands: [task.verify], timeout });
    if (redProof?.tautological) {
      if (strictOracle) fail(`[worker-check] TAUTOLOGICAL_ORACLE: new/modified tests pass against base without prod changes (${(redProof.testedFiles || []).join(', ')})`, 39, 'tautological_oracle');
      console.log(`[worker-check] ADVISE TAUTOLOGICAL_ORACLE: tests pass on base (${(redProof.testedFiles || []).join(', ')})`);
    }
  }
  if (wantMutate) mutation = await runMicroMutation({ cwd: process.cwd(), base, head: tip, verifyCommands: [task.verify], timeout });
  if (redProof || mutation) writeOracleProof(process.cwd(), { tip, base, taskId, redProof, mutation });
}

recordEvent('worker_check', { ok: true, exit: 0, durationMs: verifyDurationMs + staticDurationMs, count: changedFiles.length, repo: repoOrigin }, { cwd: repoOrigin });
console.log(`[worker-check] PASS ${taskId} tip=${tip.slice(0, 7)} files=${changedFiles.length} durationMs=${verifyDurationMs + staticDurationMs}`);
