// Delivery-anchored 1+1 independent review budget ledger & rapid-crash failover detector (ADR-0012 / ADR-0013).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodePaseoDir, realOr, readJsonObject, withDirLock, REVIEW_TITLE_RE } from './hook-core.mjs';
import { readReviewLedger } from './review-record.mjs';

const REVIEW_BUDGET_WINDOW_MS = 2 * 60 * 60 * 1000;
const RAPID_FAIL_MS = 90 * 1000;
const RAPID_FAIL_LOOKBACK_MS = 15 * 60 * 1000;
const RAPID_CRASH_REASON_RE = /(?:error|fail|failed|crash|timeout|timed_out|aborted|cancelled|canceled|killed|rate_limit|429|50[0234]|disconnected|exited)/i;
const ABORT_STATUS_SET = new Set(['error', 'failed', 'cancelled', 'canceled', 'aborted', 'killed', 'timeout', 'timed_out']);
const VERDICT_OUTPUT_RE = /\b(?:PASS|BLOCKED|INCOMPLETE)\b/;
const DOA_CRASH_MS = 5_000;

export function reviewPhaseOf(input) {
  const title = typeof input?.title === 'string' ? input.title : '';
  return /\bR0\b/i.test(title) ? 'r0' : (/\bFINAL\b/i.test(title) ? 'final' : 'tier2');
}

function parseCreatedAgentInfo(resultText) {
  if (!resultText) return {};
  try {
    const p = JSON.parse(resultText);
    if (p && typeof p === 'object') {
      const agentId = typeof p.agentId === 'string' ? p.agentId : (typeof p.id === 'string' ? p.id : null);
      const agentCwd = typeof p.cwd === 'string' ? p.cwd : null;
      return { ...(agentId ? { agentId } : {}), ...(agentCwd ? { agentCwd } : {}) };
    }
  } catch {}
  const idM = resultText.match(/"agentId"\s*:\s*"([^"]+)"/);
  const cwdM = resultText.match(/"cwd"\s*:\s*"([^"]+)"/);
  return { ...(idM ? { agentId: idM[1] } : {}), ...(cwdM ? { agentCwd: cwdM[1] } : {}) };
}

function reconcileTranscriptCreateAgent(history, transcriptCalls) {
  if (!history.length || !Array.isArray(transcriptCalls) || !transcriptCalls.length) return history;
  const createCalls = transcriptCalls.filter((c) => c.name === 'mcp__paseo__create_agent' && c.result !== undefined);
  if (!createCalls.length) return history;
  const claimedIds = new Set(history.map((e) => e.toolUseId).filter(Boolean));
  return history.map((entry) => {
    if (entry.outcome === 'failed_dispatch' || entry.outcome === 'failed_rapid' || (entry.outcome === 'active' && entry.agentId)) return entry;
    let call = entry.toolUseId ? createCalls.find((c) => c.id === entry.toolUseId) : null;
    if (!call && !entry.toolUseId) {
      const cands = createCalls.filter((c) => (!c.id || !claimedIds.has(c.id)) && (!c.ts || Math.abs(c.ts - entry.ts) <= 30_000));
      call = cands.find((c) => entry.title && c.rawTitle === entry.title) || cands[0] || null;
    }
    if (!call) return entry;
    if (call.id) claimedIds.add(call.id);
    const toolUseId = entry.toolUseId || call.id || undefined;
    return call.result === true
      ? { ...entry, ...(toolUseId ? { toolUseId } : {}), outcome: 'failed_dispatch' }
      : { ...entry, ...(toolUseId ? { toolUseId } : {}), outcome: 'active', ...parseCreatedAgentInfo(call.resultText) };
  });
}

const isReviewerMeta = (meta) => String(meta?.labels?.['pipeline.role'] || '').trim().toLowerCase() === 'anchasi'
  || REVIEW_TITLE_RE.test(String(meta?.title || '').trim());

