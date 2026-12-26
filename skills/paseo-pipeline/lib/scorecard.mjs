// Lightweight 8-dimension north-star scorecard CLI (read-only).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { emitOut } from './cli.mjs';
import { commonGitDir, gitDirOf, repoTopLevel } from './git.mjs';
import { isTempOrFixturePath } from './hook-core.mjs';
import { readReviewLedger } from './review-record.mjs';
import { parseOrFail, fail } from './worktree-ops.mjs';

const LOC_TARGET = 7000;
const LOC_EXT_RE = /\.(?:mjs|js|ts|sh)$/i;
const LOC_SKIP_DIRS = new Set(['test', 'tests', 'dist', 'node_modules', '.git']);
const FIXTURE_REPO_RE = /^(?:repo$|(?:paseo-test|tmp|fixture)-)/i;

const pct = (num, den) => (den > 0 ? Number(((num / den) * 100).toFixed(1)) : null);
const fmtPct = (v) => (v === null || v === undefined ? 'UNVERIFIED' : `${v.toFixed(1)}%`);
const fmtVal = (v, suffix = '') => (v === null || v === undefined ? 'UNVERIFIED' : `${v}${suffix}`);

function parseTs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num)) return num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function isFixtureTelemetryRow(row) {
  if (!row || typeof row !== 'object') return true;
  const repo = typeof row.repo === 'string' ? row.repo.trim() : '';
  const cwd = typeof row.cwd === 'string' ? row.cwd.trim() : '';
  if (repo) {
    if (FIXTURE_REPO_RE.test(repo)) return true;
    // Only run path-based fixture detection when repo is actually a path, not a bare repo name
    // (otherwise running scorecard from a /tmp worktree resolves bare names into /tmp and drops real rows).
    if ((path.isAbsolute(repo) || /[\\/]/.test(repo)) && isTempOrFixturePath(repo)) return true;
  }
  if (cwd && isTempOrFixturePath(cwd)) return true;
  return false;
}

function percentile(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function percentileOneDecimal(sorted, p) {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(1));
}

const CONTEXT_SWEET_SPOT_PCT = 40;
const finiteNonNeg = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

