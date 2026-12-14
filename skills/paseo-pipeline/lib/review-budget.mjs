// Delivery-anchored 1+1 independent review budget ledger & rapid-crash failover detector (ADR-0012 / ADR-0013).
// Anchored to targetDir + branch + phase + merge-base (plus latest PASS/HUMAN_ACCEPT timestamp),
// so sequential slices on the same worktree reset cleanly after landing while unpassed deliveries remain capped at 1+1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { encodePaseoDir, realOr, withDirLock } from './hook-core.mjs';

const REVIEW_BUDGET_WINDOW_MS = 2 * 60 * 60 * 1000;
const RAPID_FAIL_MS = 90 * 1000;
const RAPID_FAIL_LOOKBACK_MS = 15 * 60 * 1000;
const RAPID_CRASH_REASON_RE = /(?:error|fail|failed|crash|timeout|timed_out|aborted|killed|rate_limit|429|50[0234]|disconnected|exited)/i;
const DOA_CRASH_MS = 5_000;

export function reviewPhaseOf(input) {
  const title = typeof input?.title === 'string' ? input.title : '';
  if (/\bR0\b/i.test(title)) return 'r0';
  if (/\bFINAL\b/i.test(title)) return 'final';
  return 'tier2';
}

function withBudgetLock(lockDir, fn) {
  const res = withDirLock(lockDir, fn);
  if (!res.acquired) {
    return {
      denied: '[tool-guard] Could not acquire review-budget lock (concurrent reviewer dispatch in flight). Retry after the active dispatch completes.',
      failoverHint: null,
      lockFailed: true,
    };
  }
  return res.value;
}

function parseCreatedAgentInfo(resultText) {
  if (!resultText) return {};
  try {
    const parsed = JSON.parse(resultText);
    if (parsed && typeof parsed === 'object') {
      const agentId = typeof parsed.agentId === 'string' ? parsed.agentId : (typeof parsed.id === 'string' ? parsed.id : null);
      const agentCwd = typeof parsed.cwd === 'string' ? parsed.cwd : null;
      return { ...(agentId ? { agentId } : {}), ...(agentCwd ? { agentCwd } : {}) };
    }
  } catch {}
  const idMatch = resultText.match(/"agentId"\s*:\s*"([^"]+)"/);
  const cwdMatch = resultText.match(/"cwd"\s*:\s*"([^"]+)"/);
  return {
    ...(idMatch ? { agentId: idMatch[1] } : {}),
    ...(cwdMatch ? { agentCwd: cwdMatch[1] } : {}),
  };
}

/** Reconcile prior pending dispatches against transcript tool_result errors and returned agentIds. */
function reconcileTranscriptCreateAgent(history, transcriptCalls) {
  if (!history.length || !Array.isArray(transcriptCalls) || !transcriptCalls.length) return history;
  const createCalls = transcriptCalls.filter((c) => c.name === 'mcp__paseo__create_agent' && c.result !== undefined);
  if (!createCalls.length) return history;
  const claimedIds = new Set(history.map((e) => e.toolUseId).filter(Boolean));
  return history.map((entry) => {
    if (entry.outcome === 'failed_dispatch' || entry.outcome === 'failed_rapid') return entry;
    if (entry.outcome === 'active' && entry.agentId) return entry;
    let call = entry.toolUseId ? createCalls.find((c) => c.id === entry.toolUseId) : null;
    if (!call && !entry.toolUseId) {
      const candidates = createCalls.filter((c) => (!c.id || !claimedIds.has(c.id)) && (!c.ts || Math.abs(c.ts - entry.ts) <= 30_000));
      call = candidates.find((c) => entry.title && c.rawTitle === entry.title) || candidates[0] || null;
    }
    if (!call) return entry;
    if (call.id) claimedIds.add(call.id);
    const toolUseId = entry.toolUseId || call.id || undefined;
    if (call.result === true) {
      return { ...entry, ...(toolUseId ? { toolUseId } : {}), outcome: 'failed_dispatch' };
    }
    const info = parseCreatedAgentInfo(call.resultText);
    return { ...entry, ...(toolUseId ? { toolUseId } : {}), outcome: 'active', ...info };
  });
}

function isReviewerMeta(meta) {
  const roleLabel = String(meta?.labels?.['pipeline.role'] || '').trim().toLowerCase();
  const metaTitle = String(meta?.title || '').trim();
  return roleLabel === 'anchasi'
    || /(?:review|audit|tier2|r0|final|审查|评审|复审|复核|签注|按察)/i.test(metaTitle);
}