function isCorrelatedAbortedReviewerFailure(meta, entry, ledgerEntries = []) {
  const pm = `${meta?.provider || ''}/${meta?.model || meta?.config?.model || meta?.config?.modelId || ''}`.toLowerCase();
  if (!pm || pm !== String(entry.provider || '').toLowerCase() || (entry.agentId && meta?.id && meta.id !== entry.agentId)) return null;
  const status = String(meta?.lastStatus || '').toLowerCase();
  const isErr = status === 'error' || status === 'failed';
  const isAbortStatus = ABORT_STATUS_SET.has(status);
  if (!isErr && !isAbortStatus && status !== 'closed') return null;
  const [created, lastAct] = [Date.parse(meta?.createdAt || 0), Date.parse(meta?.lastActivityAt || 0)];
  if (!created || !isReviewerMeta(meta)) return null;
  const metaTitle = String(meta?.title || '').trim();
  if (entry.phase && reviewPhaseOf({ title: metaTitle }) !== entry.phase) return null;
  const matchesEntry = (entry.agentId && meta?.id === entry.agentId)
    || (created >= entry.ts - 5_000 && created <= entry.ts + 30_000)
    || (Boolean(entry.title && metaTitle === entry.title) && Math.abs(created - entry.ts) <= REVIEW_BUDGET_WINDOW_MS);
  if (!matchesEntry) return null;

  const isRapid = Number.isFinite(lastAct) && lastAct >= created && (lastAct - created) <= RAPID_FAIL_MS;
  const hasErr = isErr || Boolean(meta?.error || meta?.lastError || (typeof meta?.exitCode === 'number' && meta.exitCode !== 0)) || RAPID_CRASH_REASON_RE.test(String(meta?.attentionReason || ''));
  const isDoa = Number.isFinite(lastAct) && lastAct >= created && (lastAct - created) <= DOA_CRASH_MS
    && String(meta?.attentionReason || '').toLowerCase() !== 'completed' && !meta?.lastResult && !meta?.summary;
  if (isRapid && (hasErr || isDoa)) return 'failed_rapid';

  // Failover cancellation/timeout after >90s without producing a verdict must not consume the 1+1 budget.
  const hasCompleted = String(meta?.attentionReason || '').toLowerCase() === 'completed';
  const outputText = `${meta?.lastResult || ''}\n${meta?.summary || ''}`;
  const hasVerdictOutput = VERDICT_OUTPUT_RE.test(outputText)
    || ledgerEntries.some((e) => e?.reviewer && meta?.id && e.reviewer === meta.id);
  if (!hasCompleted && !hasVerdictOutput && (isAbortStatus || (status === 'closed' && hasErr))) return 'failed_aborted';
  return null;
}

function loadAgentMetasAcrossDirs(candidateDirs, paseoHomeFn, cutoffMs = 0) {
  const metas = [];
  const seen = new Set();
  for (const dirPath of candidateDirs) {
    if (!dirPath) continue;
    const dir = path.join(paseoHomeFn(), 'agents', encodePaseoDir(dirPath));
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(dir, name);
      if (cutoffMs > 0) {
        try { if (fs.statSync(full).mtimeMs < cutoffMs) continue; } catch { continue; }
      }
      const meta = readJsonObject(full);
      if (!meta) continue;
      const id = meta.id || name.slice(0, -5);
      if (!seen.has(id)) { seen.add(id); metas.push({ id, meta }); }
    }
  }
  return metas;
}

function latestPassedReviewTs(gitDirs, phase, branch) {
  const targetBranch = branch || 'detached';
  let latest = 0;
  for (const e of readReviewLedger(gitDirs)) {
    if (String(e.mode || '').toLowerCase() !== phase || (e.branch || 'detached') !== targetBranch) continue;
    const v = String(e.verdict || '').toUpperCase();
    if ((v === 'PASS' || v === 'HUMAN_ACCEPT') && typeof e.ts === 'number' && e.ts > latest) latest = e.ts;
  }
  return latest;
}

