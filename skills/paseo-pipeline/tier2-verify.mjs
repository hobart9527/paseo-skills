#!/usr/bin/env node
// Unified Tier 2 delivery gate (applies identically to main-session-in-worktree and /tier2-handoff).
// Verifies isolation, OpenSpec contract & scenario Verify commands (plus F-1..F-7 provability),
// executes every Verify command at the current tip SHA, and runs risk-scan to decide if review is mandatory.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseOptions } from './lib/cli.mjs';
import { runGit, primaryWorktree, gitDirOf, resolveCommit, diffNamesZ, detectWorktreeOverlaps } from './lib/git.mjs';
import { filterDirtyPorcelain, walkFiles } from './lib/paths.mjs';
import { repoContext } from './lib/tier-gate.mjs';
import { loadSpecTree, scanScenVerify, analyzeSpecTree, findStaleChanges } from './lib/spec-scan.mjs';
import { parseTasks, isFileWithinScopes, verifyLegs } from './lib/tasks.mjs';
import { runVerifyCommand, discoverPackageVerifyCommands, discoverIncrementalVerifyCommands, extractFailureDigest } from './lib/verify-runner.mjs';
import { proveVerifyCommand } from './lib/verify-policy.mjs';
import { scanRepo } from './lib/risk-scan.mjs';
import { findReviewSignoff, isSignoffOnlyDescendant, recordReview } from './lib/review-record.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const usage = 'Usage: tier2-verify.mjs <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--fast] [--incremental] [--working-tree] [--strict-scope] [--no-fail-fast] [--red-proof] [--no-red-proof] [--strict-oracle] [--mutate] [--no-mutate] [--auto-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]';

let parsed;
try {
  parsed = parseOptions(process.argv.slice(2), {
    'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', fast: 'boolean', incremental: 'boolean', 'working-tree': 'boolean',
    'strict-scope': 'boolean', 'no-fail-fast': 'boolean', 'red-proof': 'boolean', 'no-red-proof': 'boolean', 'strict-oracle': 'boolean',
    mutate: 'boolean', 'no-mutate': 'boolean', 'auto-review': 'boolean', cwd: 'value', timeout: 'value', 'no-cache': 'boolean', json: 'boolean',
  });
} catch (error) {
  console.error(`[tier2-verify] ${error.message}\n${usage}`);
  process.exit(2);
}

const [base] = parsed.positional;
if (!base || parsed.positional.length > 1) {
  console.error(usage);
  process.exit(2);
}

const cwd = path.resolve(parsed.options.cwd || process.cwd());
const timeout = Number(parsed.options.timeout ?? '300000');
const ctx = repoContext(cwd);
if (!ctx) {
  console.error(`[tier2-verify] not a git repository: ${cwd}`);
  process.exit(2);
}

const tip = resolveCommit(cwd, 'HEAD');
if (!tip) {
  console.error('[tier2-verify] cannot resolve HEAD');
  process.exit(2);
}
const workingTreeMode = Boolean(parsed.options['working-tree']);
const incrementalMode = Boolean(parsed.options.fast || parsed.options.incremental || (workingTreeMode && parsed.options['auto-verify'] && !(parsed.options.verify ?? []).length));
let verifyLayer = (parsed.options.fast || parsed.options.incremental) ? 'incremental' : 'full';
const rawPorcelain = runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout;
const dirtyState = filterDirtyPorcelain(rawPorcelain);
const dirty = dirtyState.dirtyText;
const logDirtyFail = () => {
  const dirtyLines = dirty.split(/\r?\n/).filter(Boolean);
  const sample = dirtyLines.slice(0, 5).map((l) => l.trim()).join(', ');
  console.error(`FAIL: worktree has uncommitted changes (${dirtyLines.length}: ${sample}${dirtyLines.length > 5 ? ', ...' : ''})\nHINT: run \`git status --short\`, commit intended changes (or clean untracked scratch files), then re-run tier2-verify.`);
};

const verifyCommands = [...(parsed.options.verify ?? [])];
const missingVerify = [];
const specProblems = [];
const duplicateScenarios = [];
const collidingScenarios = [];
const taskErrors = [];
const undeclaredClaims = [];
const unclaimedScenarios = [];
const uncheckedTasks = [];
const scopeDrift = [];
const advisories = dirtyState.scratchUntracked.length
  ? [`ADVISORY_EPHEMERAL_SCRATCH: ignoring untracked scratch file(s): ${dirtyState.scratchUntracked.join(', ')}`] : [];