function isCorrelatedRapidReviewerFailure(meta, entry) {
  const pm = `${meta?.provider || ''}/${meta?.model || meta?.config?.model || meta?.config?.modelId || ''}`.toLowerCase();
  if (!pm || pm !== String(entry.provider || '').toLowerCase()) return false;
  if (entry.agentId && meta?.id && meta.id !== entry.agentId) return false;
  const status = String(meta?.lastStatus || '').toLowerCase();
  const isErrorStatus = status === 'error' || status === 'failed';
  if (!isErrorStatus && status !== 'closed') return false;
  const created = Date.parse(meta?.createdAt || 0);
  const lastAct = Date.parse(meta?.lastActivityAt || 0);
  if (!created || lastAct < created || (lastAct - created) > RAPID_FAIL_MS) return false;
  if (!isReviewerMeta(meta)) return false;
  const metaTitle = String(meta?.title || '').trim();
  if (entry.phase && reviewPhaseOf({ title: metaTitle }) !== entry.phase) return false;
  const hasExplicitFailure = isErrorStatus
    || Boolean(meta?.error || meta?.lastError || (typeof meta?.exitCode === 'number' && meta.exitCode !== 0))
    || RAPID_CRASH_REASON_RE.test(String(meta?.attentionReason || ''));
  const isDeadOnArrival = (lastAct - created) <= DOA_CRASH_MS
    && String(meta?.attentionReason || '').toLowerCase() !== 'completed'
    && !meta?.lastResult && !meta?.summary;
  if (!hasExplicitFailure && !isDeadOnArrival) return false;
  if (entry.agentId && meta?.id === entry.agentId) return true;
  const withinDispatchWindow = created >= (entry.ts - 5_000) && created <= (entry.ts + 30_000);
  const sameTitle = Boolean(entry.title && metaTitle && metaTitle === entry.title);
  return withinDispatchWindow || (sameTitle && Math.abs(created - entry.ts) <= REVIEW_BUDGET_WINDOW_MS);
}

function loadAgentMetasAcrossDirs(candidateDirs, paseoHomeFn) {
  const metas = [];
  const seenIds = new Set();
  for (const dirPath of candidateDirs) {
    if (!dirPath) continue;
    const dir = path.join(paseoHomeFn(), 'agents', encodePaseoDir(dirPath));
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (!meta || typeof meta !== 'object') continue;
        const id = meta.id || name.replace(/\.json$/, '');
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        metas.push({ id, meta });
      } catch {}
    }
  }
  return metas;
}

function reconcileRapidReviewerFailures(history, candidateDirs, paseoHomeFn) {
  if (!candidateDirs.length || !history.length) return { history, metas: [] };
  const metas = loadAgentMetasAcrossDirs(candidateDirs, paseoHomeFn);
  if (!metas.length) return { history, metas };
  const claimedIds = new Set(history.map((e) => e.failedAgentId).filter(Boolean));
  const reconciled = history.map((entry) => {
    if (entry.outcome === 'failed_rapid' || entry.outcome === 'failed_dispatch') return entry;
    const hit = metas.find(({ id, meta }) => !claimedIds.has(id) && isCorrelatedRapidReviewerFailure(meta, entry));
    if (!hit) return entry;
    claimedIds.add(hit.id);
    return { ...entry, outcome: 'failed_rapid', failedAgentId: hit.id };
  });
  return { history: reconciled, metas };
}

function latestPassedReviewTs(gitDirs, phase, branch) {
  if (!Array.isArray(gitDirs) || !gitDirs.length) return 0;
  const targetBranch = branch || 'detached';
  let latest = 0;
  for (const dir of gitDirs) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, 'paseo-reviews.jsonl'), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (!e || typeof e !== 'object') continue;
        if (String(e.mode || '').toLowerCase() !== phase) continue;
        if ((e.branch || 'detached') !== targetBranch) continue;
        const v = String(e.verdict || '').toUpperCase();
        if ((v === 'PASS' || v === 'HUMAN_ACCEPT') && typeof e.ts === 'number' && e.ts > latest) {
          latest = e.ts;
        }
      } catch {}
    }
  }
  return latest;
}

function findReusableReviewerId(chargeable, metas, activeWindowStart, phase) {
  const fromHistory = [...chargeable].reverse().find((d) => typeof d.agentId === 'string' && d.agentId)?.agentId;
  if (fromHistory) return fromHistory;
  const candidates = metas
    .filter(({ meta }) => {
      if (!isReviewerMeta(meta)) return false;
      const metaTitle = String(meta?.title || '').trim();
      if (phase && reviewPhaseOf({ title: metaTitle }) !== phase) return false;
      const status = String(meta?.lastStatus || '').toLowerCase();
      if (status === 'error' || status === 'failed') return false;
      const created = Date.parse(meta?.createdAt || 0);
      return created > activeWindowStart;
    })
    .sort((a, b) => Date.parse(b.meta?.createdAt || 0) - Date.parse(a.meta?.createdAt || 0));
  return candidates[0]?.id || null;
}