// Deduplicates cumulative AgentUsage snapshots per unique agentId so multi-branch sessions are never double-counted.
export function summarizeUsageRows(rows) {
  const byKey = new Map();
  let durationSum = 0;
  let durationCount = 0;
  let anonIdx = 0;
  for (const r of rows) {
    const dur = finiteNonNeg(r?.turnDurationMs);
    if (dur !== null) { durationSum += dur; durationCount += 1; }
    const u = r?.usage;
    if (!u || typeof u !== 'object') continue;
    const cost = finiteNonNeg(u.totalCostUsd);
    const inTok = finiteNonNeg(u.inputTokens);
    const cachedTok = finiteNonNeg(u.cachedInputTokens);
    const outTok = finiteNonNeg(u.outputTokens);
    const usedTok = finiteNonNeg(u.contextWindowUsedTokens);
    const maxTok = finiteNonNeg(u.contextWindowMaxTokens);
    let ctxPct = finiteNonNeg(u.contextPct);
    if (ctxPct === null && usedTok !== null && maxTok !== null && maxTok > 0) {
      ctxPct = Number(((usedTok / maxTok) * 100).toFixed(1));
    }
    if (cost === null && inTok === null && cachedTok === null && outTok === null && usedTok === null && maxTok === null && ctxPct === null) continue;
    const branch = typeof r.branch === 'string' && r.branch.trim() ? r.branch.trim() : 'unknown';
    const agentId = typeof r.agentId === 'string' && r.agentId.trim() ? r.agentId.trim() : `__anon_${anonIdx++}`;
    const key = agentId;
    const ts = parseTs(r.ts) ?? -1;
    const prev = byKey.get(key) || {
      branches: new Set(),
      latestTs: -1,
      totalCostUsd: null,
      inputTokens: null,
      cachedInputTokens: null,
      outputTokens: null,
      contextWindowUsedTokens: null,
      contextWindowMaxTokens: null,
      peakContextPct: null,
    };
    prev.branches.add(branch);
    const pickMax = (cur, next) => (next === null ? cur : cur === null ? next : Math.max(cur, next));
    prev.totalCostUsd = pickMax(prev.totalCostUsd, cost);
    prev.inputTokens = pickMax(prev.inputTokens, inTok);
    prev.cachedInputTokens = pickMax(prev.cachedInputTokens, cachedTok);
    prev.outputTokens = pickMax(prev.outputTokens, outTok);
    prev.contextWindowUsedTokens = pickMax(prev.contextWindowUsedTokens, usedTok);
    prev.peakContextPct = pickMax(prev.peakContextPct, ctxPct);
    if (maxTok !== null && (ts >= prev.latestTs || prev.contextWindowMaxTokens === null)) {
      prev.contextWindowMaxTokens = maxTok;
    }
    if (ts >= prev.latestTs) prev.latestTs = ts;
    byKey.set(key, prev);
  }
  const usageSamples = byKey.size;
  const avgTurnDurationMs = durationCount > 0 ? Math.round(durationSum / durationCount) : null;
  if (usageSamples === 0) {
    return {
      usageSamples: 0,
      usageSamplesWithoutCost: 0,
      tokenCostStatus: 'UNVERIFIED (no AgentUsage samples)',
      totalCostUsd: null,
      avgCostPerBranchUsd: null,
      peakContextPct: null,
      p90ContextPct: null,
      contextSweetSpotPct: CONTEXT_SWEET_SPOT_PCT,
      contextSweetSpotStatus: 'UNVERIFIED',
      avgTurnDurationMs: null,
    };
  }
  let costSum = 0;
  let hasCost = false;
  let usageSamplesWithoutCost = 0;
  const branchesWithCost = new Set();
  const ctxValues = [];
  for (const entry of byKey.values()) {
    if (entry.totalCostUsd !== null) {
      costSum += entry.totalCostUsd;
      hasCost = true;
      for (const b of entry.branches) branchesWithCost.add(b);
    } else {
      usageSamplesWithoutCost += 1;
    }
    if (entry.peakContextPct !== null) ctxValues.push(entry.peakContextPct);
  }
  ctxValues.sort((a, b) => a - b);
  const totalCostUsd = hasCost ? Number(costSum.toFixed(4)) : null;
  const avgCostPerBranchUsd = hasCost && branchesWithCost.size > 0 ? Number((costSum / branchesWithCost.size).toFixed(4)) : null;
  const tokenCostStatus = !hasCost
    ? 'UNVERIFIED (no USD reported)'
    : (usageSamplesWithoutCost > 0 ? 'PARTIAL (some providers omit USD)' : 'OBSERVED');
  const peakContextPct = ctxValues.length ? Number(ctxValues[ctxValues.length - 1].toFixed(1)) : null;
  const p90ContextPct = percentileOneDecimal(ctxValues, 90);
  const contextSweetSpotStatus = p90ContextPct === null
    ? 'UNVERIFIED'
    : (p90ContextPct <= CONTEXT_SWEET_SPOT_PCT ? 'WITHIN_SWEET_SPOT' : 'ABOVE_SWEET_SPOT');
  return {
    usageSamples,
    usageSamplesWithoutCost,
    tokenCostStatus,
    totalCostUsd,
    avgCostPerBranchUsd,
    peakContextPct,
    p90ContextPct,
    contextSweetSpotPct: CONTEXT_SWEET_SPOT_PCT,
    contextSweetSpotStatus,
    avgTurnDurationMs,
  };
}

function walkLoc(dir) {
  let lines = 0;
  let files = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { lines: 0, files: 0 }; }
  for (const e of entries) {
    if (LOC_SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      const sub = walkLoc(full);
      lines += sub.lines;
      files += sub.files;
    } else if (e.isFile() && LOC_EXT_RE.test(e.name)) {
      try {
        const text = fs.readFileSync(full, 'utf8');
        if (text.length) lines += text.replace(/\n$/, '').split('\n').length;
        files += 1;
      } catch {}
    }
  }
  return { lines, files };
}