let contractChecked = false;
let openSpecStrictExit = null;
let openSpecStrictError = null;
let autoDiscoveredVerify = [];
let scopeUnion = [];
let currentChangeName = null;

const startedAt = Date.now();
const repoOrigin = primaryWorktree(ctx.root) || ctx.root;
const isolatedWorktree = !ctx.isPrimary;
const buildReport = ({ verdict, baseRef, staleNames = [], signoff = null, riskReport = null, actions = [], extra = null, empty = false }) => ({
  verdict, verifyLayer, ...(extra ? { mode: extra.mode } : {}), repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base: baseRef, tip,
  contractChecked: empty ? false : contractChecked, verifyCached: empty ? false : verifyCached,
  openSpecStrictExit: empty ? null : openSpecStrictExit, openSpecStrictError: empty ? null : openSpecStrictError,
  specProblems: empty ? [] : specProblems, duplicateScenarios: empty ? [] : duplicateScenarios,
  collidingScenarios: empty ? [] : collidingScenarios, taskErrors: empty ? [] : taskErrors,
  undeclaredClaims: empty ? [] : undeclaredClaims, unclaimedScenarios: empty ? [] : unclaimedScenarios,
  uncheckedTasks: empty ? [] : uncheckedTasks, scopeDrift: empty ? [] : scopeDrift, staleChanges: staleNames,
  advisories: empty ? [] : advisories, autoDiscoveredVerify: empty ? [] : autoDiscoveredVerify,
  missingVerify: empty ? [] : missingVerify, unprovableVerify: empty ? [] : unprovableVerify,
  verifyResults: empty ? [] : verifyResults, ...(extra ? { oracle: extra.oracle, autoReview: extra.autoReview, worktreeOverlaps: extra.worktreeOverlaps || [] } : {}),
  reviewSignoff: signoff, risk: riskReport, nextActions: actions,
});
const pushUnique = (arr, val) => { if (!arr.includes(val)) arr.push(val); };

