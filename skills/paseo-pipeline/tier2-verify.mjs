#!/usr/bin/env node
// Unified Tier 2 micro-slice delivery gate.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOptions, isMain, emitOut } from './lib/cli.mjs';
import { runGit, repoContext, gitDirOf, resolveCommit, detectWorktreeOverlaps } from './lib/git.mjs';
import { filterDirtyPorcelain, walkFiles } from './lib/paths.mjs';
import { proveVerifyCommand, isBroadVerifyCommand, runVerifyCommand, discoverPackageVerifyCommands, discoverIncrementalVerifyCommands, extractFailureDigest } from './lib/verify-runner.mjs';
import { loadHarnessConfig } from './lib/harness-config.mjs';
import { scanRepo } from './lib/risk-scan.mjs';
import { findReviewSignoff, isSignoffOnlyDescendant, recordReview, countActiveBlockedReviews, releaseReviewSnapshot } from './lib/review-record.mjs';
import { emitTelemetry } from './lib/hook-core.mjs';
import { findOpenSpecChange, validateOpenSpecChange } from './lib/openspec.mjs';

const USAGE = 'Usage: tier2-verify.mjs <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--fast] [--incremental] [--working-tree] [--no-fail-fast] [--auto-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]';
const SCHEMA = {
  'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', fast: 'boolean', incremental: 'boolean',
  'working-tree': 'boolean', 'no-fail-fast': 'boolean', 'auto-review': 'boolean', cwd: 'value', timeout: 'value', 'no-cache': 'boolean', json: 'boolean',
};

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
  const startedAt = Date.now();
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
  const isolatedWorktree = !ctx.isPrimary;

  if (!isolatedWorktree || (!workingTreeMode && dirty)) {
    const failReport = {
      verdict: 'FAIL', verifyLayer, repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base, tip,
      verifyCached: false, advisories: [], autoDiscoveredVerify: [], unprovableVerify: [], verifyResults: [], reviewSignoff: null, risk: null, nextActions: [],
    };
    if (!quiet) {
      emitOut(parsed.options.json, failReport, () => {
        console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=0 riskReviewRequired=false`);
        if (!isolatedWorktree) console.error('FAIL: Tier 2 delivery is on primary checkout instead of a linked worktree');
        if (dirty) console.error(`FAIL: worktree has uncommitted changes (${dirty.split(/\r?\n/).filter(Boolean).length}); commit or clean before tier2-verify`);
        console.log('RESULT tier2-verify: FAIL');
      });
    }
    return { status: 1, data: failReport, stderr: '' };
  }

  const verifyCommands = [...(parsed.options.verify ?? [])];
  const [autoDiscoveredVerify, advisories] = [[], dirtyState.scratchUntracked.length ? [`ADVISORY_EPHEMERAL_SCRATCH: ignoring untracked scratch file(s): ${dirtyState.scratchUntracked.join(', ')}`] : []];
  let changeDir = parsed.options['change-dir'] ? path.resolve(cwd, parsed.options['change-dir']) : null;
  let openSpecChangeSource = changeDir ? 'explicit' : null;
  if (!changeDir) {
    const found = findOpenSpecChange({ cwd, root: ctx.root, base });
    if (found?.error) return failUsage(`[tier2-verify] ${found.error}`);
    if (found) { changeDir = found.dir; openSpecChangeSource = found.source; }
  }
  let [currentChangeName, openSpecStrictExit, openSpecStrictError] = [null, null, null];
  if (changeDir) {
    if (!fs.existsSync(changeDir)) return failUsage(`[tier2-verify] missing change directory: ${changeDir}`);
    currentChangeName = path.basename(changeDir);
    const osCheck = validateOpenSpecChange({ cwd, name: currentChangeName });
    openSpecStrictExit = osCheck.status;
    openSpecStrictError = osCheck.error || null;
  }

  if (!verifyCommands.length && (parsed.options['auto-verify'] || incrementalMode)) {
    if (incrementalMode) {
      const inc = discoverIncrementalVerifyCommands(ctx.root, base, { workingTree: workingTreeMode });
      autoDiscoveredVerify.push(...inc.commands);
      verifyLayer = inc.fallbackToFull ? 'full' : 'incremental';
      if (inc.matchedTests.length) advisories.push(`INCREMENTAL_VERIFY: matched ${inc.matchedTests.length} narrow test file(s): ${inc.matchedTests.slice(0, 6).join(', ')}`);
    } else {
      autoDiscoveredVerify.push(...discoverPackageVerifyCommands(ctx.root, base));
      verifyLayer = 'full';
    }
    verifyCommands.push(...autoDiscoveredVerify);
  }

  const harnessCfg = loadHarnessConfig(ctx.root);
  if (harnessCfg?.verify?.invariants?.length && verifyCommands.length) {
    for (const invCmd of harnessCfg.verify.invariants) {
      if (!verifyCommands.includes(invCmd)) { verifyCommands.push(invCmd); autoDiscoveredVerify.push(invCmd); advisories.push(`HARNESS_INVARIANTS: appended repo invariant suite (${invCmd})`); }
    }
  }

  const risk = scanRepo({ cwd, base, head: workingTreeMode ? null : tip, workingTree: workingTreeMode });
  const worktreeRadar = detectWorktreeOverlaps({ cwd: ctx.root, base, targetFiles: risk.sourceFiles });
  if (worktreeRadar.overlaps.length) {
    advisories.push(`ADVISORY_WORKTREE_OVERLAP: sibling worktree(s) overlap: ${worktreeRadar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')})`).join('; ')}`);
  }
  if (verifyLayer !== 'incremental' && verifyCommands.length && !verifyCommands.some(isBroadVerifyCommand) && (risk.classes.includes('persistence') || risk.sourceFiles.length > 10)) {
    for (const cmd of discoverPackageVerifyCommands(ctx.root, base, { files: risk.sourceFiles })) {
      if (!verifyCommands.includes(cmd)) { verifyCommands.push(cmd); autoDiscoveredVerify.push(cmd); advisories.push(`AUTO_FULL_VERIFY: appended package suite (${cmd})`); }
    }
  }

  const [unprovableVerify, provable] = [[], []];
  for (const cmd of verifyCommands) {
    const p = proveVerifyCommand(cmd);
    if (!p.ok) unprovableVerify.push({ command: cmd, reason: p.reason });
    else provable.push(p.command);
  }
  const fastRank = (cmd) => (isBroadVerifyCommand(cmd) ? 2 : /(?:^|\s)(?:node\s+--check|tsc\s+--noEmit|ruff\s+check|eslint\b)/.test(cmd) ? 0 : 1);
  const ordered = provable.map((cmd, idx) => ({ cmd, idx, rank: fastRank(cmd) })).sort((a, b) => a.rank - b.rank || a.idx - b.idx).map((i) => i.cmd);

  const contractOk = !changeDir || (!openSpecStrictError && openSpecStrictExit === 0);
  const prechecksOk = isolatedWorktree && (workingTreeMode || !dirty) && contractOk && verifyCommands.length > 0 && !unprovableVerify.length;
  let [verifyResults, allVerifyPassed, verifyCached] = [[], prechecksOk, false];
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
      allVerifyPassed = verifyCached = true;
    } else {
      for (const cmd of ordered) {
        const res = await runVerifyCommand(cmd, { cwd, timeout, streamToStdout: !quiet && !parsed.options.json });
        const ts = res.testSummary;
        if (ts?.empty) advisories.push(`EMPTY_TEST_RUN: verify command ran 0 tests (${cmd})`);
        const effectiveOk = res.ok && !ts?.empty;
        const failureSummary = !effectiveOk ? extractFailureDigest(res.output) : '';
        verifyResults.push({ command: cmd, ok: effectiveOk, status: res.status, dirtyChanged: res.dirtyChanged, durationMs: res.durationMs, missingDependency: res.missingDependency, cached: false, ...(failureSummary ? { failureSummary } : {}), ...(ts ? { testSummary: ts } : {}) });
        if (!effectiveOk) { allVerifyPassed = false; if (!parsed.options['no-fail-fast']) break; }
      }
      if (allVerifyPassed && rFile && !workingTreeMode && filterDirtyPorcelain(runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).dirtyText === '') {
        try { fs.writeFileSync(rFile, JSON.stringify({ tip, ...(treeSha ? { treeSha } : {}), contractDigest, commands: ordered, allVerifyPassed: true, verifyResults, at: Date.now() })); } catch {}
      }
    }
  }

  const evalReview = () => {
    const signoff = findReviewSignoff({ cwd, changeDir, sha: tip, mode: 'tier2' });
    const blocked = signoff?.verdict === 'BLOCKED';
    const satisfied = ['PASS', 'HUMAN_ACCEPT'].includes(signoff?.verdict) || (!risk.reviewRequired && countActiveBlockedReviews({ cwd: ctx.root, branch: ctx.branch }) === 0);
    const overallOk = prechecksOk && allVerifyPassed && !blocked;
    return { reviewSignoff: signoff, reviewBlocked: blocked, reviewSatisfied: satisfied, ok: overallOk, verdict: !overallOk ? 'FAIL' : (satisfied ? 'PASS' : 'REVIEW_REQUIRED') };
  };
  let { reviewSignoff, reviewBlocked, reviewSatisfied, ok, verdict } = evalReview();
  let autoReview = null;

  if (verdict === 'REVIEW_REQUIRED' && parsed.options['auto-review'] && !workingTreeMode) {
    const priorBlocked = countActiveBlockedReviews({ cwd: ctx.root, mode: 'tier2', branch: ctx.branch || null });
    if (priorBlocked >= 2) {
      autoReview = { ok: false, reviewer: 'anchasi-auto', verdict: null, error: `TIER2 review 1+1 budget (max 2 BLOCKED rounds) exhausted (${priorBlocked} prior BLOCKED verdicts); escalate to human for HUMAN_ACCEPT or abort` };
    } else {
      const [{ ensureLocalWorkspace, dispatchPaseoAgent, waitPaseoAgent, getPaseoAgentLogs, parseAutoReviewOutput }, { runBrief }] = await Promise.all([import('./lib/paseo.mjs'), import('./brief.mjs')]);
      const briefRes = await runBrief(['tier2-review', '--snapshot', '--sha', tip, ...(currentChangeName ? ['--change', currentChangeName] : []), '--base', risk.base, '--repo', ctx.root, '--json'], { cwd: ctx.root, quiet: true });
      const { reviewWorktree, prompt: briefPrompt } = briefRes.data || {};
      let release = true;
      try {
        if (!reviewWorktree || !briefPrompt) throw new Error(briefRes.stderr || 'Missing review snapshot');
        let [rawText, reviewerId, dispatchErr] = ['', 'anchasi-auto', null];
        if (process.env.PIPELINE_AUTO_REVIEW_CMD) {
          const r = spawnSync('sh', ['-c', process.env.PIPELINE_AUTO_REVIEW_CMD], { cwd: reviewWorktree, encoding: 'utf8', input: briefPrompt, env: { ...process.env, PIPELINE_REVIEW_SHA: tip, PIPELINE_REVIEW_BASE: risk.base, PIPELINE_REVIEW_CWD: reviewWorktree } });
          if (r.status !== 0) dispatchErr = (r.stderr || `exit ${r.status}`).trim();
          rawText = (r.stdout || '').trim();
          if (process.env.PIPELINE_AUTO_REVIEW_ID) reviewerId = process.env.PIPELINE_AUTO_REVIEW_ID;
        } else {
          const ws = ensureLocalWorkspace(reviewWorktree, { title: `tier2-review ${ctx.branch || tip.slice(0, 7)}` });
          const disp = ws.ok ? dispatchPaseoAgent({ role: 'anchasi', title: `[Review] tier2 ${ctx.branch || tip.slice(0, 7)}`, prompt: briefPrompt, workspaceId: ws.workspaceId, cwd: reviewWorktree, labels: { 'pipeline.role': 'anchasi' } }) : null;
          if (!ws.ok) dispatchErr = ws.error;
          else if (!disp.ok) dispatchErr = disp.error;
          else {
            reviewerId = disp.agentId;
            release = false;
            const waited = waitPaseoAgent(disp.agentId, { timeoutSeconds: Math.min(600, Math.max(60, Math.round(timeout / 1000))) });
            release = waited.ok;
            if (!waited.ok) dispatchErr = waited.error || waited.message;
            rawText = getPaseoAgentLogs(disp.agentId, { tail: 20, filter: 'text' }).lastText || waited.message || '';
          }
        }
        const parsedRev = parseAutoReviewOutput(rawText, reviewerId);
        reviewerId = parsedRev.reviewerId;
        if (!dispatchErr && ['PASS', 'BLOCKED', 'INCOMPLETE'].includes(parsedRev.verdict)) {
          recordReview({ cwd: reviewWorktree, mode: 'tier2', verdict: parsedRev.verdict, reviewer: reviewerId, sha: tip, changeDir: changeDir || undefined, reason: parsedRev.reason || undefined, writeReviewMd: false });
          autoReview = { ok: true, reviewer: reviewerId, verdict: parsedRev.verdict, reason: parsedRev.reason || '' };
          ({ reviewSignoff, reviewBlocked, reviewSatisfied, ok, verdict } = evalReview());
        } else autoReview = { ok: false, reviewer: reviewerId, verdict: parsedRev.verdict, error: dispatchErr || `unparseable reviewer verdict: ${rawText.slice(0, 120)}` };
      } catch (error) {
        autoReview = { ok: false, verdict: null, error: error.message };
      } finally {
        if (reviewWorktree && fs.existsSync(reviewWorktree) && (!release || !releaseReviewSnapshot(reviewWorktree))) {
          advisories.push(`Review snapshot retained: ${reviewWorktree}`);
        }
      }
    }
  }

  if (!workingTreeMode && resolveCommit(cwd, 'HEAD') !== tip) {
    verdict = 'FAIL'; ok = false;
    advisories.push('Source HEAD changed during verification or review; verify the new commit.');
  }
  const exhausted = verdict === 'REVIEW_REQUIRED' && countActiveBlockedReviews({ cwd: ctx.root, branch: ctx.branch }) >= 2;
  const nextActions = exhausted ? [{ kind: 'human_decision', reason: '1+1 budget exhausted; do not dispatch another reviewer.' }] : verdict === 'REVIEW_REQUIRED' ? [{
    kind: 'independent_review',
    briefCmd: `node "$PIPELINE_HOME/pipeline-run.mjs" brief tier2-review ${currentChangeName ? `--change ${currentChangeName} ` : ''}--base ${risk.base} --repo ${JSON.stringify(ctx.root)} --snapshot --sha ${tip} --json`,
    dispatchHint: 'create_agent(provider: "anchasi", workspaceId: local workspace for reviewWorktree)',
    recordCmd: `node "$PIPELINE_HOME/pipeline-run.mjs" record-review --mode tier2 --cwd "<reviewWorktree>" --verdict <actual-verdict> --reviewer <id> --sha ${tip}`,
  }] : [];

  const report = {
    verdict, verifyLayer, mode: workingTreeMode ? 'working_tree' : 'committed', repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base: risk.base, tip,
    contractChecked: Boolean(changeDir), openSpecChange: currentChangeName, openSpecChangeSource, verifyCached, openSpecStrictExit, openSpecStrictError, advisories, autoDiscoveredVerify, unprovableVerify, verifyResults,
    autoReview, worktreeOverlaps: worktreeRadar.overlaps, reviewSignoff, risk, nextActions,
  };
  if (!quiet) {
    emitOut(parsed.options.json, report, () => {
      console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${risk.base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=${verifyResults.length} layer=${verifyLayer} riskReviewRequired=${risk.reviewRequired}`);
      if (changeDir && (openSpecStrictError || openSpecStrictExit !== 0)) console.error(`FAIL: openspec validate --strict failed (${openSpecStrictError || `exit ${openSpecStrictExit}`})`);
      for (const b of unprovableVerify) console.error(`FAIL: unprovable Verify "${b.command}": ${b.reason}`);
      if (!verifyCommands.length) console.error(`FAIL: no Verify commands supplied; pass --verify "<cmd>" or --auto-verify`);
      for (const adv of advisories) console.log(`ADVISE: ${adv}`);
      for (const r of verifyResults) {
        console.log(`${r.ok ? 'PASS' : 'FAIL'} verify (${r.durationMs}ms${r.cached ? `, cached @ ${tip.slice(0, 7)}` : ''}): ${r.command}`);
        if (!r.ok && r.failureSummary) console.log(`  digest:\n${r.failureSummary.split('\n').map((l) => `    ${l}`).join('\n')}`);
      }
      if (reviewBlocked) console.error(`FAIL: Tier 2 review BLOCKED (${reviewSignoff.reviewer}@${tip.slice(0, 7)}${reviewSignoff.reason ? `: ${reviewSignoff.reason}` : ''})`);
      if (verdict === 'REVIEW_REQUIRED') {
        const a = nextActions[0];
        if (exhausted) console.log(`REVIEW_REQUIRED: ${a.reason}`);
        else console.log(`REVIEW_REQUIRED: classes=[${risk.classes.join(', ')}] testMutations=${risk.testMutations.length}\nNEXT: 1) ${a.briefCmd}\nNEXT: 2) ${a.recordCmd}`);
      }
      console.log(`RESULT tier2-verify: ${verdict}`);
    });
  }
  emitTelemetry({ event: 'tier2_verify', verdict, tier: '2', ...(workingTreeMode ? { reasonCode: 'working_tree' } : {}), verifyLayer, durationMs: Date.now() - startedAt, ok, riskClasses: risk.classes, cwd: ctx.root });
  return { status: ok ? 0 : 1, data: report, stderr: '' };
}

if (isMain(import.meta.url)) runTier2Verify().then((r) => process.exit(r.status));
