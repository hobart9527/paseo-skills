#!/usr/bin/env node
// Unified Tier 2 micro-slice delivery gate.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseOptions, isMain, emitOut } from './lib/cli.mjs';
import { runGit, repoContext, gitDirOf, resolveCommit, detectWorktreeOverlaps, defaultBranchOf } from './lib/git.mjs';
import { filterDirtyPorcelain, isTestPath, isDocPath } from './lib/paths.mjs';
import { proveVerifyCommand, isBroadVerifyCommand, isStaticVerifyCommand, runVerifyCommand, discoverPackageVerifyCommands, discoverIncrementalVerifyCommands, extractFailureDigest, extractFailingTestNames, verifyFailuresMatchBase } from './lib/verify-runner.mjs';
import { loadHarnessConfig } from './lib/harness-config.mjs';
import { scanRepo } from './lib/risk-scan.mjs';
import { findReviewSignoff, isSignoffOnlyDescendant, findScopedMergeReviewHint, recordReview, countActiveBlockedReviews, activeBlockedStateInfo, canAllowNextReviewRound, REVIEW_BUDGET_CONVERGED_HARD_CAP, releaseReviewSnapshot, isValidHumanAcceptReason } from './lib/review-record.mjs';
import { hydrateWorktree } from './lib/worktree-ops.mjs';
import { emitTelemetry } from './lib/hook-core.mjs';
import { readChangeStateField, patchChangeState } from './lib/change-state.mjs';
import { findOpenSpecChange, validateOpenSpecChange, checkContractStructure, findStaleChanges, checkSpecClosure, readChangeBinding, checkSpecIntegrity, computeSpecHash } from './lib/openspec.mjs';

const USAGE = 'Usage: tier2-verify.mjs <base> [--change-dir <dir>] [--verify <cmd>]... [--auto-verify] [--fast] [--incremental] [--working-tree] [--no-fail-fast] [--auto-review] [--closure] [--contract-none <reason>] [--allow-preexisting-baseline-fail <reason>] [--defer-review] [--cwd <dir>] [--timeout ms] [--no-cache] [--json]';
const SCHEMA = {
  'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', fast: 'boolean', incremental: 'boolean',
  'working-tree': 'boolean', 'no-fail-fast': 'boolean', 'auto-review': 'boolean', closure: 'boolean',
  'contract-none': 'value', 'allow-preexisting-baseline-fail': 'value', 'defer-review': 'boolean', cwd: 'value', timeout: 'value', 'no-cache': 'boolean', json: 'boolean',
};

function classifyTier2Outcome({
  verdict, reviewBlocked, changeDir, openSpecStrictError, openSpecStrictExit, structure, specClosure,
  unprovableVerify, verifyCommands, verifyResults, allVerifyPassed, exhausted, postBlockedState,
  scopedReviewHint, allowBaselineFailReason, base,
}) {
  if (verdict === 'PASS') return { reasonCode: null, nextAction: null };
  if (verdict === 'REVIEW_REQUIRED') {
    const nextAction = exhausted
      ? (postBlockedState.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP
        ? 'Ask user: (A) explicit HUMAN_ACCEPT with --reason, or (B) abort/re-scope.'
        : 'Ask user: (A) explicit HUMAN_ACCEPT with --reason, (B) single +1 extraRound on a new SHA, or (C) abort.')
      : scopedReviewHint
        ? `Dispatch focused delta slice_review on overlap file(s): ${scopedReviewHint.overlapFiles.join(', ')}`
        : 'Dispatch independent slice_review (anchasi) on HEAD and record verdict.';
    return { reasonCode: 'REVIEW_REQUIRED', nextAction };
  }
  if (reviewBlocked) return { reasonCode: 'REVIEW_BLOCKED', nextAction: 'Resolve BLOCKED review findings on a new commit (or get explicit HUMAN_ACCEPT with --reason).' };
  if (changeDir && (openSpecStrictError || openSpecStrictExit !== 0 || (structure && !structure.ok))) {
    return { reasonCode: 'OPEN_SPEC_INVALID', nextAction: 'Fix OpenSpec strict/contract errors and re-run tier2-verify.' };
  }
  if (specClosure && !specClosure.ok) {
    return { reasonCode: specClosure.reasonCode || 'SPEC_CLOSURE_MISSING', nextAction: `Add missing SCEN test traceability and re-run (${specClosure.error || 'spec closure failed'}).` };
  }
  if (unprovableVerify.length > 0) return { reasonCode: 'UNPROVABLE_VERIFY', nextAction: 'Replace unprovable Verify command(s) with recognized test/typecheck/lint commands.' };
  if (!verifyCommands.length) return { reasonCode: 'NO_VERIFY_COMMANDS', nextAction: 'Pass --verify "<cmd>" or --auto-verify.' };
  const hasFailingTests = verifyResults.some((r) => !r.ok && r.failingTests?.length > 0);
  // Only a base run with a comparable result can name failures as new; an aborted or unparseable base run is inconclusive.
  if (hasFailingTests && verifyResults.some((r) => ['new-failures', 'baseline-passed'].includes(r.baselineCheck?.reason))) {
    return { reasonCode: 'NEW_FAILURES_VS_BASELINE', nextAction: 'Fix the new failure(s) not reproduced on base before retrying tier2-verify.' };
  }
  if (!allVerifyPassed) {
    // The base comparison runs on every failing run, so "all of these already fail on base" is proven here, not assumed.
    const preexistingOnly = hasFailingTests && verifyResults.filter((r) => !r.ok).every((r) => r.baselineCheck?.matched && !r.baselineWaived);
    const inconclusive = [...new Set(verifyResults.map((r) => r.baselineCheck?.reason).filter((r) => r && r !== 'all-matched'))];
    return {
      reasonCode: 'VERIFY_FAILED',
      nextAction: preexistingOnly
        ? `Every failing test already fails on ${base} (reproduced there); this branch adds no new failure. Ask the user whether to land over them; on an explicit yes re-run with --allow-preexisting-baseline-fail "<their decision>".`
        : hasFailingTests
          ? `Fix failing test(s)${inconclusive.length ? ` (base comparison inconclusive: ${inconclusive.join(', ')})` : ''}; if failures already exist on ${base}, ask user before re-running with --allow-preexisting-baseline-fail "<reason>" (verifies failures reproduce on ${base}).`
          : 'Inspect the failing verify output digest and fix before retrying.',
    };
  }
  return { reasonCode: 'VERIFICATION_FAILED', nextAction: 'Inspect the failing verify output digest and fix before retrying.' };
}
const SOURCE_EXT_RE = /\.(?:m?js|cjs|ts|tsx|jsx|py|go|rs|rb|java|kt|swift|scala|c|cc|cpp|h|hpp|cs|php|sh|bash|zsh|sql|vue|svelte|css|scss|html)$/i;
const isChangedSourceFile = (f) => SOURCE_EXT_RE.test(f) && !isTestPath(f) && !isDocPath(f) && !f.startsWith('openspec/');