if (!isolatedWorktree || (!workingTreeMode && dirty)) {
  recordEvent('tier2_verify', {
    tier: '2', verdict: 'FAIL', ok: false, durationMs: Date.now() - startedAt,
    riskClasses: [], unprovableCount: 0, reasonCode: !isolatedWorktree ? 'not_worktree' : 'dirty_worktree', repo: repoOrigin,
  }, { cwd: repoOrigin });
  const failReport = buildReport({ verdict: 'FAIL', baseRef: base, empty: true });
  if (parsed.options.json) console.log(JSON.stringify(failReport, null, 2));
  else {
    console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=0 riskReviewRequired=false`);
    if (!isolatedWorktree) console.error('FAIL: Tier 2 delivery is on primary checkout instead of a linked worktree');
    if (dirty) logDirtyFail();
    console.log('RESULT tier2-verify: FAIL');
  }
  process.exit(1);
}

function receiptFile(cwdDir) {
  const gitDir = gitDirOf(cwdDir);
  return gitDir ? path.join(gitDir, 'paseo-tier2-verify.json') : null;
}

function computeContractDigest(dir) {
  if (!dir) return '';
  const files = ['.openspec.yaml', 'tasks.md'].map((n) => [n, path.join(dir, n)]).filter(([, full]) => fs.existsSync(full));
  const specsDir = path.join(dir, 'specs');
  if (fs.existsSync(specsDir)) {
    for (const rel of walkFiles(specsDir, { match: (name) => name === 'spec.md', sort: false })) files.push([`specs/${rel}`, path.join(specsDir, rel)]);
  }
  files.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = crypto.createHash('sha256');
  for (const [rel, full] of files) hash.update(`${rel}\0`).update(fs.readFileSync(full)).update('\0');
  return hash.digest('hex');
}

const changeDir = parsed.options['change-dir'] ? path.resolve(cwd, parsed.options['change-dir']) : null;
if (changeDir) {
  if (!fs.existsSync(changeDir)) {
    console.error(`[tier2-verify] missing change directory: ${changeDir}`);
    process.exit(2);
  }
  contractChecked = true;
  currentChangeName = path.basename(changeDir);
  const tasksFile = path.join(changeDir, 'tasks.md');
  const taskVerifyByScen = new Map();
  const claimedScens = new Set();
  let parsedTasksData = null;
  if (fs.existsSync(tasksFile)) {
    parsedTasksData = parseTasks(fs.readFileSync(tasksFile, 'utf8'));
    for (const err of parsedTasksData.errors) if (err.code !== 'MISSING_VERIFY') taskErrors.push(`${err.code}${err.task ? ` ${err.task}` : ''}: ${err.message}`);
    for (const task of parsedTasksData.tasks) {
      if (!task.checked) uncheckedTasks.push(task.id);
      scopeUnion.push(...(task.scope || []));
      const cmd = String(task.verify || '').replace(/^`(.+)`$/, '$1').trim();
      for (const scen of task.scenarios) {
        const key = scen.toUpperCase();
        claimedScens.add(key);
        if (cmd) pushUnique(taskVerifyByScen.get(key) ?? taskVerifyByScen.set(key, []).get(key), cmd);
      }
    }
  }
  const specTree = loadSpecTree({ repoRoot: ctx.root, changeDir });
  const specAnalysis = analyzeSpecTree({ specTree, changeDir, repoRoot: ctx.root });
  specProblems.push(...specAnalysis.problems.map((p) => p.blocking));
  duplicateScenarios.push(...specAnalysis.duplicates);
  collidingScenarios.push(...specAnalysis.collisions);
  advisories.push(...specAnalysis.advisories);

  if (parsedTasksData?.tasks.length && specAnalysis.declared.size > 0) {
    for (const task of parsedTasksData.tasks) for (const s of task.scenarios) if (!specAnalysis.declared.has(s.toUpperCase())) undeclaredClaims.push(`${task.id}: ${s}`);
    for (const [scen, file] of specAnalysis.declared) if (!claimedScens.has(scen)) unclaimedScenarios.push(`${scen} (${file})`);
  }
  let isFanoutDir = false;
  try {
    const metaPath = path.join(changeDir, '.openspec.yaml');
    if (fs.existsSync(metaPath)) {
      const metaText = fs.readFileSync(metaPath, 'utf8');
      isFanoutDir = /^fanout:\s*true\s*$/m.test(metaText);
      if (!isFanoutDir && !fs.existsSync(path.join(changeDir, 'proposal.md')) && /^schema:\s*paseo-pipeline\s*$/m.test(metaText)) {
        advisories.push('ADVISORY_TIER2_SCHEMA: .openspec.yaml uses schema: paseo-pipeline without proposal.md; use schema: paseo-tier2 so openspec status stays clean');
      }
    }
  } catch {}

  if (isFanoutDir && parsedTasksData?.tasks.length) {
    for (const task of parsedTasksData.tasks) {
      const cmd = String(task.verify || '').replace(/^`(.+)`$/, '$1').trim();
      if (cmd) pushUnique(verifyCommands, cmd);
    }
    openSpecStrictExit = 0;
  } else {
    for (const { file, text } of specTree.current) {
      for (const scen of scanScenVerify(text)) {
        const fromTask = taskVerifyByScen.get(scen.id.toUpperCase()) ?? [];
        if (fromTask.length > 0) for (const cmd of fromTask) pushUnique(verifyCommands, cmd);
        else if (scen.verify) pushUnique(verifyCommands, scen.verify.replace(/^`(.+)`$/, '$1').trim());
        else missingVerify.push(`${scen.id} (${path.relative(changeDir, file)})`);
      }
    }
    const osCheck = spawnSync('openspec', ['validate', currentChangeName, '--strict'], { cwd: ctx.root, encoding: 'utf8' });
    if (osCheck.error) openSpecStrictError = osCheck.error.message;
    else {
      openSpecStrictExit = osCheck.status;
      if (osCheck.status !== 0 && osCheck.stderr) openSpecStrictError = osCheck.stderr.trim();
    }
  }
} else if (!verifyCommands.length && parsed.options['auto-verify']) {
  if (incrementalMode) {
    const inc = discoverIncrementalVerifyCommands(ctx.root, base, { workingTree: workingTreeMode });
    autoDiscoveredVerify = inc.commands;
    verifyLayer = inc.fallbackToFull ? 'full' : 'incremental';
    if (inc.matchedTests.length) advisories.push(`INCREMENTAL_VERIFY: matched ${inc.matchedTests.length} narrow test file(s): ${inc.matchedTests.slice(0, 6).join(', ')}`);
  } else {
    autoDiscoveredVerify = discoverPackageVerifyCommands(ctx.root, base);
    verifyLayer = 'full';
  }
  verifyCommands.push(...autoDiscoveredVerify);
}

const stale = findStaleChanges(ctx.root, currentChangeName);
if (stale.advisory) advisories.push(stale.advisory);

if (changeDir && scopeUnion.length > 0) {
  const relChangePrefix = `${path.relative(ctx.root, changeDir).split(path.sep).join('/')}/`;
  for (const file of diffNamesZ(ctx.root, [(workingTreeMode || dirty) ? base : `${base}...HEAD`])) {
    const normalized = file.replace(/\\/g, '/');
    if (!normalized.startsWith(relChangePrefix) && !isFileWithinScopes(normalized, scopeUnion)) scopeDrift.push(normalized);
  }
  if (scopeDrift.length > 0) {
    advisories.push(`ADVISORY_SCOPE_DRIFT: changed file(s) outside tasks.md Write scope: ${scopeDrift.slice(0, 8).join(', ')}`);
  }
}

const VAL_TOK = `(?:"[^"]+"|'[^']+'|\\S+)`;
const CWD_OPT_RE = new RegExp(`(?:^|\\s)(?:--prefix|-C|--dir|--cwd)(?:=${VAL_TOK}|\\s+${VAL_TOK})(?=\\s|$)`, 'g');
const NAMESPACED_TEST_LEG = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:npm|pnpm|yarn|bun)\s+(?:--\S+(?:=\S+)?\s+)*(?:run(?:-script)?\s+)?(?:--\S+(?:=\S+)?\s+)*[A-Za-z0-9._-]+:test(?=\s|$)/i;
const NARROW_TEST_FILTER = /(?:^|\s)(?:-t|-g|-k|--grep|--test-name-pattern|--testNamePattern)(?:=|\s|$)|(?:^|\s)--\s+(?!-)\S/i;
const RUN_ALL_LEG = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:bash|sh)\s+)?(?:\.\/)?(?:[\w.-]+\/)*run-all\.sh(?:\s|$)/i;

