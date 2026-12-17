#!/usr/bin/env node
// Worker pre-delivery self-check: scope (30), trailers (31), ceshi tampering (38), Verify (20/36).
import path from 'node:path';
import { isFileWithinScopes, isTestPath } from './lib/tasks.mjs';
import { runGit, primaryWorktree, defaultBranchOf, diffNamesZ, repoTopLevel, resolveCommit } from './lib/git.mjs';
import { filterDirtyPorcelain } from './lib/paths.mjs';
import { loadValidatedTaskFromChange, validateTaskRange } from './lib/task-gate.mjs';
import { loadHarnessConfig } from './lib/harness-config.mjs';
import { runVerifyCommand } from './lib/verify-runner.mjs';
import { resolveTaskStaticCheck } from './lib/verify-policy.mjs';
import { parseOptions, isMain } from './lib/cli.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const USAGE = 'Usage: worker-check.mjs <change-dir> <task-id> [--timeout ms] [--allow-test-infra] [--static-check cmd] [--red-proof] [--no-red-proof] [--strict-oracle] [--mutate]';

export async function runWorkerCheck(argv = process.argv.slice(2), { cwd = process.cwd(), quiet = false } = {}) {
  const repoOrigin = primaryWorktree(cwd) || cwd;
  const out = [];
  const err = [];
  const log = (m) => { out.push(m); if (!quiet) console.log(m); };
  const fail = (message, code = 1, reasonCode = 'check_failed') => {
    err.push(message);
    if (!quiet) console.error(message);
    recordEvent('worker_check', { ok: false, exit: code, reasonCode, repo: repoOrigin }, { cwd: repoOrigin });
    return { status: code, stdout: out.join('\n'), stderr: err.join('\n') };
  };

  let parsedArgs;
  try {
    parsedArgs = parseOptions(argv, { timeout: 'value', 'allow-test-infra': 'boolean', 'static-check': 'value', 'red-proof': 'boolean', 'no-red-proof': 'boolean', 'strict-oracle': 'boolean', mutate: 'boolean' });
  } catch (e) {
    const m = `[worker-check] ${e.message}\n${USAGE}`;
    if (!quiet) console.error(m);
    return { status: 2, stdout: '', stderr: m };
  }
  const [changeDirArg, taskId] = parsedArgs.positional;
  if (!changeDirArg || !taskId || parsedArgs.positional.length > 2) {
    if (!quiet) console.error(USAGE);
    return { status: 2, stdout: '', stderr: USAGE };
  }

  const timeout = Number(parsedArgs.options.timeout ?? '1800000');
  const changeDir = path.resolve(cwd, changeDirArg);
  const change = path.basename(changeDir);
  const allowTestInfra = Boolean(parsedArgs.options['allow-test-infra']);
  const git = (args) => {
    const r = runGit(cwd, args);
    return r.status === 0 ? { ok: true, out: r.stdout.trim() } : { ok: false, err: `[worker-check] git ${args.join(' ')} failed: ${r.stderr}` };
  };

  const harnessCfg = loadHarnessConfig(repoTopLevel(cwd) || cwd);
  const ephemeralPaths = harnessCfg?.verify?.ephemeralPaths || [];
  const st = git(['status', '--porcelain=v1', '--untracked-files=all']);
  if (!st.ok) return fail(st.err, 1, 'git_error');
  const dirtyState = filterDirtyPorcelain(st.out, { ephemeralPaths });
  if (dirtyState.dirtyText) return fail('[worker-check] worktree has uncommitted changes; commit your work first', 1, 'dirty_worktree');
  if (dirtyState.scratchUntracked.length) log(`[worker-check] ADVISE ignoring ephemeral scratch: ${dirtyState.scratchUntracked.join(', ')}`);

  const loaded = loadValidatedTaskFromChange(changeDir, taskId);
  if (!loaded.ok) return fail(`[worker-check] ${loaded.message}`, 1, loaded.reasonCode);
  const { task } = loaded;

  const integrationRef = `refs/heads/integration/${change}`;
  const defaultBranch = defaultBranchOf(cwd);
  let base = null;
  if (resolveCommit(cwd, integrationRef)) {
    const mb = git(['merge-base', integrationRef, 'HEAD']);
    if (!mb.ok) return fail(mb.err, 1, 'git_error');
    base = mb.out;
  } else if (defaultBranch) {
    const mb = runGit(cwd, ['merge-base', defaultBranch, 'HEAD']);
    if (mb.status === 0 && mb.stdout.trim()) base = mb.stdout.trim();
  }
  if (!base) {
    const root = git(['rev-list', '--max-parents=0', 'HEAD']);
    if (!root.ok) return fail(root.err, 1, 'git_error');
    base = root.out.split('\n')[0];
  }
  const tipRes = git(['rev-parse', 'HEAD']);
  if (!tipRes.ok) return fail(tipRes.err, 1, 'git_error');
  const tip = tipRes.out;

  const check = validateTaskRange({ cwd, base, tip, task, taskId, allowTestInfra });
  if (!check.ok) {
    if (check.kind === 'test_infra') return fail(`[worker-check] TEST_ORACLE_TAMPERING: test infrastructure changes require human approval (--allow-test-infra): ${check.testInfra.join(', ')}`, 38, 'oracle_tampering');
    if (check.kind === 'scope') return fail(`[worker-check] SCOPE_VIOLATION: ${check.escaped} is outside ${taskId} Write scope`, 30, 'scope_violation');
    if (check.kind === 'no_commits') return fail('[worker-check] no commits ahead of integration base', 31, 'no_commits');
    if (check.kind === 'ceshi_tampered') return fail(`[worker-check] TEST_ORACLE_TAMPERING: ${check.prov.commit.slice(0, 7)} modified ceshi-authored Red test file(s): ${check.prov.tampered.join(', ')}`, 38, 'oracle_tampering');
    if (check.kind === 'git') return fail(`[worker-check] git rev-list failed: ${check.stderr}`, 1, 'git_error');
    return fail(`[worker-check] PROVENANCE_ERROR: ${check.prov.commit.slice(0, 7)} lacks valid Pipeline-Role / Pipeline-Author trailers`, 31, 'provenance_error');
  }
  const changedFiles = check.files;
  if (defaultBranch) {
    const clash = diffNamesZ(cwd, ['--no-renames', `${base}...${defaultBranch}`]).filter((f) => isFileWithinScopes(f, task.scope) || changedFiles.includes(f));
    if (clash.length) return fail(`[worker-check] BASE_DRIFT: ${defaultBranch} advanced on task scope (${clash.join(', ')}); sync base and re-verify`, 34, 'base_drift');
  }

  const runGateVerify = async (cmd, failCode, reasonCode) => {
    const res = await runVerifyCommand(cmd, { cwd, timeout, streamToStdout: !quiet });
    if (!res.ok) return res.missingMessage ? fail(`[worker-check] MISSING_DEPS: ${res.missingMessage}`, 36, 'missing_deps') : fail(`[worker-check] ${failCode}: ${cmd}${res.dirtyChanged ? ' (modified worktree)' : ''}`, 20, reasonCode);
    if (res.testSummary?.empty) return fail(`[worker-check] EMPTY_TEST_RUN: test runner executed 0 tests for ${cmd}`, 20, 'verify_empty_tests');
    return { ok: true, res };
  };

  const strictOracle = Boolean(parsedArgs.options['strict-oracle']) || process.env.PIPELINE_ORACLE_MODE === 'strict';
  const vRun = await runGateVerify(task.verify, 'VERIFY_FAILED', 'verify_failed');
  if (!vRun.ok) return vRun;
  const verifyRun = vRun.res;
  const scenHits = verifyRun.testSummary?.scenHits || [];
  if ((verifyRun.testSummary?.skipped || 0) > 0) {
    if (strictOracle) return fail(`[worker-check] SKIPPED_TESTS: ${verifyRun.testSummary.skipped} test(s) skipped under strict oracle`, 39, 'skipped_tests');
    log(`[worker-check] ADVISE SKIPPED_TESTS: ${verifyRun.testSummary.skipped} test(s) skipped`);
  }

  const staticCfg = resolveTaskStaticCheck(task.verify, { repoRoot: repoTopLevel(cwd), explicitCmd: parsedArgs.options['static-check'] });
  let staticDurationMs = 0;
  if (staticCfg) {
    if (!staticCfg.valid) return fail(`[worker-check] STATIC_CHECK_UNPROVABLE: ${staticCfg.reason || staticCfg.command}`, 20, 'static_check_unprovable');
    const sRun = await runGateVerify(staticCfg.command, 'STATIC_CHECK_FAILED', 'static_check_failed');
    if (!sRun.ok) return sRun;
    staticDurationMs = sRun.res.durationMs || 0;
  }

  const { runRedProof, runMicroMutation, writeOracleProof, isTestExecutionCommand } = await import('./lib/oracle-check.mjs');
  const noRedProof = Boolean(parsedArgs.options['no-red-proof']) || process.env.PIPELINE_RED_PROOF === 'off';
  const wantRedProof = !noRedProof && isTestExecutionCommand(task.verify) && (Boolean(parsedArgs.options['red-proof']) || strictOracle || changedFiles.some(isTestPath));
  const highRisk = (task.riskSurface || []).some((r) => /^(?:auth|money|concurrency|persistence)$/i.test(r));
  const wantMutate = Boolean(parsedArgs.options.mutate) || (!noRedProof && highRisk && process.env.PIPELINE_AUTO_MUTATE !== 'off' && changedFiles.some((f) => !isTestPath(f)));
  if (wantRedProof || wantMutate || scenHits.length) {
    const [redProof, mutation] = await Promise.all([
      wantRedProof ? runRedProof({ cwd, base, head: tip, verifyCommands: [task.verify], timeout }) : null,
      wantMutate ? runMicroMutation({ cwd, base, head: tip, verifyCommands: [task.verify], maxMutants: parsedArgs.options.mutate ? 6 : 4, timeout }) : null,
    ]);
    if (redProof?.tautological) {
      if (strictOracle) return fail(`[worker-check] TAUTOLOGICAL_ORACLE: new/modified tests pass against base without prod changes (${(redProof.testedFiles || []).join(', ')})`, 39, 'tautological_oracle');
      log(`[worker-check] ADVISE TAUTOLOGICAL_ORACLE: tests pass on base (${(redProof.testedFiles || []).join(', ')})`);
    }
    if (redProof || mutation || scenHits.length) writeOracleProof(cwd, { tip, base, taskId, redProof, mutation, ...(scenHits.length ? { scenHits } : {}) });
    if (scenHits.length) log(`[worker-check] SCEN_TRACE: ${scenHits.map((h) => `${h.scen}->${h.testName}`).join('; ')}`);
  }

  const durationMs = (verifyRun.durationMs || 0) + staticDurationMs;
  recordEvent('worker_check', { ok: true, exit: 0, durationMs, count: changedFiles.length, repo: repoOrigin }, { cwd: repoOrigin });
  log(`[worker-check] PASS ${taskId} tip=${tip.slice(0, 7)} files=${changedFiles.length} durationMs=${durationMs}`);
  return { status: 0, stdout: out.join('\n'), stderr: err.join('\n') };
}

if (isMain(import.meta.url)) runWorkerCheck().then((r) => process.exit(r.status));