export function checkAndTrackReviewBudget({
  targetDir, branch, phase, provider, title = '', toolUseId = null, baseSha = '',
  transcriptCalls = [], gitDirs = [], primaryDir = null, realOrResolved = realOr, paseoHomeFn,
  cacheDirPath, now = Date.now(),
}) {
  if (process.env.PIPELINE_REVIEW_BUDGET_GUARD === 'off' || !targetDir) return { denied: null, failoverHint: null };
  const hash = crypto.createHash('sha1').update(`${targetDir}\0${branch || 'detached'}\0${phase}`).digest('hex').slice(0, 12);
  const statePath = path.join(cacheDirPath, `tg-rev-${hash}.json`);
  const res = withDirLock(path.join(cacheDirPath, `tg-rev-${hash}.lock`), () => {
    const ledgerEntries = readReviewLedger(gitDirs);
    const activeWindowStart = Math.max(now - REVIEW_BUDGET_WINDOW_MS, latestPassedReviewTs(gitDirs, phase, branch));
    const parsed = readJsonObject(statePath);
    const baseAdvanced = Boolean(baseSha && parsed?.baseSha && parsed.baseSha !== baseSha);
    let history = !baseAdvanced && Array.isArray(parsed?.dispatches)
      ? parsed.dispatches.filter((d) => typeof d?.ts === 'number' && d.ts > activeWindowStart && now - d.ts <= REVIEW_BUDGET_WINDOW_MS)
      : [];
    history = reconcileTranscriptCreateAgent(history, transcriptCalls);
    const candidateDirs = [...new Set([targetDir, primaryDir, ...history.map((e) => e.agentCwd)].filter(Boolean).map((d) => realOrResolved(d)))];
    const metas = history.length && candidateDirs.length ? loadAgentMetasAcrossDirs(candidateDirs, paseoHomeFn, Math.max(0, activeWindowStart - 60_000)) : [];
    const claimed = new Set(history.map((e) => e.failedAgentId).filter(Boolean));
    history = history.map((entry) => {
      if (entry.outcome === 'failed_rapid' || entry.outcome === 'failed_aborted' || entry.outcome === 'failed_dispatch') return entry;
      let outcome = null;
      const hit = metas.find(({ id, meta }) => !claimed.has(id) && (outcome = isCorrelatedAbortedReviewerFailure(meta, entry, ledgerEntries)));
      if (!hit || !outcome) return entry;
      claimed.add(hit.id);
      return { ...entry, outcome, failedAgentId: hit.id };
    });

    const rapidRecent = history.filter((d) => d.outcome === 'failed_rapid' && String(d.provider || '').toLowerCase() === String(provider || '').toLowerCase() && (now - d.ts) <= RAPID_FAIL_LOOKBACK_MS).length;
    const failoverHint = rapidRecent >= 2
      ? `[tool-guard] Detected ${rapidRecent} rapid ${provider} reviewer failures (<90s) in the last 15m on this workspace. Consider heterogeneous fallback (e.g., antigravity/gemini-4-neon-high) instead of retrying the same failing backend.`
      : null;

    const chargeable = history.filter((d) => d.outcome !== 'failed_rapid' && d.outcome !== 'failed_aborted' && d.outcome !== 'failed_dispatch');
    if (chargeable.length >= 2) {
      try { fs.writeFileSync(statePath, JSON.stringify({ targetDir, branch, phase, ...(baseSha ? { baseSha } : {}), dispatches: history })); } catch {}
      const reusableId = [...chargeable].reverse().find((d) => typeof d.agentId === 'string' && d.agentId)?.agentId
        || metas.filter(({ meta }) => isReviewerMeta(meta) && (!phase || reviewPhaseOf({ title: String(meta?.title || '').trim() }) === phase) && !['error', 'failed'].includes(String(meta?.lastStatus || '').toLowerCase()) && Date.parse(meta?.createdAt || 0) > activeWindowStart)
          .sort((a, b) => Date.parse(b.meta?.createdAt || 0) - Date.parse(a.meta?.createdAt || 0))[0]?.id || null;
      const reuseHint = reusableId
        ? `Reuse existing reviewer \`${reusableId}\` via \`send_agent_prompt\` for a delta check (or \`list_agents\` to inspect active reviewers), or escalate unresolved blockers to the user (Accept / Terminate) instead of spawning a 3rd fresh reviewer.`
        : 'Locate and reuse an existing reviewer via `list_agents` + `send_agent_prompt` for a delta check, or escalate unresolved blockers to the user (Accept / Terminate) instead of spawning a 3rd fresh reviewer.';
      return { denied: `1+1 per-delivery review budget reached (${chargeable.length} ${phase} reviewer dispatches on ${branch || targetDir} within 2h). ${reuseHint}`, failoverHint };
    }
    const nextHistory = [...history, { ts: now, provider, phase, title: String(title || '').slice(0, 60), outcome: 'pending', ...(toolUseId ? { toolUseId } : {}) }];
    try {
      const tmp = `${statePath}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ targetDir, branch, phase, ...(baseSha ? { baseSha } : {}), dispatches: nextHistory }));
      fs.renameSync(tmp, statePath);
    } catch {}
    return { denied: null, failoverHint };
  });
  return res.acquired ? res.value : {
    denied: '[tool-guard] Could not acquire review-budget lock (concurrent reviewer dispatch in flight). Retry after the active dispatch completes.',
    failoverHint: null, lockFailed: true,
  };
}