function isBroadLeg(leg) {
  if (leg.broad) return !NARROW_TEST_FILTER.test(leg.command);
  if (RUN_ALL_LEG.test(leg.command)) return leg.command.replace(RUN_ALL_LEG, '').trim().length === 0;
  if (leg.paths.length > 0 || NARROW_TEST_FILTER.test(leg.command)) return false;
  const stripped = leg.command.replace(CWD_OPT_RE, ' ').trim();
  if (!NAMESPACED_TEST_LEG.test(stripped)) return false;
  const tail = stripped.replace(NAMESPACED_TEST_LEG, '').trim();
  return !tail || tail.split(/\s+/).every((tok) => tok.startsWith('-'));
}

const risk = scanRepo({ cwd, base, head: workingTreeMode ? null : tip, workingTree: workingTreeMode });
const worktreeRadar = detectWorktreeOverlaps({ cwd: ctx.root, base, targetFiles: risk.sourceFiles });
if (worktreeRadar.overlaps.length > 0) {
  const details = worktreeRadar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')}${o.files.length > 4 ? `, +${o.files.length - 4}` : ''})`).join('; ');
  advisories.push(`ADVISORY_WORKTREE_OVERLAP: sibling worktree(s) also edit overlapping source files: ${details}`);
  recordEvent('worktree_overlap', { tier: '2', count: worktreeRadar.overlaps.length, repo: repoOrigin }, { cwd: repoOrigin });
}
if (verifyLayer !== 'incremental' && verifyCommands.length > 0 && !verifyCommands.some((c) => verifyLegs(c).some(isBroadLeg)) && (risk.classes.includes('persistence') || risk.sourceFiles.length > 10)) {
  const trigger = [...(risk.classes.includes('persistence') ? ['persistence'] : []), ...(risk.sourceFiles.length > 10 ? [`${risk.sourceFiles.length} source files`] : [])].join(' + ');
  for (const cmd of discoverPackageVerifyCommands(ctx.root, base, { files: risk.sourceFiles })) {
    if (!verifyCommands.includes(cmd)) {
      verifyCommands.push(cmd);
      pushUnique(autoDiscoveredVerify, cmd);
      advisories.push(`AUTO_FULL_VERIFY: appended package test suite (${cmd}) because change touches ${trigger}`);
    }
  }
}

const verifyFastRank = (cmd) => (verifyLegs(cmd).some(isBroadLeg) ? 2 : /(?:^|\s)(?:node\s+--check|tsc\s+--noEmit|ruff\s+check|eslint\b)/.test(cmd) ? 0 : 1);
const [unprovableVerify, provableCommands] = [[], []];
for (const cmd of verifyCommands) {
  const proved = proveVerifyCommand(cmd);
  if (!proved.ok) unprovableVerify.push({ command: cmd, reason: proved.reason });
  else provableCommands.push(proved.command);
}
const orderedProvableCommands = provableCommands.map((cmd, idx) => ({ cmd, idx, rank: verifyFastRank(cmd) })).sort((a, b) => a.rank - b.rank || a.idx - b.idx).map((i) => i.cmd);

