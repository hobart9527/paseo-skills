// Shared structured review verdict recorder & reader for Tier 1, Tier 2, R0, and FINAL gates (ADR-0004).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runGit, gitDirOf, commonGitDir, resolveCommit, diffNamesZ, repoTopLevel } from './git.mjs';
import { withDirLock } from './hook-core.mjs';
import { recordEvent } from './telemetry.mjs';

export const REVIEW_MODES = ['r0', 'final', 'tier2', 'tier1'];
export const REVIEW_VERDICTS = ['PASS', 'BLOCKED', 'INCOMPLETE', 'HUMAN_ACCEPT'];

function appendUniqueLine(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let prefix = '';
  try {
    const st = fs.statSync(filePath);
    if (st.size > 0) {
      const fd = fs.openSync(filePath, 'r');
      try {
        const buf = Buffer.alloc(1);
        fs.readSync(fd, buf, 0, 1, st.size - 1);
        if (buf[0] !== 0x0a) prefix = '\n';
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {}
  fs.appendFileSync(filePath, `${prefix}${line}\n`, 'utf8');
}

function readLedgerEntries(root) {
  const files = [...new Set([commonGitDir(root), gitDirOf(root)].filter(Boolean).map((d) => path.join(d, 'paseo-reviews.jsonl')))];
  const entries = [];
  const seen = new Set();
  for (const file of files) {
    let raw;
    try { raw = fs.readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (!e || typeof e !== 'object') continue;
        const key = `${e.ts ?? ''}\0${e.mode ?? ''}\0${e.verdict ?? ''}\0${e.sha ?? ''}\0${e.reviewer ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push(e);
      } catch {}
    }
  }
  entries.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  return entries;
}

function countActiveBlockedInLedger(entries, mode, branch) {
  const targetBranch = branch || 'detached';
  let blocked = 0;
  for (const e of entries) {
    if (e.mode !== mode) continue;
    const entryBranch = e.branch || 'detached';
    if (entryBranch !== targetBranch) continue;
    const v = String(e.verdict || '').toUpperCase();
    if (v === 'PASS' || v === 'HUMAN_ACCEPT') blocked = 0;
    else if (v === 'BLOCKED') blocked += 1;
  }
  return blocked;
}

function formatSignoffLine(mode, verdict, reviewer, fullSha, reason) {
  const upper = mode.toUpperCase();
  const cleanReason = reason ? String(reason).trim().replace(/\r?\n+/g, ' ') : '';
  if (verdict === 'PASS') return `${upper}: pass(${reviewer}@${fullSha})`;
  if (verdict === 'HUMAN_ACCEPT') return `${upper}: human-accept(@${fullSha})`;
  return `${upper}: ${verdict.toLowerCase()}(${reviewer}@${fullSha})${cleanReason ? ` — ${cleanReason}` : ''}`;
}

export function recordReview({
  cwd = process.cwd(), mode, verdict, reviewer = '', sha = 'HEAD', changeDir = null, reason = '', writeReviewMd = false,
} = {}) {
    const rawMode = String(mode || '').trim().toLowerCase();
  const normalizedVerdict = String(verdict || '').trim().toUpperCase();
  if (!REVIEW_MODES.includes(rawMode)) throw new Error(`--mode must be one of ${REVIEW_MODES.join(', ')}, got "${mode || ''}"`);
  if (!REVIEW_VERDICTS.includes(normalizedVerdict)) throw new Error(`--verdict must be one of ${REVIEW_VERDICTS.join(', ')}, got "${verdict || ''}"`);
  const cleanReviewer = String(reviewer || '').trim();
  if (normalizedVerdict !== 'HUMAN_ACCEPT' && !cleanReviewer) throw new Error(`--reviewer is required for verdict ${normalizedVerdict}`);
  const root = path.resolve(cwd);
  const fullSha = resolveCommit(root, sha || 'HEAD');
  if (!fullSha) throw new Error(`invalid commit reference "${sha || 'HEAD'}" in ${root}`);
  const branchRes = runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : null;

  const resolvedChangeDir = changeDir ? path.resolve(root, changeDir) : null;
  const isBoundedMode = rawMode === 'r0' || rawMode === 'final';
  if (isBoundedMode && !resolvedChangeDir) throw new Error(`--change-dir is required for mode ${rawMode}`);
  if (resolvedChangeDir && !fs.existsSync(resolvedChangeDir)) throw new Error(`missing change directory: ${resolvedChangeDir}`);

  const targets = [];
  const line = formatSignoffLine(rawMode, normalizedVerdict, cleanReviewer || 'human', fullSha, reason);
  let existingBlocked = 0;

  if (isBoundedMode) {
    const reviewFile = path.join(resolvedChangeDir, 'review.md');
    const lockBase = commonGitDir(root) || gitDirOf(root) || os.tmpdir();
    const lockPath = path.join(lockBase, `paseo-review-${crypto.createHash('sha1').update(resolvedChangeDir).digest('hex').slice(0, 12)}.lock`);
    const lockRes = withDirLock(lockPath, () => {
      let existingText = '';
      try { existingText = fs.readFileSync(reviewFile, 'utf8'); } catch {}
      const upper = rawMode.toUpperCase();
      existingBlocked = (existingText.match(new RegExp(`^${upper}:\\s*blocked\\(`, 'gim')) || []).length;
      if (existingBlocked >= 2 && normalizedVerdict !== 'HUMAN_ACCEPT') {
        throw new Error(`${upper} review 1+1 budget (max 2 rounds) is exhausted (${existingBlocked} prior BLOCKED rounds in review.md). Escalate unresolved items verbatim to the human for --verdict HUMAN_ACCEPT or Terminate (see templates/approvals.md).`);
      }
      appendUniqueLine(reviewFile, line);
      targets.push(reviewFile);
      if (normalizedVerdict === 'HUMAN_ACCEPT' && reason && String(reason).trim()) {
        const runLogFile = path.join(resolvedChangeDir, 'run-log.md');
        appendUniqueLine(runLogFile, `Approval: ${rawMode.toUpperCase()} residual risk accepted for ${fullSha} — ${String(reason).trim().replace(/\r?\n+/g, ' ')}`);
        targets.push(runLogFile);
      }
    });
    if (!lockRes.acquired) throw new Error('Could not acquire review lock (concurrent record-review in flight); retry.');
  } else if (rawMode === 'tier2' || rawMode === 'tier1') {
    const ledgerDir = commonGitDir(root) || gitDirOf(root);
    if (!ledgerDir) throw new Error(`not a git repository: ${root}`);
    const lockPath = path.join(ledgerDir, 'paseo-reviews.lock');
    const lockRes = withDirLock(lockPath, () => {
      const ledgerEntries = readLedgerEntries(root);
      existingBlocked = countActiveBlockedInLedger(ledgerEntries, rawMode, branch);
      if (existingBlocked >= 2 && normalizedVerdict !== 'HUMAN_ACCEPT') {
        const upper = rawMode.toUpperCase();
        throw new Error(`${upper} review 1+1 budget (max 2 rounds) is exhausted (${existingBlocked} prior BLOCKED rounds in paseo-reviews.jsonl on ${branch || 'detached'}). Escalate unresolved items verbatim to the human for --verdict HUMAN_ACCEPT or fix/abort.`);
      }
      const ledger = path.join(ledgerDir, 'paseo-reviews.jsonl');
      appendUniqueLine(ledger, JSON.stringify({
        ts: Date.now(), mode: rawMode, verdict: normalizedVerdict, reviewer: cleanReviewer || 'human', sha: fullSha,
        ...(branch ? { branch } : {}), ...(reason && String(reason).trim() ? { reason: String(reason).trim().slice(0, 240) } : {}),
      }));
      targets.push(ledger);
      if (resolvedChangeDir && writeReviewMd) {
        const reviewFile = path.join(resolvedChangeDir, 'review.md');
        appendUniqueLine(reviewFile, line);
        targets.push(reviewFile);
      }
    });
    if (!lockRes.acquired) throw new Error('Could not acquire review ledger lock (concurrent record-review in flight); retry.');
  }

  recordEvent('review_verdict', {
    tier: rawMode === 'tier1' ? '1' : rawMode === 'tier2' ? '2' : '3',
    verdict: normalizedVerdict.toLowerCase(),
    role: rawMode,
  }, { cwd: root });

  const blockedRounds = existingBlocked + (normalizedVerdict === 'BLOCKED' ? 1 : 0);
  return {
    ok: true, mode: rawMode, verdict: normalizedVerdict, reviewer: cleanReviewer || 'human', sha: fullSha,
    ...(branch ? { branch } : {}), line, targets, blockedRounds, budgetExhausted: blockedRounds >= 2,
  };
}

function shaMatches(recordedSha, targetSha) {
  const a = String(recordedSha || '').trim().toLowerCase();
  const b = String(targetSha || '').trim().toLowerCase();
  if (!a || !b) return false;
  return a === b || (a.length >= 7 && b.startsWith(a)) || (b.length >= 7 && a.startsWith(b));
}

export function isSignoffOnlyDescendant(root, recordedSha, targetFullSha, changeName = null) {
  if (!recordedSha || !targetFullSha) return false;
  if (!/^[a-f0-9]{40,64}$/i.test(recordedSha) || !/^[a-f0-9]{40,64}$/i.test(targetFullSha)) return false;
  if (recordedSha.toLowerCase() === targetFullSha.toLowerCase()) return false;
  if (runGit(root, ['merge-base', '--is-ancestor', recordedSha, targetFullSha]).status !== 0) return false;
  const files = diffNamesZ(root, [recordedSha, targetFullSha]);
  if (!files.length) return false;
  const escaped = changeName ? changeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[^/]+';
  const signoffOnly = new RegExp(`^openspec/changes/(?:archive/\\d{4}-\\d{2}-\\d{2}-)?${escaped}/(?:review\\.md|rulings\\.md|run-log\\.md|evidence/.*)$`);
  return files.every((file) => signoffOnly.test(file.replace(/\\/g, '/')));
}

export function findReviewSignoff({ cwd = process.cwd(), changeDir = null, sha, ref = null, mode = 'tier2' } = {}) {
  const targetInput = sha || ref;
  if (!targetInput) return null;
  const root = path.resolve(cwd);
  const resolvedTargetSha = resolveCommit(root, targetInput);
  const targetSha = resolvedTargetSha || String(targetInput).trim();
  const targetMode = String(mode || 'tier2').trim().toLowerCase();
  const exactMatches = [];
  const ancestorMatches = [];
  const changeName = changeDir ? path.basename(path.resolve(root, changeDir)) : null;

  const pushRecord = (record, entrySha, resolvedEntrySha) => {
    const exact = shaMatches(resolvedEntrySha || entrySha, targetSha);
    const ancestor = !exact && Boolean(resolvedTargetSha && resolvedEntrySha)
      && isSignoffOnlyDescendant(root, resolvedEntrySha, resolvedTargetSha, changeName);
    if (exact) exactMatches.push(record);
    else if (ancestor) ancestorMatches.push(record);
  };

  // Read untimestamped review.md first, then timestamp-ordered git-ledger entries so a newer
  // paseo-reviews.jsonl signoff (e.g. PASS/HUMAN_ACCEPT) is never shadowed by an older review.md BLOCKED line.
  if (changeDir) {
    const reviewFile = path.join(path.resolve(root, changeDir), 'review.md');
    const readAtRef = (gitRef) => {
      const repoRoot = repoTopLevel(root) || root;
      const relReview = path.relative(repoRoot, reviewFile).replace(/\\/g, '/');
      const show = runGit(repoRoot, ['show', `${gitRef}:${relReview}`]);
      return show.status === 0 ? show.stdout : null;
    };
    let raw = ref ? readAtRef(ref) : null;
    if (raw === null) try { raw = fs.readFileSync(reviewFile, 'utf8'); } catch { raw = null; }
    if (raw === null && resolvedTargetSha) raw = readAtRef(resolvedTargetSha);
    if (raw !== null) {
      const re = new RegExp(`^${targetMode.toUpperCase()}:\\s*(pass|human-accept|blocked|incomplete)\\((?:([^@)]+)@)?([^)\\s]+)\\)`, 'gim');
      for (const m of raw.matchAll(re)) {
        const rawRef = m[3].trim();
        const isHex = /^[a-f0-9]{7,40}$/i.test(rawRef);
        const resolvedEntrySha = resolveCommit(root, rawRef);
        const rawVerdict = m[1].toUpperCase();
        pushRecord({
          source: 'review.md', mode: targetMode,
          verdict: rawVerdict === 'HUMAN-ACCEPT' ? 'HUMAN_ACCEPT' : rawVerdict,
          reviewer: (m[2] || 'human').trim(), sha: isHex ? rawRef : (resolvedEntrySha || rawRef), ts: null, reason: null,
        }, rawRef, resolvedEntrySha);
      }
    }
  }

  for (const e of readLedgerEntries(root)) {
    if (e.mode !== targetMode) continue;
    pushRecord({ source: 'git-ledger', mode: e.mode, verdict: e.verdict, reviewer: e.reviewer, sha: e.sha, ts: e.ts ?? null, reason: e.reason ?? null },
      e.sha, resolveCommit(root, e.sha) || e.sha);
  }
  return exactMatches.at(-1) ?? ancestorMatches.at(-1) ?? null;
}
