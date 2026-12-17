// Fail-open, secret-free local harness telemetry (ADR-0005).
// Writes compact (<200B) event metadata lines to PIPELINE_TELEMETRY_FILE or ~/.paseo/harness-metrics.jsonl.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_BYTES = 200;
const DAY_MS = 86_400_000;
const STRING_KEYS = ['verdict', 'action', 'reasonCode', 'subCode', 'tier', 'role', 'repo'];
const NUM_KEYS = ['exit', 'durationMs', 'count', 'unprovableCount', 'scorePct', 'speedupX'];

export const SAFETY_INVARIANT_RULES = [
  'builtin_agent_review', 'worker_nested_dispatch', 'tier3_per_task_review',
  'cross_worktree_product_edit', 'orchestrator_integration_edit', 'review_budget_exceeded',
  'worktree_writer_conflict', 'worktree_review_active',
];

export const PRUNABLE_HEURISTIC_RULES = [
  'sanitize_paseo', 'paseo_cli_wait', 'worktree_cd_primary',
  'bare_provider', 'settings_mismatch', 'missing_pipeline_label',
  'file_limit', 'scope_cross', 'large_file', 'churn', 'risk_sentinel',
  'worktree_compact_heavy', 'worktree_missing_workspace_id', 'busy_wait_polling',
];

export const MONITORED_RULES = [...PRUNABLE_HEURISTIC_RULES];

const paseoHome = () => process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');

export function telemetryFile() {
  return process.env.PIPELINE_TELEMETRY_FILE || path.join(paseoHome(), 'harness-metrics.jsonl');
}