const scopeOk = !parsed.options['strict-scope'] || scopeDrift.length === 0;
const contractSemanticOk = !specProblems.length && !duplicateScenarios.length && !collidingScenarios.length && !taskErrors.length && !undeclaredClaims.length && !unclaimedScenarios.length && scopeOk;
const contractOk = !contractChecked || (!openSpecStrictError && openSpecStrictExit === 0 && contractSemanticOk);
const prechecksOk = isolatedWorktree && (workingTreeMode || !dirty) && contractOk && missingVerify.length === 0 && verifyCommands.length > 0 && unprovableVerify.length === 0;

let verifyResults = [];
let allVerifyPassed = prechecksOk;
let verifyCached = false;
let emptyTestRun = false;
let skippedTestCount = 0;
const scenTrace = [];
const contractDigest = computeContractDigest(changeDir);
const rFile = (workingTreeMode || verifyLayer === 'incremental') ? null : receiptFile(cwd);
if (prechecksOk) {
  let cachedHit = null;
  if (!workingTreeMode && !parsed.options['no-cache'] && rFile && fs.existsSync(rFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(rFile, 'utf8'));
      const tipMatches = saved && (saved.tip === tip || isSignoffOnlyDescendant(ctx.root, saved.tip, tip, currentChangeName));
      if (saved && tipMatches && saved.contractDigest === contractDigest && JSON.stringify(saved.commands) === JSON.stringify(orderedProvableCommands)
        && saved.allVerifyPassed === true && saved.verifyResults?.length === orderedProvableCommands.length) cachedHit = saved;
    } catch {}
  }
  if (cachedHit) {
    verifyResults = cachedHit.verifyResults.map((r) => ({ ...r, cached: true }));
    if (Array.isArray(cachedHit.scenTrace)) scenTrace.push(...cachedHit.scenTrace);
    allVerifyPassed = true;
    verifyCached = true;
  } else {
    for (const cmd of orderedProvableCommands) {
      const res = await runVerifyCommand(cmd, { cwd, timeout, streamToStdout: !parsed.options.json });
      const ts = res.testSummary;
      if (ts?.empty) {
        emptyTestRun = true;
        advisories.push(`EMPTY_TEST_RUN: verify command ran 0 tests (${cmd})`);
      }
      if ((ts?.skipped || 0) > 0) skippedTestCount += ts.skipped;
      for (const hit of ts?.scenHits || []) if (!scenTrace.some((x) => x.scen === hit.scen && x.testName === hit.testName)) scenTrace.push(hit);
      const effectiveOk = res.ok && !ts?.empty;
      const failureSummary = !effectiveOk ? extractFailureDigest(res.output) : '';
      verifyResults.push({
        command: cmd, ok: effectiveOk, status: res.status, dirtyChanged: res.dirtyChanged,
        durationMs: res.durationMs, missingDependency: res.missingDependency, cached: false,
        ...(failureSummary ? { failureSummary } : {}),
        ...(ts ? { testSummary: ts } : {}),
      });
      if (!effectiveOk) {
        allVerifyPassed = false;
        if (!parsed.options['no-fail-fast']) break;
      }
    }
    if (allVerifyPassed && rFile && !workingTreeMode && filterDirtyPorcelain(runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).dirtyText === '') {
      try { fs.writeFileSync(rFile, JSON.stringify({ tip, contractDigest, commands: orderedProvableCommands, allVerifyPassed: true, verifyResults, scenTrace, at: Date.now() })); } catch {}
    }
  }
}