export function checkAndTrackReviewBudget({
  targetDir, branch, phase, provider, title = '', toolUseId = null, baseSha = '',
  transcriptCalls = [], gitDirs = [], primaryDir = null, realOrResolved = realOr, paseoHomeFn,
  cacheDirPath, now = Date.now(),
}) {
  if (process.env.PIPELINE_REVIEW_BUDGET_GUARD === 'off' || !targetDir) return { denied: null, failoverHint: null };
  const scopeKey = `${targetDir}\0${branch || 'detached'}\0${phase}`;
  const hash = crypto.createHash('sha1').update(scopeKey).digest('hex').slice(0, 12);
  const statePath = path.join(cacheDirPath, `tg-rev-${hash}.json`);
  const lockDir = path.join(cacheDirPath, `tg-rev-${hash}.lock`);
  return withBudgetLock(lockDir, () => {
    const passedTs = latestPassedReviewTs(gitDirs, phase, branch);
    const activeWindowStart = Math.max(now - REVIEW_BUDGET_WINDOW_MS, passedTs);
    let history = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      const baseAdvanced = Boolean(baseSha && parsed?.baseSha && parsed.baseSha !== baseSha);
      if (!baseAdvanced && Array.isArray(parsed?.dispatches)) {
        history = parsed.dispatches.filter((d) => typeof d?.ts === 'number' && d.ts > activeWindowStart && now - d.ts <= REVIEW_BUDGET_WINDOW_MS);
      }
    } catch {}
    history = reconcileTranscriptCreateAgent(history, transcriptCalls);
    const candidateDirs = [...new Set([targetDir, primaryDir, ...history.map((e) => e.agentCwd)].filter(Boolean).map((d) => realOrResolved(d)))];
    const { history: rapidReconciled, metas } = reconcileRapidReviewerFailures(history, candidateDirs, paseoHomeFn);
    history = rapidReconciled;
    const rapidRecent = history.filter((d) => d.outcome === 'failed_rapid'
      && String(d.provider || '').toLowerCase() === String(provider || '').toLowerCase()
      && (now - d.ts) <= RAPID_FAIL_LOOKBACK_MS).length;
    const failoverHint = rapidRecent >= 2
      ? `[tool-guard] Detected ${rapidRecent} rapid ${provider} reviewer failures (<90s) in the last 15m on this workspace. Consider heterogeneous fallback (e.g., antigravity/gemini-4-neon-high) instead of retrying the same failing backend.`
      : null;
    const chargeable = history.filter((d) => d.outcome !== 'failed_rapid' && d.outcome !== 'failed_dispatch');
    if (chargeable.length >= 2) {
      try {
        fs.writeFileSync(statePath, JSON.stringify({ targetDir, branch, phase, ...(baseSha ? { baseSha } : {}), dispatches: history }));
      } catch {}
      const reusableId = findReusableReviewerId(chargeable, metas, activeWindowStart, phase);
      const reuseHint = reusableId
        ? `Reuse existing reviewer \`${reusableId}\` via \`send_agent_prompt\` for a delta check (or \`list_agents\` to inspect active reviewers), or escalate unresolved blockers to the user (Accept / Terminate) instead of spawning a 3rd fresh reviewer.`
        : 'Locate and reuse an existing reviewer via `list_agents` + `send_agent_prompt` for a delta check, or escalate unresolved blockers to the user (Accept / Terminate) instead of spawning a 3rd fresh reviewer.';
      return {
        denied: [
          `1+1 per-delivery review budget reached (${chargeable.length} ${phase} reviewer dispatches on ${branch || targetDir} within 2h).`,
          reuseHint,
        ].join(' '),
        failoverHint,
      };
    }
    const nextHistory = [
      ...history,
      {
        ts: now,
        provider,
        phase,
        title: String(title || '').slice(0, 60),
        outcome: 'pending',
        ...(toolUseId ? { toolUseId } : {}),
      },
    ];
    try {
      const tmpFile = `${statePath}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify({ targetDir, branch, phase, ...(baseSha ? { baseSha } : {}), dispatches: nextHistory }));
      fs.renameSync(tmpFile, statePath);
    } catch {}
    return { denied: null, failoverHint };
  });
}