function changedEntries(cwd, base, workingTreeMode) {
  const entries = new Map();
  const addDiff = (args) => {
    const res = runGit(cwd, ['diff', '--no-renames', '--name-status', '-z', ...args]);
    if (res.status !== 0) return;
    const parts = res.stdout.split('\0').filter(Boolean);
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i] || '';
      const file = parts[i + 1];
      if (file) entries.set(file, status[0] || 'M');
    }
  };
  addDiff([`${base}...HEAD`]);
  if (workingTreeMode) {
    addDiff(['HEAD']);
    const untracked = runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
    if (untracked.status === 0) for (const f of untracked.stdout.split('\0').filter(Boolean)) if (!entries.has(f)) entries.set(f, 'A');
  }
  return entries;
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
  const explicitIncrementalMode = Boolean(parsed.options.fast || parsed.options.incremental);
  const defaultBranch = defaultBranchOf(ctx.root) || 'main';
  const baseSha = /^[0-9a-f]{40}$/i.test(String(base)) ? resolveCommit(ctx.root, base) : null;
  const closureRequested = Boolean(parsed.options.closure) || (!incrementalMode && (['main', 'master'].includes(base) || base === defaultBranch
    || Boolean(baseSha && resolveCommit(ctx.root, defaultBranch) && baseSha === resolveCommit(ctx.root, defaultBranch))));
  if (closureRequested) verifyLayer = 'full';
  const dirtyState = filterDirtyPorcelain(runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout);
  const dirty = dirtyState.dirtyText;
  const isolatedWorktree = !ctx.isPrimary;

  if (!isolatedWorktree || (!workingTreeMode && dirty)) {
    const reasonCode = !isolatedWorktree ? 'PRIMARY_WORKTREE' : 'BRANCH_DIRTY';
    const nextAction = !isolatedWorktree
      ? 'Move work to a linked worktree (`pipeline-run.mjs escalate-tier2 <slug>`) and re-run tier2-verify.'
      : 'Commit or clean uncommitted changes in this worktree before re-running tier2-verify.';
    const failReport = {
      verdict: 'FAIL', reasonCode, nextAction, verifyLayer, repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base, tip,
      verifyCached: false, advisories: [], autoDiscoveredVerify: [], unprovableVerify: [], verifyResults: [], reviewSignoff: null, risk: null, nextActions: [],
    };
    if (!quiet) {
      emitOut(parsed.options.json, failReport, () => {
        console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=0 riskReviewRequired=false`);
        if (!isolatedWorktree) console.error('FAIL: Tier 2 delivery is on primary checkout instead of a linked worktree');
        if (dirty) console.error(`FAIL: worktree has uncommitted changes (${dirty.split(/\r?\n/).filter(Boolean).length}); commit or clean before tier2-verify`);
        console.error(`NEXT: ${nextAction}`);
        console.log('RESULT tier2-verify: FAIL');
      });
    }
    return { status: 1, data: failReport, stderr: '' };
  }
  const allowBaselineRaw = parsed.options['allow-preexisting-baseline-fail'];
  const allowBaselineFailReason = allowBaselineRaw !== undefined ? String(allowBaselineRaw).trim().replace(/\r?\n+/g, ' ') : '';
  if (allowBaselineRaw !== undefined && !isValidHumanAcceptReason(allowBaselineFailReason)) {
    return failUsage('[tier2-verify] --allow-preexisting-baseline-fail requires an explicit --reason (>=10 chars) quoting the user acceptance decision; bare "ok"/"继续" is forbidden.');
  }

  const verifyCommands = [...(parsed.options.verify ?? [])];
  const [autoDiscoveredVerify, advisories] = [[], dirtyState.scratchUntracked.length ? [`ADVISORY_EPHEMERAL_SCRATCH: ignoring untracked scratch file(s): ${dirtyState.scratchUntracked.join(', ')}`] : []];
  let changeDir = parsed.options['change-dir'] ? path.resolve(cwd, parsed.options['change-dir']) : null;
  let openSpecChangeSource = changeDir ? 'explicit' : null;
  let boundNone = false;
  let boundNoneReason = null;
  if (!changeDir) {
    const found = findOpenSpecChange({ cwd, root: ctx.root, base });
    if (found?.error) return failUsage(`[tier2-verify] ${found.error}`);
    if (found?.mode === 'none') {
      boundNone = true;
      boundNoneReason = found.reason || '';
      openSpecChangeSource = found.source;
    } else if (found) {
      changeDir = found.dir;
      openSpecChangeSource = found.source;
    }
  }
  const contractNoneReason = parsed.options['contract-none'] !== undefined ? String(parsed.options['contract-none']).trim() : '';
  if (!changeDir && !boundNone && !contractNoneReason) {
    const entries = changedEntries(cwd, base, workingTreeMode);
    const srcChanged = [...entries.keys()].filter(isChangedSourceFile).sort();
    const newSpecDocs = [...entries.entries()].filter(([f, st]) => st === 'A' && /^docs\/specs\/.*\.md$/i.test(f)).map(([f]) => f).sort();
    if (srcChanged.length > 5 || newSpecDocs.length > 0) {
      const reasons = [
        ...(srcChanged.length > 5 ? [`${srcChanged.length} changed source files (>5): ${srcChanged.slice(0, 8).join(', ')}`] : []),
        ...(newSpecDocs.length ? [`new docs/specs/*.md added: ${newSpecDocs.join(', ')}`] : []),
      ];
      const prepareCmd = `node "$PIPELINE_HOME/pipeline-run.mjs" prepare-author openspec/changes/<name> --repo ${JSON.stringify(ctx.root)} --schema paseo-tier2 --scaffold`;
      const adoptCmd = 'node "$PIPELINE_HOME/pipeline-run.mjs" bind-change <name> --adopt-existing --reason "<why mid-flight>"';
      const bindNoneCmd = 'node "$PIPELINE_HOME/pipeline-run.mjs" bind-change --none "<reason>"';
      const escapeFlag = '--contract-none "<reason>"';
      const error = `Tier 2-Spec contract gate: ${reasons.join('; ')} without a bound OpenSpec change or --contract-none. Recover with: 1) ${prepareCmd} && ${adoptCmd}; 2) opt out with ${bindNoneCmd} or re-run with ${escapeFlag}.`;
      const gateReport = {
        verdict: 'FAIL', code: 45, stage: 'openspec', gate: 'tier2-spec', reasons, recovery: { prepareAuthor: prepareCmd, adoptExisting: adoptCmd, bindNone: bindNoneCmd, contractNone: escapeFlag }, error,
        verifyLayer, mode: workingTreeMode ? 'working_tree' : 'committed', repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base, tip,
        contractChecked: false, openSpecChange: null, openSpecChangeSource: null, verifyCached: false, advisories, autoDiscoveredVerify: [], unprovableVerify: [], verifyResults: [],
        autoReview: null, worktreeOverlaps: [], reviewSignoff: null, risk: null, nextActions: [],
      };
      if (!quiet) emitOut(parsed.options.json, gateReport, () => {
        console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${base.slice(0, 7)})`);
        console.error(`FAIL: ${error}`);
        console.log('RESULT tier2-verify: FAIL');
      });
      emitTelemetry({ event: 'tier2_verify', verdict: 'FAIL', tier: '2', gate: 'tier2-spec', ok: false, riskClasses: [], cwd: ctx.root });
      return { status: 45, data: gateReport, stderr: '' };
    }
  }
  const gDir = gitDirOf(cwd);
  const activeBinding = gDir ? readChangeBinding(gDir) : null;
  const amendmentCount = activeBinding?.mode === 'openspec' ? (activeBinding.amendmentCount || 0) : 0;
  const adoptedMidflight = activeBinding?.mode === 'openspec' && activeBinding.adoptedMidflight === true;
  if (amendmentCount > 2) {
    advisories.push(`ADVISE_AMENDMENT_LIMIT: change ${activeBinding.change} has ${amendmentCount} amendments (>2); ship this minimal closed loop and open a new Change for further scope`);
  }
  let [currentChangeName, openSpecStrictExit, openSpecStrictError] = [null, null, null];
  let structure = null;
  if (changeDir) {
    if (!fs.existsSync(changeDir)) return failUsage(`[tier2-verify] missing change directory: ${changeDir}`);
    currentChangeName = path.basename(changeDir);
    const integrity = checkSpecIntegrity({ dir: changeDir, binding: activeBinding, changeName: currentChangeName });
    if (!integrity.ok) {
      const driftReport = {
        verdict: 'FAIL', code: 47, stage: 'openspec', reasonCode: 'SPEC_DRIFT', error: integrity.error,
        verifyLayer, mode: workingTreeMode ? 'working_tree' : 'committed', repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base, tip,
        contractChecked: true, openSpecChange: currentChangeName, openSpecChangeSource, verifyCached: false, advisories, autoDiscoveredVerify: [], unprovableVerify: [], verifyResults: [],
        autoReview: null, worktreeOverlaps: [], reviewSignoff: null, risk: null, nextActions: [],
      };
      if (!quiet) emitOut(parsed.options.json, driftReport, () => {
        console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${base.slice(0, 7)})`);
        console.error(`FAIL: ${integrity.error}`);
        console.log('RESULT tier2-verify: FAIL');
      });
      emitTelemetry({ event: 'tier2_verify', verdict: 'FAIL', tier: '2', gate: 'spec-drift', ok: false, riskClasses: [], cwd: ctx.root });
      return { status: 47, data: driftReport, stderr: '' };
    }
    const osCheck = validateOpenSpecChange({ cwd, name: currentChangeName });
    openSpecStrictExit = osCheck.status;
    openSpecStrictError = osCheck.error || null;
    structure = checkContractStructure({ dir: changeDir, repoRoot: ctx.root });
    for (const adv of structure.advisories || []) if (!advisories.includes(adv)) advisories.push(adv);
  }
  if (!structure) {
    const stale = findStaleChanges({ root: ctx.root, exclude: currentChangeName });
    if (stale.length) advisories.push(`ADVISE_ARCHIVE_STALE: ${stale.length} other unarchived OpenSpec change(s): ${stale.join(', ')}`);
  }

  if (!verifyCommands.length && (parsed.options['auto-verify'] || incrementalMode)) {
    if (incrementalMode && !closureRequested) {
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

  if (closureRequested) verifyLayer = 'full';
  const harnessCfg = loadHarnessConfig(ctx.root);
  if (harnessCfg?.verify?.invariants?.length && verifyCommands.length && !(harnessCfg?.verify?.fullIncludesInvariants === true && harnessCfg?.verify?.full?.length > 0 && harnessCfg.verify.full.every((c) => verifyCommands.includes(c)))) {
    for (const invCmd of harnessCfg.verify.invariants) {
      if (!verifyCommands.includes(invCmd)) { verifyCommands.push(invCmd); autoDiscoveredVerify.push(invCmd); advisories.push(`HARNESS_INVARIANTS: appended repo invariant suite (${invCmd})`); }
    }
  }

  const risk = scanRepo({ cwd, base, head: workingTreeMode ? null : tip, workingTree: workingTreeMode });
  const worktreeRadar = detectWorktreeOverlaps({ cwd: ctx.root, base, targetFiles: risk.sourceFiles });
  if (worktreeRadar.overlaps.length) {
    advisories.push(`ADVISORY_WORKTREE_OVERLAP: sibling worktree(s) overlap: ${worktreeRadar.overlaps.map((o) => `${o.branch} (${o.files.slice(0, 4).join(', ')})`).join('; ')}`);
  }

  const [unprovableVerify, provable] = [[], []];
  for (const cmd of verifyCommands) {
    const p = proveVerifyCommand(cmd);
    if (!p.ok) unprovableVerify.push({ command: cmd, reason: p.reason });
    else provable.push(p.command);
  }
  const fastRank = (cmd) => (isBroadVerifyCommand(cmd) ? 2 : /(?:^|\s)(?:node\s+--check|tsc\s+--noEmit|ruff\s+check|eslint\b)/.test(cmd) ? 0 : 1);
  const ordered = provable.map((cmd, idx) => ({ cmd, idx, rank: fastRank(cmd) })).sort((a, b) => a.rank - b.rank || a.idx - b.idx).map((i) => i.cmd);

  const BROAD_LANGUAGE_RUNNERS = [
    { ext: /\.rs$/i, re: /^(?:[A-Za-z_]\w*=\S*\s+)*(?:cargo\s+test(?:\s+(?:--workspace|--all-targets|--all-features|--locked|--offline|-q|--quiet|--no-fail-fast))*|make\s+test)$/ },
    { ext: /\.go$/i, re: /^(?:[A-Za-z_]\w*=\S*\s+)*go\s+test(?:\s+(?:-v|-race|-short|-count=\d+|-timeout=\S+|-shuffle=\S+))*\s+\.\/\.\.\.(?:\s+(?:-v|-race|-short|-count=\d+|-timeout=\S+|-shuffle=\S+))*$/ },
    { ext: /\.py$/i, re: /^(?:[A-Za-z_]\w*=\S*\s+)*(?:pytest|python3?\s+-m\s+pytest)(?:\s+(?:-q|-vv|-v|-x|--no-header|--tb=\S+|--maxfail=\d+))*$/ },
  ];
  const commandCoversImmutable = (cmd, rel) => {
    if (isStaticVerifyCommand(cmd)) return false;
    const trimmed = String(cmd || '').trim();
    if (BROAD_LANGUAGE_RUNNERS.some(({ ext, re }) => ext.test(rel) && re.test(trimmed))) return true;
    const esc = rel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[\\s"']|\\./)${esc}(?:$|[\\s"'])`).test(trimmed);
  };
  const boundImmutableTests = (closureRequested && changeDir && activeBinding?.mode === 'openspec' && activeBinding.change === currentChangeName && Array.isArray(activeBinding.immutableTests))
    ? activeBinding.immutableTests
    : [];
  const unverifiedImmutableTests = [];
  for (const rel of boundImmutableTests) {
    if (!fs.existsSync(path.join(cwd, rel))) continue;
    if (ordered.some((cmd) => commandCoversImmutable(cmd, rel))) continue;
    const inc = discoverIncrementalVerifyCommands(cwd, base, { files: [rel] });
    const discovered = (!inc.fallbackToFull && inc.matchedTests?.length)
      ? inc.commands.filter((cmd) => !isStaticVerifyCommand(cmd))
      : [];
    const candidates = discovered.length > 0
      ? discovered
      : (/\.(?:m?js|cjs)$/i.test(rel) ? [`node --test ${rel}`] : []);
    let appended = false;
    for (const rawCmd of candidates) {
      const p = proveVerifyCommand(rawCmd);
      if (!p.ok) continue;
      if (!ordered.includes(p.command)) {
        ordered.push(p.command);
        verifyCommands.push(p.command);
        autoDiscoveredVerify.push(p.command);
      }
      appended = true;
    }
    if (!appended) unverifiedImmutableTests.push(rel);
  }
  if (verifyCommands.length && !verifyCommands.some(isBroadVerifyCommand) && (closureRequested || (!(explicitIncrementalMode && !parsed.options.closure) && verifyLayer !== 'incremental' && (risk.classes.includes('persistence') || risk.sourceFiles.length > 10)))) {
    for (const cmd of discoverPackageVerifyCommands(ctx.root, base, { files: risk.sourceFiles })) {
      if (verifyCommands.includes(cmd)) continue;
      verifyCommands.push(cmd); autoDiscoveredVerify.push(cmd); advisories.push(`AUTO_FULL_VERIFY: appended package suite (${cmd})`);
      const p = proveVerifyCommand(cmd);
      if (p.ok) { if (!ordered.includes(p.command)) ordered.push(p.command); }
      else unprovableVerify.push({ command: cmd, reason: p.reason });
    }
  }
  let specClosure = null;
  if (closureRequested && changeDir) {
    specClosure = checkSpecClosure({ cwd, base: risk.base || base, head: tip, dir: changeDir, binding: activeBinding });
    if (unverifiedImmutableTests.length > 0) {
      const msg = `IMMUTABLE_TEST_UNVERIFIED: no provable verify command covers immutable test(s): ${unverifiedImmutableTests.join(', ')}`;
      specClosure = {
        ...specClosure,
        ok: false,
        unverifiedImmutableTests,
        reasonCode: specClosure.reasonCode || 'IMMUTABLE_TEST_UNVERIFIED',
        error: specClosure.error ? `${specClosure.error}; ${msg}` : `spec closure failed: ${msg}`,
      };
    }
    for (const adv of specClosure.advisories || []) if (!advisories.includes(adv)) advisories.push(adv);
  }
  const closureOk = !specClosure || specClosure.ok;
  const contractOk = !changeDir || (!openSpecStrictError && openSpecStrictExit === 0 && !(structure && !structure.ok));
  const prechecksOk = isolatedWorktree && (workingTreeMode || !dirty) && contractOk && verifyCommands.length > 0 && !unprovableVerify.length && unverifiedImmutableTests.length === 0;
  let [verifyResults, allVerifyPassed, verifyCached] = [[], prechecksOk, false];
  const contractDigest = computeSpecHash(changeDir, { includeTasks: activeBinding?.specHashScope === 'specs+tasks' || activeBinding?.strictTdd === true }) || '';
  const treeRes = runGit(cwd, ['rev-parse', '--verify', 'HEAD^{tree}']);
  const treeSha = treeRes.status === 0 ? treeRes.stdout.trim() : null;
  const receiptKey = (verifyLayer === 'incremental' || (explicitIncrementalMode && !closureRequested)) ? 'verifyIncremental' : 'verify';

  if (prechecksOk) {
    let cachedHit = null;
    if (!workingTreeMode && !parsed.options['no-cache'] && gDir) {
      const saved = readChangeStateField(gDir, receiptKey);
      const tipMatches = saved && (saved.tip === tip || (Boolean(treeSha) && saved.treeSha === treeSha) || isSignoffOnlyDescendant(ctx.root, saved.tip, tip, currentChangeName));
      if (tipMatches && saved.contractDigest === contractDigest && JSON.stringify(saved.commands) === JSON.stringify(ordered) && saved.allVerifyPassed === true && (!closureRequested || (saved.closureRequested === true && saved.closureOk === true)) && (!saved.baselineWaived || Boolean(allowBaselineFailReason)) && saved.verifyResults?.length === ordered.length) cachedHit = saved;
    }
    // An outer-gate full PASS receipt on the same treeSha also satisfies incremental verification without re-running.
    if (!cachedHit && verifyLayer === 'incremental' && !workingTreeMode && !parsed.options['no-cache'] && gDir) {
      const savedFull = readChangeStateField(gDir, 'verify');
      const tipMatches = savedFull && (savedFull.tip === tip || (Boolean(treeSha) && savedFull.treeSha === treeSha) || isSignoffOnlyDescendant(ctx.root, savedFull.tip, tip, currentChangeName));
      if (tipMatches && savedFull.contractDigest === contractDigest && savedFull.allVerifyPassed === true && (!savedFull.baselineWaived || Boolean(allowBaselineFailReason)) && ordered.every((c) => Array.isArray(savedFull.commands) && savedFull.commands.includes(c))) {
        cachedHit = {
          ...savedFull,
          verifyResults: ordered.map((c) => savedFull.verifyResults.find((r) => r.command === c)).filter(Boolean),
        };
      }
    }
    if (cachedHit && cachedHit.verifyResults?.length === ordered.length) {
      verifyResults = cachedHit.verifyResults.map((r) => ({ ...r, cached: true }));
      allVerifyPassed = verifyCached = true;
    } else {
      for (const cmd of ordered) {
        const res = await runVerifyCommand(cmd, { cwd, timeout, streamToStdout: !quiet && !parsed.options.json });
        const ts = res.testSummary;
        if (ts?.empty) advisories.push(`EMPTY_TEST_RUN: verify command ran 0 tests (${cmd})`);
        let effectiveOk = res.ok && !ts?.empty;
        const failureSummary = !effectiveOk ? extractFailureDigest(res.output) : '';
        const failingTests = !effectiveOk ? extractFailingTestNames(res.output) : [];
        let baselineWaived = false;
        let baselineCheck = null;
        // Compare against base every time so the stop carries its own proof; waiving stays the user's explicit decision.
        if (!effectiveOk && !res.timedOut && !res.overflow && !res.memoryExceeded && !res.dirtyChanged && !res.missingDependency && !ts?.empty && failingTests.length > 0) {
          baselineCheck = await verifyFailuresMatchBase({ root: ctx.root, baseSha: risk.base, command: cmd, timeout, currentFailing: failingTests, hydrate: (dir) => hydrateWorktree(dir, { allowSymlink: true }) });
          if (baselineCheck.matched && !allowBaselineFailReason) {
            advisories.push(`PRE_EXISTING_BASELINE_FAIL: all ${failingTests.length} failing test(s) reproduce on base ${risk.base.slice(0, 7)} (${cmd}); this branch adds no new failure — landing over them needs the user's explicit acceptance`);
          } else if (baselineCheck.matched) {
            baselineWaived = true;
            effectiveOk = true;
            advisories.push(`PRE_EXISTING_BASELINE_FAIL: waived ${failingTests.length} failing test(s) reproduced on base ${risk.base.slice(0, 7)} (${cmd}) — reason: ${allowBaselineFailReason.slice(0, 160)}`);
          } else {
            advisories.push(`BASELINE_COMPARE_REJECTED (${baselineCheck.reason}): ${cmd}${baselineCheck.newFailures?.length ? ` new failure(s): ${baselineCheck.newFailures.slice(0, 8).join(', ')}` : ''}`);
          }
        }
        verifyResults.push({
          command: cmd, ok: effectiveOk, status: res.status, dirtyChanged: res.dirtyChanged, durationMs: res.durationMs, missingDependency: res.missingDependency, cached: false,
          ...(res.memoryExceeded ? { memoryExceeded: true, maxRssMB: res.maxRssMB } : {}),
          ...(failureSummary ? { failureSummary } : {}),
          ...(failingTests.length ? { failingTests: failingTests.slice(0, 25) } : {}),
          ...(baselineWaived ? { baselineWaived: true } : {}),
          ...(baselineCheck ? { baselineCheck: { matched: baselineCheck.matched, reason: baselineCheck.reason, ...(baselineCheck.newFailures?.length ? { newFailures: baselineCheck.newFailures.slice(0, 15) } : {}) } } : {}),
          ...(ts ? { testSummary: ts } : {}),
        });
        if (!effectiveOk) { allVerifyPassed = false; if (!parsed.options['no-fail-fast']) break; }
      }
      const anyBaselineWaived = verifyResults.some((r) => r.baselineWaived);
      if (allVerifyPassed && closureOk && gDir && !workingTreeMode && filterDirtyPorcelain(runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout).dirtyText === '') {
        try { patchChangeState(gDir, { [receiptKey]: { tip, ...(treeSha ? { treeSha } : {}), contractDigest, commands: ordered, allVerifyPassed: true, closureOk, closureRequested: Boolean(closureRequested), ...(anyBaselineWaived ? { baselineWaived: true, baselineFailReason: allowBaselineFailReason.slice(0, 240) } : {}), verifyResults, at: Date.now() } }); } catch {}
      }
    }
  }

  const defaultBr = defaultBranchOf(ctx.root) || 'main';
  const canDeferReview = Boolean(parsed.options['defer-review']) && String(ctx.branch || '').startsWith('slice/') && ![defaultBr, 'main', 'master'].includes(base);
  const evalReview = () => {
    const signoff = findReviewSignoff({ cwd, changeDir, sha: tip, mode: 'tier2', baseRef: risk.base });
    const blocked = signoff?.verdict === 'BLOCKED';
    const activeBlocked = countActiveBlockedReviews({ cwd: ctx.root, branch: ctx.branch });
    const satisfied = ['PASS', 'HUMAN_ACCEPT'].includes(signoff?.verdict) || (!risk.reviewRequired && activeBlocked === 0);
    const deferred = !satisfied && canDeferReview && !blocked && activeBlocked === 0 && Boolean(risk.reviewRequired);
    if (deferred && !advisories.includes('REVIEW_DEFERRED_TO_FEATURE_CLOSE')) advisories.push('REVIEW_DEFERRED_TO_FEATURE_CLOSE');
    const overallOk = prechecksOk && allVerifyPassed && !blocked && closureOk;
    return { reviewSignoff: signoff, reviewBlocked: blocked, reviewSatisfied: satisfied || deferred, reviewDeferred: deferred, ok: overallOk, verdict: !overallOk ? 'FAIL' : ((satisfied || deferred) ? 'PASS' : 'REVIEW_REQUIRED') };
  };
  let { reviewSignoff, reviewBlocked, reviewSatisfied, reviewDeferred, ok, verdict } = evalReview();
  let autoReview = null;

  if (verdict === 'REVIEW_REQUIRED' && parsed.options['auto-review'] && !workingTreeMode) {
    const blockedState = activeBlockedStateInfo({ cwd: ctx.root, mode: 'tier2', branch: ctx.branch || null });
    const priorBlocked = blockedState.count;
    const roundCheck = canAllowNextReviewRound(blockedState, { sha: tip, extraRound: false });
    if (!roundCheck.allowed) {
      autoReview = {
        ok: false, reviewer: 'anchasi-auto', verdict: null,
        error: priorBlocked >= REVIEW_BUDGET_CONVERGED_HARD_CAP
          ? `TIER2 review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached (${priorBlocked} prior BLOCKED verdicts); ask user to choose: (A) explicit HUMAN_ACCEPT with --reason, or (B) abort/re-scope`
          : `TIER2 review budget exhausted (${priorBlocked} prior BLOCKED verdicts; not strictly converging to 0 P0 and <=1 P1); ask user to choose: (A) explicit HUMAN_ACCEPT with --reason, (B) +1 extra review round on a new repair SHA (--extra-round), or (C) abort`,
      };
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
          recordReview({ cwd: reviewWorktree, mode: 'tier2', verdict: parsedRev.verdict, reviewer: reviewerId, sha: tip, changeDir: changeDir || undefined, reason: parsedRev.reason || undefined, counts: parsedRev.counts || null, writeReviewMd: false });
          autoReview = { ok: true, reviewer: reviewerId, verdict: parsedRev.verdict, reason: parsedRev.reason || '', ...(parsedRev.counts ? { counts: parsedRev.counts } : {}) };
          ({ reviewSignoff, reviewBlocked, reviewSatisfied, reviewDeferred, ok, verdict } = evalReview());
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
  const postBlockedState = activeBlockedStateInfo({ cwd: ctx.root, branch: ctx.branch });
  const exhausted = verdict === 'REVIEW_REQUIRED' && !canAllowNextReviewRound(postBlockedState, { sha: tip }).allowed;
  const scopedReviewHint = (verdict === 'REVIEW_REQUIRED' && !workingTreeMode)
    ? findScopedMergeReviewHint({ cwd, changeDir, sha: tip, baseRef: risk.base, mode: 'tier2' })
    : null;
  if (scopedReviewHint) {
    advisories.push(`SCOPED_MERGE_REVIEW: clean auto-merge from ${scopedReviewHint.priorReviewedSha.slice(0, 7)}; prior PASS remains valid for ${scopedReviewHint.untouchedBranchFiles} untouched branch file(s); focus review on overlap: ${scopedReviewHint.overlapFiles.join(', ')}`);
  }
  if (reviewSignoff?.carriedVia === 'clean-drift-merge') {
    advisories.push(`REVIEW_CARRIED_CLEAN_MERGE: carried ${reviewSignoff.verdict} from ${String(reviewSignoff.sha || '').slice(0, 7)} over clean auto-merge sync${reviewSignoff.patchUnchanged ? ' (branch patch-id unchanged)' : ' (disjoint files)'}`);
  }
  const { reasonCode, nextAction } = classifyTier2Outcome({
    verdict, reviewBlocked, changeDir, openSpecStrictError, openSpecStrictExit, structure, specClosure,
    unprovableVerify, verifyCommands, verifyResults, allVerifyPassed, exhausted, postBlockedState,
    scopedReviewHint, allowBaselineFailReason, base,
  });
  const nextActions = exhausted ? [{
    kind: 'human_decision',
    reason: postBlockedState.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP
      ? `Review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached; ask user to choose: (A) explicit HUMAN_ACCEPT with --reason, or (B) abort/re-scope.`
      : 'Review budget exhausted (non-converging or P0 remaining); ask user to choose: (A) explicit HUMAN_ACCEPT with --reason, (B) +1 extra review round on a new repair SHA (--extra-round), or (C) abort.',
  }] : verdict === 'REVIEW_REQUIRED' ? [{
    kind: 'independent_review',
    ...(scopedReviewHint ? { scopedReviewHint } : {}),
    briefCmd: `node "$PIPELINE_HOME/pipeline-run.mjs" brief tier2-review ${currentChangeName ? `--change ${currentChangeName} ` : ''}--base ${scopedReviewHint ? scopedReviewHint.syncedBaseSha : risk.base} --repo ${JSON.stringify(ctx.root)} --snapshot --sha ${tip} --json`,
    dispatchHint: 'create_agent(provider: "anchasi", workspaceId: local workspace for reviewWorktree)',
    recordCmd: `node "$PIPELINE_HOME/pipeline-run.mjs" record-review --mode tier2 --cwd "<reviewWorktree>" --verdict <actual-verdict> --reviewer <id> --sha ${tip}`,
  }] : [];

  const proofOfWorkCommand = (verdict === 'PASS' && !workingTreeMode && closureRequested)
    ? `node "$PIPELINE_HOME/pipeline-run.mjs" proof-of-work ${base}`
    : null;
  const report = {
    verdict, ...(reasonCode ? { reasonCode } : {}), ...(nextAction ? { nextAction } : {}), ...(proofOfWorkCommand ? { proofOfWorkCommand } : {}), ...(scopedReviewHint ? { scopedReviewHint } : {}),
    verifyLayer, mode: workingTreeMode ? 'working_tree' : 'committed', repo: ctx.root, branch: ctx.branch, isolatedWorktree, clean: !dirty, base: risk.base, tip,
    contractChecked: Boolean(changeDir), openSpecChange: currentChangeName, openSpecChangeSource, openSpecBoundNone: boundNone, openSpecBoundNoneReason: boundNoneReason,
    amendmentCount, adoptedMidflight,
    verifyCached, openSpecStrictExit, openSpecStrictError, contractStructure: structure,
    contractNone: contractNoneReason || null, specClosure, reviewDeferred: Boolean(reviewDeferred),
    advisories, autoDiscoveredVerify, unprovableVerify, verifyResults,
    autoReview, worktreeOverlaps: worktreeRadar.overlaps, reviewSignoff, risk, nextActions,
  };
  if (!quiet) {
    emitOut(parsed.options.json, report, () => {
      console.log(`[tier2-verify] ${ctx.branch || 'detached'} @ ${tip.slice(0, 7)} (base ${risk.base.slice(0, 7)})\nisolatedWorktree=${isolatedWorktree} clean=${!dirty} verifies=${verifyResults.length} layer=${verifyLayer} riskReviewRequired=${risk.reviewRequired}`);
      if (changeDir && (openSpecStrictError || openSpecStrictExit !== 0)) console.error(`FAIL: openspec validate --strict failed (${openSpecStrictError || `exit ${openSpecStrictExit}`})`);
      if (structure && !structure.ok) for (const e of structure.errors) console.error(`FAIL: contract-check: ${e.message}`);
      if (specClosure && !specClosure.ok) console.error(`FAIL: ${specClosure.error}`);
      for (const b of unprovableVerify) console.error(`FAIL: unprovable Verify "${b.command}": ${b.reason}`);
      if (!verifyCommands.length) console.error(`FAIL: no Verify commands supplied; pass --verify "<cmd>" or --auto-verify`);
      for (const adv of advisories) console.log(`ADVISE: ${adv}`);
      for (const r of verifyResults) {
        console.log(`${r.ok ? 'PASS' : 'FAIL'} verify (${r.durationMs}ms${r.cached ? `, cached @ ${tip.slice(0, 7)}` : ''}${r.baselineWaived ? ', baseline-waived' : ''}): ${r.command}`);
        if (!r.ok && r.failureSummary) console.log(`  digest:\n${r.failureSummary.split('\n').map((l) => `    ${l}`).join('\n')}`);
      }
      if (reviewBlocked) console.error(`FAIL: Tier 2 review BLOCKED (${reviewSignoff.reviewer}@${tip.slice(0, 7)}${reviewSignoff.reason ? `: ${reviewSignoff.reason}` : ''})`);
      if (verdict === 'REVIEW_REQUIRED') {
        const a = nextActions[0];
        if (exhausted) console.log(`REVIEW_REQUIRED: ${a.reason}`);
        else console.log(`REVIEW_REQUIRED: classes=[${risk.classes.join(', ')}] testMutations=${risk.testMutations.length}\nNEXT: 1) ${a.briefCmd}\nNEXT: 2) ${a.recordCmd}`);
      } else if (nextAction && reasonCode !== 'REVIEW_REQUIRED') {
        console.error(`REASON: ${reasonCode}\nNEXT: ${nextAction}`);
      } else if (proofOfWorkCommand) {
        console.log(`NEXT: ${proofOfWorkCommand}`);
      }
      console.log(`RESULT tier2-verify: ${verdict}`);
    });
  }
  emitTelemetry({ event: 'tier2_verify', verdict, tier: '2', ...(reasonCode ? { reasonCode } : workingTreeMode ? { reasonCode: 'working_tree' } : {}), verifyLayer, durationMs: Date.now() - startedAt, ok, riskClasses: risk.classes, cwd: ctx.root });
  return { status: ok ? 0 : 1, data: report, stderr: '' };
}

if (isMain(import.meta.url)) runTier2Verify().then((r) => process.exit(r.status));