const strictOracle = Boolean(parsed.options['strict-oracle']) || process.env.PIPELINE_ORACLE_MODE === 'strict';
const noRedProof = Boolean(parsed.options['no-red-proof']) || process.env.PIPELINE_RED_PROOF === 'off';
const noMutate = Boolean(parsed.options['no-mutate']) || process.env.PIPELINE_AUTO_MUTATE === 'off';
// Default-on fast shadow Red-Proof on committed runs (ADR-0012); skips automatically when no test files changed.
const wantRedProof = !noRedProof && (!workingTreeMode || Boolean(parsed.options['red-proof']) || strictOracle || Boolean(parsed.options['auto-review']));
const highRiskSurface = risk.classes.some((c) => ['auth', 'money', 'concurrency', 'persistence'].includes(c)) && risk.sourceFiles.length > 0;
const wantMutate = !workingTreeMode && !noRedProof && !noMutate && (Boolean(parsed.options.mutate) || (wantRedProof && highRiskSurface));
let redProof = null;
let mutation = null;
let oracleOk = true;
if (skippedTestCount > 0) {
  advisories.push(`SKIPPED_TESTS: ${skippedTestCount} test(s) skipped during verify`);
  if (strictOracle) oracleOk = false;
}
if (prechecksOk && allVerifyPassed && ((!workingTreeMode && !parsed.options['no-cache']) || wantRedProof || wantMutate || scenTrace.length)) {
  const { runRedProof, runMicroMutation, writeOracleProof, readOracleProof } = await import('./lib/oracle-check.mjs');
  const oracleProof = (!workingTreeMode && !parsed.options['no-cache']) ? readOracleProof(cwd, tip) : null;
  redProof = oracleProof?.redProof || (wantRedProof ? await runRedProof({ cwd, base, head: workingTreeMode ? 'HEAD' : tip, verifyCommands: orderedProvableCommands, workingTree: workingTreeMode, timeout }) : null);
  if (redProof?.tautological) {
    advisories.push(`TAUTOLOGICAL_ORACLE: new/modified tests pass against ${base.slice(0, 7)} without prod changes (${(redProof.testedFiles || []).join(', ')})`);
    if (strictOracle) oracleOk = false;
  }
  mutation = oracleProof?.mutation || (wantMutate ? await runMicroMutation({ cwd, base, head: tip, verifyCommands: orderedProvableCommands, maxMutants: parsed.options.mutate ? 6 : 4, timeout }) : null);
  if (!workingTreeMode && (redProof || mutation || scenTrace.length)) writeOracleProof(cwd, { tip, base, redProof, mutation, ...(scenTrace.length ? { scenHits: scenTrace } : {}) });
}

const evalReviewState = () => {
  const signoff = findReviewSignoff({ cwd, changeDir, sha: tip, mode: 'tier2' });
  const blocked = signoff?.verdict === 'BLOCKED';
  const satisfied = !risk.reviewRequired || ['PASS', 'HUMAN_ACCEPT'].includes(signoff?.verdict);
  const overallOk = prechecksOk && allVerifyPassed && oracleOk && !blocked;
  return { reviewSignoff: signoff, reviewBlocked: blocked, reviewSatisfied: satisfied, ok: overallOk, verdict: !overallOk ? 'FAIL' : (satisfied ? 'PASS' : 'REVIEW_REQUIRED') };
};
let { reviewSignoff, reviewBlocked, reviewSatisfied, ok, verdict } = evalReviewState();
let autoReview = null;

