#!/usr/bin/env node
// Unified Tier 2 delivery gate (applies identically to main-session-in-worktree and /tier2-handoff).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOptions, isMain, emitOut } from './lib/cli.mjs';
import { runGit, primaryWorktree, gitDirOf, resolveCommit, diffNamesZ, detectWorktreeOverlaps } from './lib/git.mjs';
import { filterDirtyPorcelain, walkFiles } from './lib/paths.mjs';
import { repoContext } from './lib/tier-gate.mjs';
import { loadSpecTree, scanScenVerify, analyzeSpecTree, findStaleChanges } from './lib/spec-scan.mjs';
import { parseTasks, isFileWithinScopes, verifyLegs } from './lib/tasks.mjs';
import { runVerifyCommand, discoverPackageVerifyCommands, discoverIncrementalVerifyCommands, extractFailureDigest, isBroadVerifyLeg } from './lib/verify-runner.mjs';
import { loadHarnessConfig } from './lib/harness-config.mjs';
import { proveVerifyCommand } from './lib/verify-policy.mjs';
import { scanRepo } from './lib/risk-scan.mjs';
import { findReviewSignoff, isSignoffOnlyDescendant, recordReview } from './lib/review-record.mjs';
import { recordEvent } from './lib/telemetry.mjs';

const USAGE = 'Usage: tier2-verify.mjs <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--fast] [--incremental] [--working-tree] [--strict-scope] [--no-fail-fast] [--red-proof] [--no-red-proof] [--strict-oracle] [--mutate] [--no-mutate] [--auto-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]';
const SCHEMA = {
  'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', fast: 'boolean', incremental: 'boolean', 'working-tree': 'boolean',
  'strict-scope': 'boolean', 'no-fail-fast': 'boolean', 'red-proof': 'boolean', 'no-red-proof': 'boolean', 'strict-oracle': 'boolean',
  mutate: 'boolean', 'no-mutate': 'boolean', 'auto-review': 'boolean', cwd: 'value', timeout: 'value', 'no-cache': 'boolean', json: 'boolean',
};
const pushUnique = (arr, val) => { if (!arr.includes(val)) arr.push(val); };

function computeContractDigest(dir) {
  if (!dir) return '';
  const files = ['.openspec.yaml', 'tasks.md'].map((n) => [n, path.join(dir, n)]).filter(([, f]) => fs.existsSync(f));
  const specsDir = path.join(dir, 'specs');
  if (fs.existsSync(specsDir)) for (const rel of walkFiles(specsDir, { match: (n) => n === 'spec.md', sort: false })) files.push([`specs/${rel}`, path.join(specsDir, rel)]);
  files.sort((a, b) => a[0].localeCompare(b[0]));
  const hash = crypto.createHash('sha256');
  for (const [rel, full] of files) hash.update(`${rel}\0`).update(fs.readFileSync(full)).update('\0');
  return hash.digest('hex');
}