function computeD7Loc(targetCwd) {
  const pipelineDir = path.join(targetCwd, 'skills', 'paseo-pipeline');
  if (!fs.existsSync(path.join(pipelineDir, 'pipeline-run.mjs'))) {
    return { productionLoc: null, fileCount: null, targetLoc: LOC_TARGET, deltaFromTarget: null, withinTarget: null };
  }
  const { lines, files } = walkLoc(pipelineDir);
  return {
    productionLoc: lines,
    fileCount: files,
    targetLoc: LOC_TARGET,
    deltaFromTarget: lines - LOC_TARGET,
    withinTarget: lines <= LOC_TARGET,
  };
}

function computeD3Reviews(ledgerEntries, sinceMs) {
  const inWindow = ledgerEntries.filter((e) => {
    const ts = parseTs(e.ts);
    return ts === null || ts >= sinceMs;
  });
  const byBranch = new Map();
  let incrementalWatermarks = 0;
  let totalRounds = 0;
  for (const e of inWindow) {
    if (e.incremental === true) { incrementalWatermarks += 1; continue; }
    totalRounds += 1;
    const br = e.branch || 'detached';
    if (!byBranch.has(br)) byBranch.set(br, []);
    byBranch.get(br).push(e);
  }
  let r1Total = 0;
  let r1Pass = 0;
  let recheckCycles = 0;
  let recheckConvergedPass = 0;
  let humanAcceptCount = 0;
  let resolvedCycles = 0;
  let resolvedRoundsSum = 0;
  for (const entries of byBranch.values()) {
    entries.sort((a, b) => (parseTs(a.ts) || 0) - (parseTs(b.ts) || 0));
    let cycleRounds = 0;
    let sawBlocked = false;
    for (const e of entries) {
      const v = String(e.verdict || '').toUpperCase();
      cycleRounds += 1;
      if (cycleRounds === 1) {
        r1Total += 1;
        if (v === 'PASS') r1Pass += 1;
      }
      if (v === 'BLOCKED') {
        sawBlocked = true;
      } else if (v === 'PASS' || v === 'HUMAN_ACCEPT') {
        resolvedCycles += 1;
        resolvedRoundsSum += cycleRounds;
        if (v === 'HUMAN_ACCEPT') humanAcceptCount += 1;
        if (sawBlocked) {
          recheckCycles += 1;
          if (v === 'PASS') recheckConvergedPass += 1;
        }
        cycleRounds = 0;
        sawBlocked = false;
      }
    }
  }
  return {
    totalRounds,
    branches: byBranch.size,
    incrementalWatermarks,
    r1Total,
    r1Pass,
    r1PassRate: pct(r1Pass, r1Total),
    recheckCycles,
    recheckConvergedPass,
    warmConvergenceRate: pct(recheckConvergedPass, recheckCycles),
    resolvedCycles,
    humanAcceptCount,
    humanAcceptEscapeRate: pct(humanAcceptCount, resolvedCycles),
    avgRoundsToClose: resolvedCycles > 0 ? Number((resolvedRoundsSum / resolvedCycles).toFixed(2)) : null,
  };
}