if (verdict === 'REVIEW_REQUIRED' && parsed.options['auto-review'] && !workingTreeMode) {
  const { ensureLocalWorkspace, dispatchPaseoAgent, waitPaseoAgent, getPaseoAgentLogs, parseReviewVerdict } = await import('./lib/paseo.mjs');
  const briefArgs = [path.join(path.dirname(fileURLToPath(import.meta.url)), 'brief.mjs'), 'tier2-review', ...(currentChangeName ? ['--change', currentChangeName] : []), '--base', base, '--repo', ctx.root, '--json'];
  const briefOut = spawnSync(process.execPath, briefArgs, { cwd: ctx.root, encoding: 'utf8' });
  let briefPrompt = '';
  try { briefPrompt = JSON.parse(briefOut.stdout || '{}').prompt || ''; } catch {}
  if (!briefPrompt) briefPrompt = `Review ${ctx.branch || tip} against ${base} at ${ctx.root} and return PASS or BLOCKED.`;

  let rawText = '';
  let reviewerId = 'anchasi-auto';
  let dispatchErr = null;
  if (process.env.PIPELINE_AUTO_REVIEW_CMD) {
    const revCmdRes = spawnSync('sh', ['-c', process.env.PIPELINE_AUTO_REVIEW_CMD], {
      cwd: ctx.root, encoding: 'utf8', input: briefPrompt,
      env: { ...process.env, PIPELINE_REVIEW_SHA: tip, PIPELINE_REVIEW_BASE: base, PIPELINE_REVIEW_CWD: ctx.root },
    });
    if (revCmdRes.status !== 0) dispatchErr = (revCmdRes.stderr || `exit ${revCmdRes.status}`).trim();
    rawText = (revCmdRes.stdout || '').trim();
    if (process.env.PIPELINE_AUTO_REVIEW_ID) reviewerId = process.env.PIPELINE_AUTO_REVIEW_ID;
  } else {
    const ws = ensureLocalWorkspace(ctx.root, { title: `tier2-review ${ctx.branch || tip.slice(0, 7)}` });
    const disp = ws.ok ? dispatchPaseoAgent({
      role: 'anchasi', title: `[Review] tier2 ${ctx.branch || tip.slice(0, 7)}`, prompt: briefPrompt,
      workspaceId: ws.workspaceId, cwd: ctx.root,
      labels: { 'pipeline.role': 'anchasi', ...(currentChangeName ? { 'pipeline.change': currentChangeName } : {}) },
    }) : null;
    if (!ws.ok) dispatchErr = ws.error;
    else if (!disp.ok) dispatchErr = disp.error;
    else {
      reviewerId = disp.agentId;
      const waited = waitPaseoAgent(disp.agentId, { timeoutSeconds: Math.min(600, Math.max(60, Math.round(timeout / 1000))) });
      if (!waited.ok) dispatchErr = waited.error || waited.message;
      rawText = getPaseoAgentLogs(disp.agentId, { tail: 20, filter: 'text' }).lastText || waited.message || '';
    }
  }

  let parsedRev = parseReviewVerdict(rawText);
  try {
    const asJson = JSON.parse(rawText);
    if (asJson && typeof asJson.verdict === 'string') {
      parsedRev = { verdict: asJson.verdict.toUpperCase(), reason: String(asJson.reason || '') };
      if (asJson.reviewer) reviewerId = String(asJson.reviewer);
    }
  } catch {}

  if (!dispatchErr && ['PASS', 'BLOCKED', 'INCOMPLETE'].includes(parsedRev.verdict)) {
    recordReview({ cwd: ctx.root, mode: 'tier2', verdict: parsedRev.verdict, reviewer: reviewerId, sha: tip, changeDir: changeDir || undefined, reason: parsedRev.reason || undefined, writeReviewMd: Boolean(changeDir) });
    autoReview = { ok: true, reviewer: reviewerId, verdict: parsedRev.verdict, reason: parsedRev.reason || '' };
    ({ reviewSignoff, reviewBlocked, reviewSatisfied, ok, verdict } = evalReviewState());
  } else {
    autoReview = { ok: false, reviewer: reviewerId, verdict: parsedRev.verdict, error: dispatchErr || `unparseable reviewer verdict: ${rawText.slice(0, 120)}` };
  }
}

const nextActions = [];
if (verdict === 'REVIEW_REQUIRED') {
  const shortTip = tip.slice(0, 7);
  const briefCmd = `node "$PIPELINE_HOME"/pipeline-run.mjs brief tier2-review ${currentChangeName ? `--change ${currentChangeName} ` : ''}--base ${base} --repo ${ctx.root}`;
  const recordCmd = `node "$PIPELINE_HOME"/pipeline-run.mjs record-review --mode tier2 --verdict PASS --reviewer <id> --sha ${shortTip}`;
  nextActions.push({
    kind: 'independent_review',
    briefCmd,
    dispatchHint: 'create_agent(provider: "anchasi") (async by default, omit run_in_background; reuse existing reviewer via list_agents + send_agent_prompt for delta/follow-up)',
    recordCmd,
  });
} else if (verdict === 'PASS' && (risk.advisoryHits || []).length > 0) {
  nextActions.push({
    kind: 'light_self_check',
    classes: risk.advisoryClasses || [],
    files: [...new Set((risk.advisoryHits || []).map((h) => h.file))],
    note: 'Light domain touch (no hard risk hunk): complete self-check and report changed invariants cleanly.',
  });
}

const resolveReasonCode = () => {
  if (!isolatedWorktree) return 'not_worktree';
  if (!workingTreeMode && dirty) return 'dirty_worktree';
  if (unprovableVerify.length) return 'unprovable_verify';
  if (!scopeOk) return 'scope_drift';
  if (!contractOk) return collidingScenarios.length ? 'colliding_scen' : (taskErrors.length ? 'tasks_invalid' : 'openspec_invalid');
  if (!allVerifyPassed) return emptyTestRun ? 'verify_empty_tests' : 'verify_failed';
  if (!oracleOk) return skippedTestCount > 0 ? 'skipped_tests' : 'tautological_oracle';
  return reviewBlocked ? 'review_blocked' : undefined;
};

recordEvent('tier2_verify', {
  tier: '2',
  verdict,
  ok,
  durationMs: Date.now() - startedAt,
  riskClasses: risk.classes,
  unprovableCount: unprovableVerify.length,
  repo: repoOrigin,
  subCode: workingTreeMode ? 'working_tree' : undefined,
  reasonCode: resolveReasonCode(),
}, { cwd: repoOrigin });