function resolveDotGitWorktreeOrigin(startDir) {
  for (let cur = startDir, depth = 0; cur && depth < 6; depth += 1) {
    try {
      const dotGit = path.join(cur, '.git');
      const st = fs.lstatSync(dotGit);
      if (st.isFile()) {
        const line = fs.readFileSync(dotGit, 'utf8').trim();
        if (line.startsWith('gitdir:')) {
          const abs = path.resolve(cur, line.slice(7).trim()).replace(/\\/g, '/');
          const idx = abs.indexOf('/.git/worktrees/');
          if (idx > 0) return path.posix.basename(abs.slice(0, idx));
        }
        break;
      }
      if (st.isDirectory()) return path.basename(cur);
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return '';
}

const cleanSlug = (name) => (name && name !== '.' && name !== '/' ? name.slice(0, 32) : '');

export function repoSlug(target) {
  if (typeof target !== 'string' || !target.trim()) return '';
  const normalized = target.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized) return '';
  const claudeIdx = normalized.indexOf('/.claude/worktrees/');
  if (claudeIdx !== -1) return cleanSlug(path.posix.basename(normalized.slice(0, claudeIdx)));
  if (normalized.includes('/.paseo/worktrees/') || normalized.includes('/.git/worktrees/')) {
    const resolved = resolveDotGitWorktreeOrigin(target.trim());
    if (resolved) return resolved.slice(0, 32);
  }
  return cleanSlug(path.posix.basename(normalized));
}

const resolveReal = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

function isTempPath(dir) {
  if (typeof dir !== 'string' || !dir.trim()) return false;
  const resolved = path.resolve(dir);
  const real = resolveReal(dir);
  const bases = new Set([path.resolve(os.tmpdir()), resolveReal(os.tmpdir()), '/tmp', '/private/tmp']);
  return [...bases].some((b) => [resolved, real].some((c) => c === b || c.startsWith(`${b}${path.sep}`)));
}

function sanitizeFields(fields) {
  const clean = {};
  if (!fields || typeof fields !== 'object') return clean;
  for (const key of STRING_KEYS) {
    if (typeof fields[key] !== 'string' || !fields[key].trim()) continue;
    const val = key === 'repo' ? repoSlug(fields[key]) : fields[key].trim().slice(0, 48);
    if (val) clean[key] = val;
  }
  for (const key of NUM_KEYS) if (typeof fields[key] === 'number' && Number.isFinite(fields[key])) clean[key] = fields[key];
  if (typeof fields.ok === 'boolean') clean.ok = fields.ok;
  if (Array.isArray(fields.riskClasses) && fields.riskClasses.length) {
    clean.riskClasses = fields.riskClasses.filter((i) => typeof i === 'string' && i.trim()).map((i) => i.trim().slice(0, 20)).slice(0, 5);
  }
  return clean;
}

export function recordEvent(event, fields = {}, { file = null, cwd = null } = {}) {
  try {
    if (process.env.PIPELINE_TELEMETRY === 'off') return false;
    if (!file && !process.env.PIPELINE_TELEMETRY_FILE && (process.env.NODE_TEST_CONTEXT || isTempPath(cwd || process.cwd()))) {
      return false;
    }
    const target = file || telemetryFile();
    const cleanFields = sanitizeFields(fields);
    const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd : (!file && !process.env.NODE_TEST_CONTEXT ? process.cwd() : null);
    if (!cleanFields.repo && effectiveCwd && !isTempPath(effectiveCwd)) {
      const slug = repoSlug(effectiveCwd);
      if (slug) cleanFields.repo = slug;
    }
    const record = { ts: Date.now(), event: String(event || 'unknown').trim().slice(0, 32), ...cleanFields };
    let line = JSON.stringify(record);
    for (const drop of ['riskClasses', 'subCode', 'repo']) {
      if (Buffer.byteLength(line, 'utf8') < MAX_BYTES) break;
      delete record[drop];
      line = JSON.stringify(record);
    }
    if (Buffer.byteLength(line, 'utf8') >= MAX_BYTES && typeof record.reasonCode === 'string') {
      record.reasonCode = record.reasonCode.slice(0, 16);
      line = JSON.stringify(record);
    }
    if (Buffer.byteLength(line, 'utf8') >= MAX_BYTES) return false;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, `${line}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

const rate = (num, den) => (den > 0 ? Number(((num / den) * 100).toFixed(1)) : null);
const inc = (obj, k, by = 1) => { obj[k] = (obj[k] || 0) + by; };
const percentile = (sorted, p) => {
  if (!sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
};

export function summarizeTelemetry({ days = 7, file = null } = {}) {
  const parsedDays = Number(days);
  const windowDays = Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 7;
  const target = file || telemetryFile();
  const cutoff = Date.now() - windowDays * DAY_MS;

  const summary = {
    windowDays, file: target, totalEvents: 0, byEvent: {},
    hookActions: { rewrite: 0, deny: 0, advise: 0 }, sanitizeBreakdown: {},
    verify: { total: 0, pass: 0, fail: 0, reviewRequired: 0, unprovableRejections: 0, p50Ms: null, p90Ms: null, maxMs: null },
    oracle: { checks: 0, tautological: 0, mutationRuns: 0, mutationScoreAvg: null },
    workerCheck: { total: 0, pass: 0, fail: 0 }, stopBlocks: { total: 0, byReason: {} },
    tierWrite: { ask: 0, deny: 0, byReason: {} }, freezeCheck: { total: 0, pipeline: 0, handoff: 0, failed: 0 },
    mergeTask: { total: 0, pass: 0, fail: 0 }, cp2Merge: { total: 0, pass: 0, fail: 0, driftSynced: 0 },
    reviews: { total: 0, pass: 0, blocked: 0, incomplete: 0, humanAccept: 0 },
    fanout: { evals: 0, parallelRecommended: 0, serialRecommended: 0, runs: 0, passed: 0, failed: 0 },
    execute: { runs: 0, passed: 0, failed: 0, p50Ms: null, avgSpeedupX: null },
    slices: { dispatched: 0, prepared: 0, landed: 0, landFailed: 0, landP50Ms: null },
    worktreeOverlap: { checks: 0, overlapsDetected: 0 },
    northStar: {
      tier2PassRate: null, workerFirstPassRate: null, mergePassRate: null,
      tier3HandoffRate: null, reviewBlockerRate: null, humanAcceptRate: null,
    },
    calibrationWarnings: [], pruneCandidates: [], topReasonCodes: [],
  };

  let raw = '';
  try { raw = fs.readFileSync(target, 'utf8'); } catch { return summary; }

  const reasonCounts = new Map();
  let freezeFullTotal = 0;
  let unknownRepoCount = 0;
  const mutationScores = [];
  const verifyDurations = [];
  const executeDurations = [];
  const executeSpeedups = [];
  const sliceLandDurations = [];
  const VERIFY_KEYS = { PASS: 'pass', REVIEW_REQUIRED: 'reviewRequired', FAIL: 'fail' };

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object' || typeof e.ts !== 'number' || e.ts < cutoff) continue;

    summary.totalEvents += 1;
    if (!e.repo) unknownRepoCount += 1;
    const ev = typeof e.event === 'string' ? e.event : 'unknown';
    inc(summary.byEvent, ev);
    if (typeof e.reasonCode === 'string' && e.reasonCode) reasonCounts.set(e.reasonCode, (reasonCounts.get(e.reasonCode) || 0) + 1);

    if (ev === 'tool_guard' && Object.hasOwn(summary.hookActions, e.action)) {
      summary.hookActions[e.action] += 1;
      if (e.reasonCode === 'sanitize_paseo') inc(summary.sanitizeBreakdown, e.subCode || 'unspecified');
    } else if (ev === 'oracle_check') {
      summary.oracle.checks += 1;
      if (e.verdict === 'tautological' || e.reasonCode === 'tautological_oracle') summary.oracle.tautological += 1;
      if (typeof e.scorePct === 'number' && Number.isFinite(e.scorePct)) mutationScores.push(e.scorePct);
    } else if (ev === 'tier2_verify') {
      summary.verify.total += 1;
      if (VERIFY_KEYS[e.verdict]) summary.verify[VERIFY_KEYS[e.verdict]] += 1;
      if (typeof e.unprovableCount === 'number' && e.unprovableCount > 0) summary.verify.unprovableRejections += e.unprovableCount;
      if (typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs >= 0) verifyDurations.push(e.durationMs);
    } else if (ev === 'worker_check' || ev === 'merge_task') {
      const bucket = ev === 'worker_check' ? summary.workerCheck : summary.mergeTask;
      bucket.total += 1;
      bucket[e.ok === true ? 'pass' : 'fail'] += 1;
    } else if (ev === 'tier_stop' && e.verdict === 'block') {
      summary.stopBlocks.total += 1;
      inc(summary.stopBlocks.byReason, e.reasonCode || 'unknown');
    } else if (ev === 'tier_write') {
      if (e.action === 'ask' || e.action === 'deny') summary.tierWrite[e.action] += 1;
      inc(summary.tierWrite.byReason, e.reasonCode || 'unknown');
    } else if (ev === 'freeze_check') {
      summary.freezeCheck.total += 1;
      if (e.verdict === 'pipeline' || e.verdict === 'handoff') {
        freezeFullTotal += 1;
        summary.freezeCheck[e.verdict] += 1;
      }
      if (e.ok === false) summary.freezeCheck.failed += 1;
    } else if (ev === 'cp2_merge') {
      summary.cp2Merge.total += 1;
      summary.cp2Merge[e.ok === true ? 'pass' : 'fail'] += 1;
      if (e.ok === true && e.verdict === 'drift_synced') summary.cp2Merge.driftSynced += 1;
    } else if (ev === 'review_verdict') {
      summary.reviews.total += 1;
      const key = e.verdict === 'human_accept' ? 'humanAccept' : e.verdict;
      if (['pass', 'blocked', 'incomplete', 'humanAccept'].includes(key)) summary.reviews[key] += 1;
    } else if (ev === 'fanout_eval') {
      summary.fanout.evals += 1;
      if (e.verdict === 'parallel') summary.fanout.parallelRecommended += 1;
      else if (e.verdict === 'serial') summary.fanout.serialRecommended += 1;
    } else if (ev === 'fanout_run') {
      summary.fanout.runs += 1;
      summary.fanout[e.ok === true ? 'passed' : 'failed'] += 1;
    } else if (ev === 'execute_run') {
      summary.execute.runs += 1;
      summary.execute[e.ok === true ? 'passed' : 'failed'] += 1;
      if (typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs >= 0) executeDurations.push(e.durationMs);
      if (typeof e.speedupX === 'number' && Number.isFinite(e.speedupX) && e.speedupX > 0) executeSpeedups.push(e.speedupX);
    } else if (ev === 'slice_dispatch') {
      if (e.verdict === 'dispatched') summary.slices.dispatched += 1;
      else if (e.verdict === 'prepared') summary.slices.prepared += 1;
    } else if (ev === 'slice_land') {
      if (e.ok === true || e.verdict === 'landed') summary.slices.landed += 1;
      else summary.slices.landFailed += 1;
      if (typeof e.durationMs === 'number' && Number.isFinite(e.durationMs) && e.durationMs >= 0) sliceLandDurations.push(e.durationMs);
    } else if (ev === 'worktree_overlap') {
      summary.worktreeOverlap.checks += 1;
      if ((e.count || 0) > 0) summary.worktreeOverlap.overlapsDetected += 1;
    }
  }

  if (verifyDurations.length > 0) {
    verifyDurations.sort((a, b) => a - b);
    summary.verify.p50Ms = percentile(verifyDurations, 0.5);
    summary.verify.p90Ms = percentile(verifyDurations, 0.9);
    summary.verify.maxMs = Math.round(verifyDurations[verifyDurations.length - 1]);
  }
  if (executeDurations.length > 0) {
    executeDurations.sort((a, b) => a - b);
    summary.execute.p50Ms = percentile(executeDurations, 0.5);
  }
  if (executeSpeedups.length > 0) {
    summary.execute.avgSpeedupX = Number((executeSpeedups.reduce((a, b) => a + b, 0) / executeSpeedups.length).toFixed(2));
  }
  if (sliceLandDurations.length > 0) {
    sliceLandDurations.sort((a, b) => a - b);
    summary.slices.landP50Ms = percentile(sliceLandDurations, 0.5);
  }
  if (mutationScores.length > 0) {
    summary.oracle.mutationRuns = mutationScores.length;
    summary.oracle.mutationScoreAvg = Number((mutationScores.reduce((a, b) => a + b, 0) / mutationScores.length).toFixed(1));
  }

  summary.northStar = {
    tier2PassRate: rate(summary.verify.pass + summary.verify.reviewRequired, summary.verify.total),
    workerFirstPassRate: rate(summary.workerCheck.pass, summary.workerCheck.total),
    mergePassRate: rate(summary.mergeTask.pass, summary.mergeTask.total),
    tier3HandoffRate: rate(summary.freezeCheck.handoff, freezeFullTotal),
    reviewBlockerRate: rate(summary.reviews.blocked, summary.reviews.total),
    humanAcceptRate: rate(summary.reviews.humanAccept, summary.reviews.total),
  };

  if (summary.reviews.total >= 5 && summary.northStar.humanAcceptRate >= 35) {
    summary.calibrationWarnings.push(`high_human_accept_rate: ${summary.northStar.humanAcceptRate}% (${summary.reviews.humanAccept}/${summary.reviews.total}) — review blocker calibration recommended`);
  }
  const dirtyFails = reasonCounts.get('dirty_worktree') || 0;
  if (summary.verify.fail >= 5 && rate(dirtyFails, summary.verify.fail) >= 25) {
    summary.calibrationWarnings.push(`high_dirty_worktree_fail_rate: ${rate(dirtyFails, summary.verify.fail)}% (${dirtyFails}/${summary.verify.fail} verify fails)`);
  }
  if (summary.totalEvents >= 10 && rate(unknownRepoCount, summary.totalEvents) >= 30) {
    summary.calibrationWarnings.push(`high_unknown_repo_rate: ${rate(unknownRepoCount, summary.totalEvents)}% (${unknownRepoCount}/${summary.totalEvents} events missing repo)`);
  }
  if (windowDays >= 30 && summary.totalEvents > 0) summary.pruneCandidates = MONITORED_RULES.filter((code) => !reasonCounts.has(code));
  summary.topReasonCodes = [...reasonCounts.entries()].map(([code, count]) => ({ code, count })).sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  return summary;
}