export async function runTier2Verify(argv = process.argv.slice(2), { cwd: defaultCwd = process.cwd(), quiet = false } = {}) {
  const failUsage = (msg) => { if (!quiet) console.error(msg); return { status: 2, data: null, stderr: msg }; };
  let parsed;
  try { parsed = parseOptions(argv, SCHEMA); } catch (e) { return failUsage(`[tier2-verify] ${e.message}\n${USAGE}`); }
  const [base] = parsed.positional;
  if (!base || parsed.positional.length > 1) return failUsage(USAGE);

  const cwd = path.resolve(defaultCwd, parsed.options.cwd || '.');
  const timeout = Number(parsed.options.timeout ?? '300000');
  const ctx = repoContext(cwd);
  if (!ctx) return failUsage(`[tier2-verify] not a git repository: ${cwd}`);
  const tip = resolveCommit(cwd, 'HEAD');
  if (!tip) return failUsage('[tier2-verify] cannot resolve HEAD');

  const workingTreeMode = Boolean(parsed.options['working-tree']);
  const incrementalMode = Boolean(parsed.options.fast || parsed.options.incremental || (workingTreeMode && parsed.options['auto-verify'] && !(parsed.options.verify ?? []).length));
  let verifyLayer = (parsed.options.fast || parsed.options.incremental) ? 'incremental' : 'full';
  const dirtyState = filterDirtyPorcelain(runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout);
  const dirty = dirtyState.dirtyText;
  const startedAt = Date.now();
  const repoOrigin = primaryWorktree(ctx.root) || ctx.root;
  const isolatedWorktree = !ctx.isPrimary;

  if (!isolatedWorktree || (!workingTreeMode && dirty)) {
    recordEvent('tier2_verify', { tier: '2', verdict: 'FAIL', ok: false, durationMs: Date.now() - startedAt, riskClasses: [], unprovableCount: 0, reasonCode: !isolatedWorktree ? 'not_worktree' : 'dirty_worktree', repo: repoOrigin }, { cwd: repoOrigin });
    const failReport = {
      verdict: 'FAIL', verifyLayer, repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base, tip,
      contractChecked: false, verifyCached: false, openSpecStrictExit: null, openSpecStrictError: null,
      specProblems: [], duplicateScenarios: [], collidingScenarios: [], taskErrors: [], undeclaredClaims: [], unclaimedScenarios: [],
      uncheckedTasks: [], scopeDrift: [], staleChanges: [], advisories: [], autoDiscoveredVerify: [], missingVerify: [], unprovableVerify: [],
      verifyResults: [], reviewSignoff: null, risk: null, nextActions: [],
    };
    if (!quiet) {
      emitOut(parsed.options.json, failReport, () => {
        console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=0 riskReviewRequired=false`);
        if (!isolatedWorktree) console.error('FAIL: Tier 2 delivery is on primary checkout instead of a linked worktree');
        if (dirty) {
          const lines = dirty.split(/\r?\n/).filter(Boolean);
          console.error(`FAIL: worktree has uncommitted changes (${lines.length}: ${lines.slice(0, 5).map((l) => l.trim()).join(', ')}${lines.length > 5 ? ', ...' : ''})\nHINT: run \`git status --short\`, commit intended changes (or clean untracked scratch files), then re-run tier2-verify.`);
        }
        console.log('RESULT tier2-verify: FAIL');
      });
    }
    return { status: 1, data: failReport, stderr: '' };
  }

  const verifyCommands = [...(parsed.options.verify ?? [])];
  const [missingVerify, specProblems, duplicateScenarios, collidingScenarios, taskErrors, undeclaredClaims, unclaimedScenarios, uncheckedTasks, scopeDrift, autoDiscoveredVerify, scopeUnion] = [[], [], [], [], [], [], [], [], [], [], []];
  const advisories = dirtyState.scratchUntracked.length ? [`ADVISORY_EPHEMERAL_SCRATCH: ignoring untracked scratch file(s): ${dirtyState.scratchUntracked.join(', ')}`] : [];
  let [contractChecked, openSpecStrictExit, openSpecStrictError, currentChangeName] = [false, null, null, null];

  const changeDir = parsed.options['change-dir'] ? path.resolve(cwd, parsed.options['change-dir']) : null;
  if (changeDir) {
    if (!fs.existsSync(changeDir)) return failUsage(`[tier2-verify] missing change directory: ${changeDir}`);
    contractChecked = true;
    currentChangeName = path.basename(changeDir);
    const tasksFile = path.join(changeDir, 'tasks.md');
    const [taskVerifyByScen, claimedScens] = [new Map(), new Set()];
    let parsedTasksData = null;
    if (fs.existsSync(tasksFile)) {
      parsedTasksData = parseTasks(fs.readFileSync(tasksFile, 'utf8'));
      for (const e of parsedTasksData.errors) if (e.code !== 'MISSING_VERIFY') taskErrors.push(`${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`);
      for (const t of parsedTasksData.tasks) {
        if (!t.checked) uncheckedTasks.push(t.id);
        scopeUnion.push(...(t.scope || []));
        const cmd = String(t.verify || '').replace(/^`(.+)`$/, '$1').trim();
        for (const s of t.scenarios) {
          const k = s.toUpperCase();
          claimedScens.add(k);
          if (cmd) pushUnique(taskVerifyByScen.get(k) ?? taskVerifyByScen.set(k, []).get(k), cmd);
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
      for (const t of parsedTasksData.tasks) for (const s of t.scenarios) if (!specAnalysis.declared.has(s.toUpperCase())) undeclaredClaims.push(`${t.id}: ${s}`);
      for (const [scen, file] of specAnalysis.declared) if (!claimedScens.has(scen)) unclaimedScenarios.push(`${scen} (${file})`);
    }
    let isFanoutDir = false;
    try {
      const meta = fs.readFileSync(path.join(changeDir, '.openspec.yaml'), 'utf8');
      isFanoutDir = /^fanout:\s*true\s*$/m.test(meta);
      if (!isFanoutDir && !fs.existsSync(path.join(changeDir, 'proposal.md')) && /^schema:\s*paseo-pipeline\s*$/m.test(meta)) {
        advisories.push('ADVISORY_TIER2_SCHEMA: .openspec.yaml uses schema: paseo-pipeline without proposal.md; use schema: paseo-tier2 so openspec status stays clean');
      }
    } catch {}
    if (isFanoutDir && parsedTasksData?.tasks.length) {
      for (const t of parsedTasksData.tasks) { const cmd = String(t.verify || '').replace(/^`(.+)`$/, '$1').trim(); if (cmd) pushUnique(verifyCommands, cmd); }
      openSpecStrictExit = 0;
    } else {
      for (const { file, text } of specTree.current) {
        for (const scen of scanScenVerify(text)) {
          const fromTask = taskVerifyByScen.get(scen.id.toUpperCase()) ?? [];
          if (fromTask.length) for (const c of fromTask) pushUnique(verifyCommands, c);
          else if (scen.verify) pushUnique(verifyCommands, scen.verify.replace(/^`(.+)`$/, '$1').trim());
          else missingVerify.push(`${scen.id} (${path.relative(changeDir, file)})`);
        }
      }
      const osCheck = spawnSync('openspec', ['validate', currentChangeName, '--strict'], { cwd: ctx.root, encoding: 'utf8' });
      if (osCheck.error) openSpecStrictError = osCheck.error.message;
      else { openSpecStrictExit = osCheck.status; if (osCheck.status !== 0 && osCheck.stderr) openSpecStrictError = osCheck.stderr.trim(); }
    }
  } else if (!verifyCommands.length && parsed.options['auto-verify']) {
    if (incrementalMode) {
      const inc = discoverIncrementalVerifyCommands(ctx.root, base, { workingTree: workingTreeMode });
      autoDiscoveredVerify.push(...inc.commands);
      verifyLayer = inc.fallbackToFull ? 'full' : 'incremental';
      if (inc.matchedTests.length) advisories.push(`INCREMENTAL_VERIFY: matched ${inc.matchedTests.length} narrow test file(s): ${inc.matchedTests.slice(0, 6).join(', ')}`);
    } else { autoDiscoveredVerify.push(...discoverPackageVerifyCommands(ctx.root, base)); verifyLayer = 'full'; }
    verifyCommands.push(...autoDiscoveredVerify);
  }

  const stale = findStaleChanges(ctx.root, currentChangeName);
  if (stale.advisory) advisories.push(stale.advisory);
  if (changeDir && scopeUnion.length) {
    const relPrefix = `${path.relative(ctx.root, changeDir).split(path.sep).join('/')}/`;
    for (const f of diffNamesZ(ctx.root, [(workingTreeMode || dirty) ? base : `${base}...HEAD`])) {
      const norm = f.replace(/\\/g, '/');
      if (!norm.startsWith(relPrefix) && !isFileWithinScopes(norm, scopeUnion)) scopeDrift.push(norm);
    }
    if (scopeDrift.length) advisories.push(`ADVISORY_SCOPE_DRIFT: changed file(s) outside tasks.md Write scope: ${scopeDrift.slice(0, 8).join(', ')}`);
  }

  const harnessCfg = loadHarnessConfig(ctx.root);
  if (harnessCfg?.verify?.invariants?.length && verifyCommands.length) {
    for (const invCmd of harnessCfg.verify.invariants) {
      if (!verifyCommands.includes(invCmd)) { verifyCommands.push(invCmd); pushUnique(autoDiscoveredVerify, invCmd); advisories.push(`HARNESS_INVARIANTS: appended repo invariant suite (${invCmd})`); }
    }
  }

  const risk = scanRepo({ cwd, base, head: workingTreeMode ? null : tip, workingTree: workingTreeMode });
  const worktreeRadar = detectWorktreeOverlaps({ cwd: ctx.root, base, targetFiles: risk.sourceFiles });
  if (worktreeRadar.overlaps.length) {
    const details = worktreeRadar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')}${o.files.length > 4 ? `, +${o.files.length - 4}` : ''})`).join('; ');
    advisories.push(`ADVISORY_WORKTREE_OVERLAP: sibling worktree(s) also edit overlapping source files: ${details}`);
    recordEvent('worktree_overlap', { tier: '2', count: worktreeRadar.overlaps.length, repo: repoOrigin }, { cwd: repoOrigin });
  }
  if (verifyLayer !== 'incremental' && verifyCommands.length && !verifyCommands.some((c) => verifyLegs(c).some(isBroadVerifyLeg)) && (risk.classes.includes('persistence') || risk.sourceFiles.length > 10)) {
    const trigger = [...(risk.classes.includes('persistence') ? ['persistence'] : []), ...(risk.sourceFiles.length > 10 ? [`${risk.sourceFiles.length} source files`] : [])].join(' + ');
    for (const cmd of discoverPackageVerifyCommands(ctx.root, base, { files: risk.sourceFiles })) {
      if (!verifyCommands.includes(cmd)) { verifyCommands.push(cmd); pushUnique(autoDiscoveredVerify, cmd); advisories.push(`AUTO_FULL_VERIFY: appended package test suite (${cmd}) because change touches ${trigger}`); }
    }
  }

  const fastRank = (cmd) => (verifyLegs(cmd).some(isBroadVerifyLeg) ? 2 : /(?:^|\s)(?:node\s+--check|tsc\s+--noEmit|ruff\s+check|eslint\b)/.test(cmd) ? 0 : 1);
  const [unprovableVerify, provable] = [[], []];
  for (const cmd of verifyCommands) {
    const p = proveVerifyCommand(cmd);
    if (!p.ok) unprovableVerify.push({ command: cmd, reason: p.reason });
    else provable.push(p.command);
  }
  const ordered = provable.map((cmd, idx) => ({ cmd, idx, rank: fastRank(cmd) })).sort((a, b) => a.rank - b.rank || a.idx - b.idx).map((i) => i.cmd);

  const scopeOk = !parsed.options['strict-scope'] || scopeDrift.length === 0;
  const contractOk = !contractChecked || (!openSpecStrictError && openSpecStrictExit === 0 && !specProblems.length && !duplicateScenarios.length && !collidingScenarios.length && !taskErrors.length && !undeclaredClaims.length && !unclaimedScenarios.length && scopeOk);
  const prechecksOk = isolatedWorktree && (workingTreeMode || !dirty) && contractOk && !missingVerify.length && verifyCommands.length > 0 && !unprovableVerify.length;

  let [verifyResults, allVerifyPassed, verifyCached, emptyTestRun, skippedTestCount] = [[], prechecksOk, false, false, 0];
  const scenTrace = [];
  const contractDigest = computeContractDigest(changeDir);
  const treeRes = runGit(cwd, ['rev-parse', '--verify', 'HEAD^{tree}']);
  const treeSha = treeRes.status === 0 ? treeRes.stdout.trim() : null;
  const gDir = gitDirOf(cwd);
  const rFile = (workingTreeMode || verifyLayer === 'incremental' || !gDir) ? null : path.join(gDir, 'paseo-tier2-verify.json');
  if (prechecksOk) {
    let cachedHit = null;
    if (!workingTreeMode && !parsed.options['no-cache'] && rFile && fs.existsSync(rFile)) {
      try {
        const saved = JSON.parse(fs.readFileSync(rFile, 'utf8'));
        const tipMatches = saved && (saved.tip === tip || (Boolean(treeSha) && saved.treeSha === treeSha) || isSignoffOnlyDescendant(ctx.root, saved.tip, tip, currentChangeName));
        if (tipMatches && saved.contractDigest === contractDigest && JSON.stringify(saved.commands) === JSON.stringify(ordered) && saved.allVerifyPassed === true && saved.verifyResults?.length === ordered.length) cachedHit = saved;
      } catch {}
    }
    if (cachedHit) {
      verifyResults = cachedHit.verifyResults.map((r) => ({ ...r, cached: true }));
      if (Array.isArray(cachedHit.scenTrace)) scenTrace.push(...cachedHit.scenTrace);
      allVerifyPassed = verifyCached = true;
    } else {
      for (const cmd of ordered) {
        const res = await runVerifyCommand(cmd, { cwd, timeout, streamToStdout: !quiet && !parsed.options.json });
        const ts = res.testSummary;
        if (ts?.empty) { emptyTestRun = true; advisories.push(`EMPTY_TEST_RUN: verify command ran 0 tests (${cmd})`); }
        if ((ts?.skipped || 0) > 0) skippedTestCount += ts.skipped;
        for (const h of ts?.scenHits || []) if (!scenTrace.some((x) => x.scen === h.scen && x.testName === h.testName)) scenTrace.push(h);
        const effectiveOk = res.ok && !ts?.empty;
        const failureSummary = !effectiveOk ? extractFailureDigest(res.output) : '';
        verifyResults.push({ command: cmd, ok: effectiveOk, status: res.status, dirtyChanged: res.dirtyChanged, durationMs: res.durationMs, missingDependency: res.missingDependency, cached: false, ...(failureSummary ? { failureSummary } : {}), ...(ts ? { testSummary: ts } : {}) });
        if (!effectiveOk) { allVerifyPassed = false; if (!parsed.options['no-fail-fast']) break; }
      }
      if (allVerifyPassed && rFile && !workingTreeMode && filterDirtyPorcelain(runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).dirtyText === '') {
        try { fs.writeFileSync(rFile, JSON.stringify({ tip, ...(treeSha ? { treeSha } : {}), contractDigest, commands: ordered, allVerifyPassed: true, verifyResults, scenTrace, at: Date.now() })); } catch {}
      }
    }
  }

  const strictOracle = Boolean(parsed.options['strict-oracle']) || process.env.PIPELINE_ORACLE_MODE === 'strict';
  const noRedProof = Boolean(parsed.options['no-red-proof']) || process.env.PIPELINE_RED_PROOF === 'off';
  const noMutate = Boolean(parsed.options['no-mutate']) || process.env.PIPELINE_AUTO_MUTATE === 'off';
  const wantRedProof = !noRedProof && (!workingTreeMode || Boolean(parsed.options['red-proof']) || strictOracle || Boolean(parsed.options['auto-review']));
  const highRiskSurface = risk.classes.some((c) => ['auth', 'money', 'concurrency', 'persistence'].includes(c)) && risk.sourceFiles.length > 0;
  const wantMutate = !workingTreeMode && !noRedProof && !noMutate && (Boolean(parsed.options.mutate) || (wantRedProof && highRiskSurface));
  let [redProof, mutation, oracleOk] = [null, null, true];
  if (skippedTestCount > 0) { advisories.push(`SKIPPED_TESTS: ${skippedTestCount} test(s) skipped during verify`); if (strictOracle) oracleOk = false; }
  if (prechecksOk && allVerifyPassed && ((!workingTreeMode && !parsed.options['no-cache']) || wantRedProof || wantMutate || scenTrace.length)) {
    const { runRedProof, runMicroMutation, writeOracleProof, readOracleProof } = await import('./lib/oracle-check.mjs');
    const cached = (!workingTreeMode && !parsed.options['no-cache']) ? readOracleProof(cwd, tip) : null;
    [redProof, mutation] = await Promise.all([
      cached?.redProof ?? (wantRedProof ? runRedProof({ cwd, base, head: workingTreeMode ? 'HEAD' : tip, verifyCommands: ordered, workingTree: workingTreeMode, timeout }) : null),
      cached?.mutation ?? (wantMutate ? runMicroMutation({ cwd, base, head: tip, verifyCommands: ordered, maxMutants: parsed.options.mutate ? 6 : 4, timeout }) : null),
    ]);
    if (redProof?.tautological) { advisories.push(`TAUTOLOGICAL_ORACLE: new/modified tests pass against ${base.slice(0, 7)} without prod changes (${(redProof.testedFiles || []).join(', ')})`); if (strictOracle) oracleOk = false; }
    if (!workingTreeMode && (redProof || mutation || scenTrace.length)) writeOracleProof(cwd, { tip, base, redProof, mutation, ...(scenTrace.length ? { scenHits: scenTrace } : {}) });
  }

  const evalReview = () => {
    const signoff = findReviewSignoff({ cwd, changeDir, sha: tip, mode: 'tier2' });
    const blocked = signoff?.verdict === 'BLOCKED';
    const satisfied = !risk.reviewRequired || ['PASS', 'HUMAN_ACCEPT'].includes(signoff?.verdict);
    const overallOk = prechecksOk && allVerifyPassed && oracleOk && !blocked;
    return { reviewSignoff: signoff, reviewBlocked: blocked, reviewSatisfied: satisfied, ok: overallOk, verdict: !overallOk ? 'FAIL' : (satisfied ? 'PASS' : 'REVIEW_REQUIRED') };
  };
  let { reviewSignoff, reviewBlocked, reviewSatisfied, ok, verdict } = evalReview();
  let autoReview = null;

  if (verdict === 'REVIEW_REQUIRED' && parsed.options['auto-review'] && !workingTreeMode) {
    const [{ ensureLocalWorkspace, dispatchPaseoAgent, waitPaseoAgent, getPaseoAgentLogs, parseAutoReviewOutput }, { runBrief }] = await Promise.all([import('./lib/paseo.mjs'), import('./brief.mjs')]);
    const briefRes = await runBrief(['tier2-review', ...(currentChangeName ? ['--change', currentChangeName] : []), '--base', base, '--repo', ctx.root, '--json'], { cwd: ctx.root, quiet: true });
    const briefPrompt = briefRes.data?.prompt || `Review ${ctx.branch || tip} against ${base} at ${ctx.root} and return PASS or BLOCKED.`;
    let [rawText, reviewerId, dispatchErr] = ['', 'anchasi-auto', null];
    if (process.env.PIPELINE_AUTO_REVIEW_CMD) {
      const r = spawnSync('sh', ['-c', process.env.PIPELINE_AUTO_REVIEW_CMD], { cwd: ctx.root, encoding: 'utf8', input: briefPrompt, env: { ...process.env, PIPELINE_REVIEW_SHA: tip, PIPELINE_REVIEW_BASE: base, PIPELINE_REVIEW_CWD: ctx.root } });
      if (r.status !== 0) dispatchErr = (r.stderr || `exit ${r.status}`).trim();
      rawText = (r.stdout || '').trim();
      if (process.env.PIPELINE_AUTO_REVIEW_ID) reviewerId = process.env.PIPELINE_AUTO_REVIEW_ID;
    } else {
      const ws = ensureLocalWorkspace(ctx.root, { title: `tier2-review ${ctx.branch || tip.slice(0, 7)}` });
      const disp = ws.ok ? dispatchPaseoAgent({ role: 'anchasi', title: `[Review] tier2 ${ctx.branch || tip.slice(0, 7)}`, prompt: briefPrompt, workspaceId: ws.workspaceId, cwd: ctx.root, labels: { 'pipeline.role': 'anchasi', ...(currentChangeName ? { 'pipeline.change': currentChangeName } : {}) } }) : null;
      if (!ws.ok) dispatchErr = ws.error;
      else if (!disp.ok) dispatchErr = disp.error;
      else {
        reviewerId = disp.agentId;
        const waited = waitPaseoAgent(disp.agentId, { timeoutSeconds: Math.min(600, Math.max(60, Math.round(timeout / 1000))) });
        if (!waited.ok) dispatchErr = waited.error || waited.message;
        rawText = getPaseoAgentLogs(disp.agentId, { tail: 20, filter: 'text' }).lastText || waited.message || '';
      }
    }
    const parsedRev = parseAutoReviewOutput(rawText, reviewerId);
    reviewerId = parsedRev.reviewerId;
    if (!dispatchErr && ['PASS', 'BLOCKED', 'INCOMPLETE'].includes(parsedRev.verdict)) {
      recordReview({ cwd: ctx.root, mode: 'tier2', verdict: parsedRev.verdict, reviewer: reviewerId, sha: tip, changeDir: changeDir || undefined, reason: parsedRev.reason || undefined, writeReviewMd: Boolean(changeDir) });
      autoReview = { ok: true, reviewer: reviewerId, verdict: parsedRev.verdict, reason: parsedRev.reason || '' };
      ({ reviewSignoff, reviewBlocked, reviewSatisfied, ok, verdict } = evalReview());
    } else autoReview = { ok: false, reviewer: reviewerId, verdict: parsedRev.verdict, error: dispatchErr || `unparseable reviewer verdict: ${rawText.slice(0, 120)}` };
  }

  const nextActions = verdict === 'REVIEW_REQUIRED' ? [{
    kind: 'independent_review',
    briefCmd: `node "$PIPELINE_HOME/pipeline-run.mjs" brief tier2-review ${currentChangeName ? `--change ${currentChangeName} ` : ''}--base ${base} --repo ${ctx.root}`,
    dispatchHint: 'create_agent(provider: "anchasi") (async by default, omit run_in_background; reuse existing reviewer via list_agents + send_agent_prompt for delta/follow-up)',
    recordCmd: `node "$PIPELINE_HOME/pipeline-run.mjs" record-review --mode tier2 --verdict PASS --reviewer <id> --sha ${tip.slice(0, 7)}`,
  }] : (verdict === 'PASS' && (risk.advisoryHits || []).length > 0 ? [{
    kind: 'light_self_check', classes: risk.advisoryClasses || [], files: [...new Set(risk.advisoryHits.map((h) => h.file))],
    note: 'Light domain touch (no hard risk hunk): complete self-check and report changed invariants cleanly.',
  }] : []);

  const reasonCode = !isolatedWorktree ? 'not_worktree' : (!workingTreeMode && dirty) ? 'dirty_worktree'
    : unprovableVerify.length ? 'unprovable_verify' : !scopeOk ? 'scope_drift'
    : !contractOk ? (collidingScenarios.length ? 'colliding_scen' : (taskErrors.length ? 'tasks_invalid' : 'openspec_invalid'))
    : !allVerifyPassed ? (emptyTestRun ? 'verify_empty_tests' : 'verify_failed')
    : !oracleOk ? (skippedTestCount > 0 ? 'skipped_tests' : 'tautological_oracle') : (reviewBlocked ? 'review_blocked' : undefined);

  recordEvent('tier2_verify', { tier: '2', verdict, ok, durationMs: Date.now() - startedAt, riskClasses: risk.classes, unprovableCount: unprovableVerify.length, repo: repoOrigin, subCode: workingTreeMode ? 'working_tree' : undefined, reasonCode }, { cwd: repoOrigin });

  const report = {
    verdict, verifyLayer, mode: workingTreeMode ? 'working_tree' : 'committed', repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base: risk.base, tip,
    contractChecked, verifyCached, openSpecStrictExit, openSpecStrictError, specProblems, duplicateScenarios, collidingScenarios, taskErrors, undeclaredClaims, unclaimedScenarios,
    uncheckedTasks, scopeDrift, staleChanges: stale.names, advisories, autoDiscoveredVerify, missingVerify, unprovableVerify, verifyResults,
    oracle: (redProof || mutation || scenTrace.length) ? { redProof, mutation, scenTrace } : null, autoReview, worktreeOverlaps: worktreeRadar.overlaps,
    reviewSignoff, risk, nextActions,
  };
  if (!quiet) {
    emitOut(parsed.options.json, report, () => {
      console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${risk.base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=${verifyResults.length} layer=${verifyLayer} riskReviewRequired=${risk.reviewRequired}`);
      const failChecks = [
        [!isolatedWorktree, 'Tier 2 delivery is on primary checkout instead of a linked worktree'],
        [contractChecked && (openSpecStrictError || openSpecStrictExit !== 0), `openspec validate --strict failed (exit=${openSpecStrictExit ?? 'unavailable'}${openSpecStrictError ? `: ${openSpecStrictError}` : ''})`],
        ...[...specProblems, ...duplicateScenarios, ...collidingScenarios, ...taskErrors].map((i) => [true, i]),
        [!scopeOk, `--strict-scope rejected files outside Write scope: ${scopeDrift.join(', ')}`],
        [undeclaredClaims.length > 0, `tasks.md claims undeclared scenarios: ${undeclaredClaims.join(', ')}`],
        [unclaimedScenarios.length > 0, `specs declare unclaimed scenarios: ${unclaimedScenarios.join(', ')}`],
        [missingVerify.length > 0, `scenarios missing **Verify:**: ${missingVerify.join(', ')}`],
        ...unprovableVerify.map((b) => [true, `unprovable Verify command "${b.command}": ${b.reason}`]),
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
      if (!risk.reviewRequired && (risk.advisoryHits || []).length) for (const a of risk.advisoryHits) console.log(`ADVISE [risk-light] [${a.class}] ${a.file}: ${a.reason}`);
      if (risk.reviewRequired) {
        if (reviewSignoff) console.log(`REVIEW_RECORDED: ${reviewSignoff.verdict} (${reviewSignoff.reviewer}@${tip.slice(0, 7)})`);
        if (!reviewSatisfied) {
          const action = nextActions.find((a) => a.kind === 'independent_review');
          console.log(`REVIEW_REQUIRED: classes=[${risk.classes.join(', ')}] testMutations=${risk.testMutations.length}`);
          if (action) console.log(`NEXT: 1) ${action.briefCmd} -> dispatch ${action.dispatchHint}\nNEXT: 2) ${action.recordCmd}`);
        }
      }
      console.log(`RESULT tier2-verify: ${verdict}`);
    });
  }
  return { status: ok ? 0 : 1, data: report, stderr: '' };
}

if (isMain(import.meta.url)) runTier2Verify().then((r) => process.exit(r.status));