const report = buildReport({
  verdict,
  baseRef: risk.base,
  staleNames: stale.names,
  signoff: reviewSignoff,
  riskReport: risk,
  actions: nextActions,
  extra: { mode: workingTreeMode ? 'working_tree' : 'committed', oracle: (redProof || mutation || scenTrace.length) ? { redProof, mutation, scenTrace } : null, autoReview, worktreeOverlaps: worktreeRadar.overlaps },
});

if (parsed.options.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${risk.base.slice(0, 7)})`);
  console.log(`isolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=${verifyResults.length} layer=${verifyLayer} riskReviewRequired=${risk.reviewRequired}`);
  const failChecks = [
    [!isolatedWorktree, 'Tier 2 delivery is on primary checkout instead of a linked worktree'],
    [contractChecked && (openSpecStrictError || openSpecStrictExit !== 0), `openspec validate --strict failed (exit=${openSpecStrictExit ?? 'unavailable'}${openSpecStrictError ? `: ${openSpecStrictError}` : ''})`],
    ...[...specProblems, ...duplicateScenarios, ...collidingScenarios, ...taskErrors].map((item) => [true, item]),
    [!scopeOk, `--strict-scope rejected files outside Write scope: ${scopeDrift.join(', ')}`],
    [undeclaredClaims.length > 0, `tasks.md claims undeclared scenarios: ${undeclaredClaims.join(', ')}`],
    [unclaimedScenarios.length > 0, `specs declare unclaimed scenarios: ${unclaimedScenarios.join(', ')}`],
    [missingVerify.length > 0, `scenarios missing **Verify:**: ${missingVerify.join(', ')}`],
    ...unprovableVerify.map((bad) => [true, `unprovable Verify command "${bad.command}": ${bad.reason}`]),
    [!verifyCommands.length, `no Verify commands supplied or extracted from specs.\nHINT: for Contract: none, pass \`--verify "<cmd>"\` or \`--auto-verify\` (e.g. pipeline-run.mjs tier2-verify ${base} --verify "<cmd>")`],
  ];
  for (const [cond, msg] of failChecks) if (cond) console.error(`FAIL: ${msg}`);
  for (const adv of advisories) console.log(`ADVISE: ${adv}`);
  if (uncheckedTasks.length) console.log(`WARN: unchecked tasks in tasks.md: ${uncheckedTasks.join(', ')} (all ${verifyResults.length} extracted Verify command(s) still executed)`);
  for (const r of verifyResults) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'} verify (${r.durationMs}ms${r.cached ? `, cached @ ${tip.slice(0, 7)}` : ''}): ${r.command}`);
    if (!r.ok && r.failureSummary) console.log(`  digest:\n${r.failureSummary.split('\n').map((l) => `    ${l}`).join('\n')}`);
  }
  if (redProof && !redProof.skipped) console.log(`ORACLE red-proof: ${redProof.verdict} (tests=${(redProof.testedFiles || []).join(', ')})`);
  if (mutation && !mutation.skipped) console.log(`ORACLE micro-mutation: killed=${mutation.killed}/${mutation.total} (${mutation.scorePct}%)`);
  if (!oracleOk) console.error('FAIL: TAUTOLOGICAL_ORACLE (--strict-oracle blocked tests that already pass on base without prod changes)');
  if (reviewBlocked) console.error(`FAIL: Tier 2 review BLOCKED (${reviewSignoff.reviewer}@${tip.slice(0, 7)}${reviewSignoff.reason ? `: ${reviewSignoff.reason}` : ''})`);
  if (!risk.reviewRequired && (risk.advisoryHits || []).length > 0) {
    for (const adv of risk.advisoryHits) console.log(`ADVISE [risk-light] [${adv.class}] ${adv.file}: ${adv.reason}`);
  }
  if (risk.reviewRequired) {
    if (reviewSignoff) console.log(`REVIEW_RECORDED: ${reviewSignoff.verdict} (${reviewSignoff.reviewer}@${tip.slice(0, 7)})`);
    if (!reviewSatisfied) {
      const action = nextActions.find((a) => a.kind === 'independent_review');
      console.log(`REVIEW_REQUIRED: classes=[${risk.classes.join(', ')}] testMutations=${risk.testMutations.length}`);
      if (action) {
        console.log(`NEXT: 1) ${action.briefCmd} -> dispatch ${action.dispatchHint}`);
        console.log(`NEXT: 2) ${action.recordCmd}`);
      }
    }
  }
  console.log(`RESULT tier2-verify: ${verdict}`);
}

process.exit(ok ? 0 : 1);
