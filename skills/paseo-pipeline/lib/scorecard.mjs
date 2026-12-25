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

  let totalRows = 0;
  let filteredFixtureRows = 0;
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
  const waveDispatch = { total: 0, directLease: 0, queuedDag: 0, parallelReader: 0 };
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
      if (isDel) changeTurnAudit.delegated += 1;
      if (Number(r.sourceFilesAhead) >= 4) {
        changeTurnAudit.largeTotal += 1;
        if (isDel) changeTurnAudit.largeDelegated += 1;
      }
    } else if (ev === 'wave_dispatch') {
      waveDispatch.total += 1;
      if (r.dispatchMode === 'direct_lease') waveDispatch.directLease += 1;
      else if (r.dispatchMode === 'queued_dag') waveDispatch.queuedDag += 1;
      else if (r.dispatchMode === 'parallel_reader') waveDispatch.parallelReader += 1;
    } else if (ev === 'tool_guard') {
      if (r.action === 'deny') {
        toolGuard.deny += 1;
        if (r.reasonCode === 'worktree_concurrency_conflict') leaseConflicts += 1;
      } else if (r.action === 'rewrite') toolGuard.rewrite += 1;
      else if (r.action === 'allow') {
        toolGuard.allow += 1;
        if (r.reasonCode === 'same_worktree_lease_admitted') {
          waveDispatch.total += 1;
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

  verifyDurations.sort((a, b) => a - b);
  const root = repoTopLevel(targetCwd);
  const gitDirs = root ? [commonGitDir(root), gitDirOf(root)] : [];
  const reviewEntries = gitDirs.length ? readReviewLedger(gitDirs) : [];
  const reviewStats = computeD3Reviews(reviewEntries, sinceMs);

  return {
    window: { days: parsedSince !== null ? null : safeDays, sinceIso: new Date(sinceMs).toISOString(), sinceMs },
    repoRoot: root || targetCwd,
    telemetry: {
      file: resolvedTelemetry,
      exists: telemetryExists,
      totalRows,
      filteredFixtureRows,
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
      },
      waveDispatch,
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
      tokenCostPerChange: null,
      tokenCostStatus: 'UNVERIFIED (pending Wave 1 instrumentation)',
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
    `| D2 | delegation rate (all / >=4 files) | ${fmtPct(d2.changeTurnAudit.delegationRate)} / ${fmtPct(d2.changeTurnAudit.largeDelegationRate)} | n=${d2.changeTurnAudit.total} / ${d2.changeTurnAudit.largeTotal} |`,
    `| D2 | wave_dispatch (direct/queued/reader) | ${d2.waveDispatch.total} (${d2.waveDispatch.directLease}/${d2.waveDispatch.queuedDag}/${d2.waveDispatch.parallelReader}) | Lease & DAG |`,
    `| D2 | lease conflicts / circuit breakers | ${d2.leaseConflicts} / ${d2.providerCircuitBreaker} | Contention & failover |`,
    `| D3 | review rounds / branches (watermarks) | ${r.totalRounds} / ${r.branches} (${r.incrementalWatermarks}) | Review ledger |`,
    `| D3 | R1 PASS / R2-R3 converge / HUMAN_ACCEPT | ${fmtPct(r.r1PassRate)} / ${fmtPct(r.warmConvergenceRate)} / ${fmtPct(r.humanAcceptEscapeRate)} | avg=${fmtVal(r.avgRoundsToClose)} rounds |`,
    `| D3 | tier2_verify p50 / p90 | ${fmtVal(v.p50Ms, 'ms')} / ${fmtVal(v.p90Ms, 'ms')} | n=${v.count} ok=${v.okCount} |`,
    `| D4 | watchdog / merge_train (landed/failed) | ${d4.watchdogEvents} / ${d4.mergeTrain.total} (${d4.mergeTrain.landed}/${d4.mergeTrain.failed}) | Durability |`,
    `| D5 | step_budget / guard (deny/rewrite) | ${d5.stepBudgetExceeded} / ${d5.toolGuard.deny}/${d5.toolGuard.rewrite} | tokenCost=UNVERIFIED (Wave 1) |`,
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