export function buildScorecard({
  days = 7,
  since = null,
  cwd = process.cwd(),
  repo = null,
  telemetryFile = null,
  now = Date.now(),
} = {}) {
  const targetCwd = path.resolve(repo || cwd || process.cwd());
  const parsedSince = since !== null && since !== undefined ? parseTs(since) : null;
  if (since !== null && since !== undefined && parsedSince === null) {
    fail(`invalid --since value: ${since}`, 2);
  }
  const safeDays = Number.isFinite(Number(days)) && Number(days) > 0 ? Number(days) : 7;
  const sinceMs = parsedSince !== null ? parsedSince : now - safeDays * 86_400_000;
  const resolvedTelemetry = telemetryFile
    ? path.resolve(telemetryFile)
    : (process.env.PIPELINE_TELEMETRY_FILE || path.join(process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'), 'harness-metrics.jsonl'));

  const root = repoTopLevel(targetCwd);
  const cDir = root ? commonGitDir(root) : null;
  const primaryFromCommon = cDir && path.basename(cDir) === '.git' ? path.dirname(cDir) : null;
  const repoFilterRoot = repo ? (primaryFromCommon || root || targetCwd) : null;
  const repoFilterBases = new Set([
    ...(repoFilterRoot ? [path.basename(repoFilterRoot)] : []),
    ...(repo && root ? [path.basename(root)] : []),
  ]);
  const matchesRepoFilter = (row) => {
    if (!repoFilterRoot) return true;
    const rowRepo = typeof row?.repo === 'string' ? row.repo.trim() : '';
    const rowCwd = typeof row?.cwd === 'string' ? row.cwd.trim() : '';
    if (rowRepo) {
      if (repoFilterBases.has(rowRepo)) return true;
      if (path.isAbsolute(rowRepo)) {
        const resRepo = path.resolve(rowRepo);
        if (resRepo === repoFilterRoot || resRepo.startsWith(`${repoFilterRoot}${path.sep}`)) return true;
        if (root && (resRepo === root || resRepo.startsWith(`${root}${path.sep}`))) return true;
      }
    }
    if (rowCwd) {
      const resCwd = path.resolve(rowCwd);
      if (resCwd === repoFilterRoot || resCwd.startsWith(`${repoFilterRoot}${path.sep}`)) return true;
      if (root && (resCwd === root || resCwd.startsWith(`${root}${path.sep}`))) return true;
    }
    return false;
  };

  let totalRows = 0;
  let filteredFixtureRows = 0;
  let filteredOtherRepoRows = 0;
  let outOfWindowRows = 0;
  let malformedRows = 0;
  const cleanRows = [];
  const telemetryExists = fs.existsSync(resolvedTelemetry);
  if (telemetryExists) {
    const raw = fs.readFileSync(resolvedTelemetry, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      totalRows += 1;
      let row;
      try { row = JSON.parse(line); } catch { malformedRows += 1; continue; }
      if (isFixtureTelemetryRow(row)) { filteredFixtureRows += 1; continue; }
      if (!matchesRepoFilter(row)) { filteredOtherRepoRows += 1; continue; }
      const ts = parseTs(row.ts);
      if (ts !== null && ts < sinceMs) { outOfWindowRows += 1; continue; }
      cleanRows.push(row);
    }
  }

  // D1
  let specAmended = 0;
  let unboundFeatureDrift = 0;
  let liteHighRisk = 0;
  // D2
  const changeStart = { total: 0, lite: 0, spec: 0, fastPathInline: 0, delegatedWave: 0 };
  const changeTurnAudit = { total: 0, delegated: 0, largeTotal: 0, largeDelegated: 0 };
  const branchAudit = new Map();
  let unbranchedIdx = 0;
  const waveDispatch = { total: 0, directLease: 0, queuedDag: 0, queuedEnqueued: 0, parallelReader: 0 };
  const wavePlans = { total: 0, multiTaskWaves: 0, concurrentWaves: 0, singleWriterOverloadCount: 0, overloadGuidedCount: 0 };
  let leaseConflicts = 0;
  let providerCircuitBreaker = 0;
  // D3 verify
  const verifyDurations = [];
  let verifyOk = 0;
  // D4
  let watchdogEvents = 0;
  const watchdogActions = {};
  const mergeTrain = { total: 0, landed: 0, failed: 0 };
  // D5
  let stepBudgetExceeded = 0;
  const toolGuard = { deny: 0, rewrite: 0, allow: 0 };

  for (const r of cleanRows) {
    const ev = r.event;
    if (ev === 'spec_amended') specAmended += 1;
    else if (ev === 'unbound_feature_drift') unboundFeatureDrift += 1;
    else if (ev === 'lite_high_risk') liteHighRisk += 1;
    else if (ev === 'change_start') {
      changeStart.total += 1;
      if (r.verdict === 'lite') changeStart.lite += 1;
      else if (r.verdict === 'spec') changeStart.spec += 1;
      if (r.dispatchMode === 'fast_path_inline') changeStart.fastPathInline += 1;
      else if (r.dispatchMode === 'delegated_wave') changeStart.delegatedWave += 1;
    } else if (ev === 'change_turn_audit') {
      changeTurnAudit.total += 1;
      const isDel = r.delegated === true;
      const srcAhead = Number(r.sourceFilesAhead) || 0;
      if (isDel) changeTurnAudit.delegated += 1;
      if (srcAhead >= 4) {
        changeTurnAudit.largeTotal += 1;
        if (isDel) changeTurnAudit.largeDelegated += 1;
      }
      const bKey = typeof r.branch === 'string' && r.branch.trim() ? r.branch.trim() : `__unbranched_${unbranchedIdx++}`;
      const bPrev = branchAudit.get(bKey) || { delegated: false, maxSourceFilesAhead: 0 };
      if (isDel) bPrev.delegated = true;
      if (srcAhead > bPrev.maxSourceFilesAhead) bPrev.maxSourceFilesAhead = srcAhead;
      branchAudit.set(bKey, bPrev);
    } else if (ev === 'wave_dispatch') {
      if (r.dispatchMode === 'direct_lease') waveDispatch.directLease += 1;
      else if (r.dispatchMode === 'queued_dag') waveDispatch.queuedEnqueued += 1;
      else if (r.dispatchMode === 'parallel_reader') waveDispatch.parallelReader += 1;
    } else if (ev === 'wave_plan') {
      if (r.verdict === 'guidance_requested') wavePlans.overloadGuidedCount += 1;
      else if (r.verdict === 'scheduled') {
        wavePlans.total += 1;
        if (Number(r.taskCount) >= 2) wavePlans.multiTaskWaves += 1;
        if (r.concurrentReady === true) wavePlans.concurrentWaves += 1;
        if (r.singleWriterOverload === true) wavePlans.singleWriterOverloadCount += 1;
      }
    } else if (ev === 'tool_guard') {
      if (r.action === 'deny') {
        toolGuard.deny += 1;
        if (r.reasonCode === 'worktree_concurrency_conflict') leaseConflicts += 1;
      } else if (r.action === 'rewrite') toolGuard.rewrite += 1;
      else if (r.action === 'allow') {
        toolGuard.allow += 1;
        if (r.reasonCode === 'same_worktree_lease_admitted') {
          if (r.dispatchMode === 'queued_dag') waveDispatch.queuedDag += 1;
          else waveDispatch.directLease += 1;
        }
      }
    } else if (ev === 'provider_circuit_breaker') providerCircuitBreaker += 1;
    else if (ev === 'tier2_verify') {
      if (r.ok === true) verifyOk += 1;
      const d = Number(r.durationMs);
      if (Number.isFinite(d) && d >= 0) verifyDurations.push(d);
    } else if (ev === 'watchdog') {
      watchdogEvents += 1;
      const act = String(r.action || 'unknown');
      watchdogActions[act] = (watchdogActions[act] || 0) + 1;
    } else if (ev === 'merge_train') {
      mergeTrain.total += 1;
      if (r.verdict === 'landed' || r.ok === true) mergeTrain.landed += 1;
      else mergeTrain.failed += 1;
    } else if (ev === 'step_budget_exceeded') stepBudgetExceeded += 1;
  }

  waveDispatch.total = waveDispatch.directLease + waveDispatch.queuedDag + waveDispatch.parallelReader;
  let delegatedBranches = 0;
  let largeUniqueBranches = 0;
  let largeDelegatedBranches = 0;
  for (const b of branchAudit.values()) {
    if (b.delegated) delegatedBranches += 1;
    if (b.maxSourceFilesAhead >= 4) {
      largeUniqueBranches += 1;
      if (b.delegated) largeDelegatedBranches += 1;
    }
  }
  const uniqueBranches = branchAudit.size;

  verifyDurations.sort((a, b) => a - b);
  const d5Usage = summarizeUsageRows(cleanRows);
  const gitDirs = root ? [commonGitDir(root), gitDirOf(root)] : [];
  const reviewEntries = gitDirs.length ? readReviewLedger(gitDirs) : [];
  const reviewStats = computeD3Reviews(reviewEntries, sinceMs);

  return {
    window: { days: parsedSince !== null ? null : safeDays, sinceIso: new Date(sinceMs).toISOString(), sinceMs },
    repoRoot: root || targetCwd,
    repoFilter: repoFilterRoot,
    telemetry: {
      file: resolvedTelemetry,
      exists: telemetryExists,
      totalRows,
      filteredFixtureRows,
      filteredOtherRepoRows,
      outOfWindowRows,
      malformedRows,
      cleanRows: cleanRows.length,
    },
    d1: { specAmended, unboundFeatureDrift, liteHighRisk },
    d2: {
      changeStart,
      changeTurnAudit: {
        ...changeTurnAudit,
        delegationRate: pct(changeTurnAudit.delegated, changeTurnAudit.total),
        largeDelegationRate: pct(changeTurnAudit.largeDelegated, changeTurnAudit.largeTotal),
        uniqueBranches,
        delegatedBranches,
        largeUniqueBranches,
        largeDelegatedBranches,
        branchDelegationRate: pct(delegatedBranches, uniqueBranches),
        largeBranchDelegationRate: pct(largeDelegatedBranches, largeUniqueBranches),
      },
      waveDispatch,
      wavePlans: {
        ...wavePlans,
        parallelWaveRate: pct(wavePlans.concurrentWaves, wavePlans.total),
      },
      leaseConflicts,
      providerCircuitBreaker,
    },
    d3: {
      reviews: reviewStats,
      tier2Verify: {
        count: verifyDurations.length,
        okCount: verifyOk,
        p50Ms: percentile(verifyDurations, 50),
        p90Ms: percentile(verifyDurations, 90),
      },
    },
    d4: { watchdogEvents, watchdogActions, mergeTrain },
    d5: {
      stepBudgetExceeded,
      toolGuard,
      tokenCostPerChange: d5Usage.avgCostPerBranchUsd,
      ...d5Usage,
    },
    d6: { humanReviewSec: null, status: 'UNVERIFIED (use proof-of-work; timing planned Wave 1)' },
    d7: computeD7Loc(root || targetCwd),
    d8: { goldenEvalPassRate: null, status: 'UNVERIFIED (planned Wave 3)' },
  };
}

export function renderScorecardMarkdown(s) {
  const { d1, d2, d3, d4, d5, d7, telemetry } = s;
  const r = d3.reviews;
  const v = d3.tier2Verify;
  const lines = [
    `# Harness 8-Dimension Scorecard`,
    ``,
    `- **Window:** since \`${s.window.sinceIso}\`${s.window.days ? ` (${s.window.days}d)` : ''}`,
    `- **Repo:** \`${s.repoRoot}\``,
    `- **Telemetry:** \`${telemetry.file}\` (${telemetry.exists ? `total=${telemetry.totalRows}, clean=${telemetry.cleanRows}, filteredFixtureRows=${telemetry.filteredFixtureRows}, outOfWindow=${telemetry.outOfWindowRows}` : 'MISSING'})`,
    ``,
    `| Dim | Metric | Value | Note |`,
    `|---|---|---|---|`,
    `| D1 | spec_amended / unbound_drift / lite_high_risk | ${d1.specAmended} / ${d1.unboundFeatureDrift} / ${d1.liteHighRisk} | Guides & SDD |`,
    `| D2 | change_start (lite/spec, inline/wave) | ${d2.changeStart.total} (${d2.changeStart.lite}/${d2.changeStart.spec}, ${d2.changeStart.fastPathInline}/${d2.changeStart.delegatedWave}) | Entry routing |`,
    `| D2 | delegation rate (all / >=4 files) | ${fmtPct(d2.changeTurnAudit.delegationRate)} / ${fmtPct(d2.changeTurnAudit.largeDelegationRate)} | turns=${d2.changeTurnAudit.total}/${d2.changeTurnAudit.largeTotal}; branches=${fmtPct(d2.changeTurnAudit.branchDelegationRate)}/${fmtPct(d2.changeTurnAudit.largeBranchDelegationRate)} (n=${d2.changeTurnAudit.uniqueBranches}/${d2.changeTurnAudit.largeUniqueBranches}) |`,
    `| D2 | wave_dispatch (direct/queued/reader) | ${d2.waveDispatch.total} (${d2.waveDispatch.directLease}/${d2.waveDispatch.queuedDag}/${d2.waveDispatch.parallelReader}) | enqueued=${d2.waveDispatch.queuedEnqueued || 0} |`,
    `| D2 | wave concurrency (parallel / overload) | ${fmtPct(d2.wavePlans.parallelWaveRate)} / ${d2.wavePlans.singleWriterOverloadCount} | waves=${d2.wavePlans.total}, multi=${d2.wavePlans.multiTaskWaves}, guided=${d2.wavePlans.overloadGuidedCount} |`,
    `| D2 | lease conflicts / circuit breakers | ${d2.leaseConflicts} / ${d2.providerCircuitBreaker} | Contention & failover |`,
    `| D3 | review rounds / branches (watermarks) | ${r.totalRounds} / ${r.branches} (${r.incrementalWatermarks}) | Review ledger |`,
    `| D3 | R1 PASS / R2-R3 converge / HUMAN_ACCEPT | ${fmtPct(r.r1PassRate)} / ${fmtPct(r.warmConvergenceRate)} / ${fmtPct(r.humanAcceptEscapeRate)} | avg=${fmtVal(r.avgRoundsToClose)} rounds |`,
    `| D3 | tier2_verify p50 / p90 | ${fmtVal(v.p50Ms, 'ms')} / ${fmtVal(v.p90Ms, 'ms')} | n=${v.count} ok=${v.okCount} |`,
    `| D4 | watchdog / merge_train (landed/failed) | ${d4.watchdogEvents} / ${d4.mergeTrain.total} (${d4.mergeTrain.landed}/${d4.mergeTrain.failed}) | Durability |`,
    `| D5 | step_budget / guard (deny/rewrite) | ${d5.stepBudgetExceeded} / ${d5.toolGuard.deny}/${d5.toolGuard.rewrite} | cost=${d5.avgCostPerBranchUsd === null ? 'UNVERIFIED' : `$${d5.avgCostPerBranchUsd.toFixed(4)}/br`} (n=${d5.usageSamples}) |`,
    `| D5 | context peak / p90 (sweet<=${d5.contextSweetSpotPct}%) / turnMs | ${fmtPct(d5.peakContextPct)} / ${fmtPct(d5.p90ContextPct)} / ${fmtVal(d5.avgTurnDurationMs, 'ms')} | ${d5.contextSweetSpotStatus} |`,
    `| D6 | humanReviewSec | UNVERIFIED | Use proof-of-work; timing Wave 1 |`,
    `| D7 | production LOC (target <=${d7.targetLoc}) | ${d7.productionLoc === null ? 'UNVERIFIED' : `${d7.productionLoc} (${d7.deltaFromTarget >= 0 ? '+' : ''}${d7.deltaFromTarget})`} | ${d7.productionLoc === null ? 'Non-paseo-skills repo' : `${d7.fileCount} files`} |`,
    `| D8 | goldenEvalPassRate | UNVERIFIED | Planned Wave 3 |`,
  ];
  return lines.join('\n');
}

export function runScorecard(argv = []) {
  const parsed = parseOrFail({
    days: 'value',
    since: 'value',
    repo: 'value',
    telemetry: 'value',
    cwd: 'value',
    json: 'boolean',
  }, argv);
  if (parsed.positional.length) fail('Usage: pipeline-run.mjs scorecard [--days <n>] [--since <iso-or-ms>] [--repo <path>] [--telemetry <file>] [--cwd <dir>] [--json]', 2);
  const data = buildScorecard({
    days: parsed.options.days ?? 7,
    since: parsed.options.since ?? null,
    repo: parsed.options.repo ?? null,
    telemetryFile: parsed.options.telemetry ?? null,
    cwd: parsed.options.cwd || process.cwd(),
  });
  emitOut(parsed.options.json, data, () => console.log(renderScorecardMarkdown(data)));
  return 0;
}
