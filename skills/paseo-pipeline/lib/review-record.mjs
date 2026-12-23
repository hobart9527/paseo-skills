// Structured review verdict recorder & reader for Tier 1/2 independent review signoffs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runGit, gitDirOf, commonGitDir, resolveCommit, diffNamesZ, repoTopLevel } from './git.mjs';
import { withDirLock, emitTelemetry, isValidHumanAcceptReason, readTaskGuard, writeTaskGuard } from './hook-core.mjs';
import { scanRepo } from './risk-scan.mjs';
export { isValidHumanAcceptReason };
import { archiveLocalWorkspaceForPath } from './paseo.mjs';

export const REVIEW_MODES = ['tier2', 'tier1'];
export const REVIEW_VERDICTS = ['PASS', 'BLOCKED', 'INCOMPLETE', 'HUMAN_ACCEPT'];

function appendLine(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let prefix = '';
  try {
    const st = fs.statSync(filePath);
    if (st.size > 0) {
      const fd = fs.openSync(filePath, 'r');
      try { const buf = Buffer.alloc(1); fs.readSync(fd, buf, 0, 1, st.size - 1); if (buf[0] !== 0x0a) prefix = '\n'; }
      finally { fs.closeSync(fd); }
    }
  } catch {}
  fs.appendFileSync(filePath, `${prefix}${line}\n`, 'utf8');
}

export function readReviewLedger(gitDirs) {
  const entries = [];
  const seen = new Set();
  for (const dir of [...new Set((gitDirs || []).filter(Boolean))]) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, 'paseo-reviews.jsonl'), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (!e || typeof e !== 'object') continue;
        const key = `${e.ts ?? ''}\0${e.mode ?? ''}\0${e.verdict ?? ''}\0${e.sha ?? ''}\0${e.reviewer ?? ''}`;
        if (!seen.has(key)) { seen.add(key); entries.push(e); }
      } catch {}
    }
  }
  return entries.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
}

function activeBlockedState(entries, mode, branch) {
  const target = branch || 'detached';
  let blocked = 0;
  let shas = new Set();
  for (const e of entries) {
    if (e.mode !== mode || (e.branch || 'detached') !== target) continue;
    const v = String(e.verdict || '').toUpperCase();
    if (v === 'PASS' || v === 'HUMAN_ACCEPT') {
      blocked = 0;
      shas = new Set();
    } else if (v === 'BLOCKED') {
      blocked += 1;
      if (e.sha) shas.add(String(e.sha).toLowerCase());
    }
  }
  return { count: blocked, shas };
}

function countActiveBlocked(entries, mode, branch) {
  return activeBlockedState(entries, mode, branch).count;
}

export function activeBlockedShas({ cwd = process.cwd(), mode = 'tier2', branch = null, gitDirs = null } = {}) {
  const root = path.resolve(cwd);
  const dirs = gitDirs || [commonGitDir(root), gitDirOf(root)];
  const activeBranch = branch !== null ? branch : (runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim() || null);
  return activeBlockedState(readReviewLedger(dirs), String(mode || 'tier2').trim().toLowerCase(), activeBranch).shas;
}

export function countActiveBlockedReviews({ cwd = process.cwd(), mode = 'tier2', branch = null, gitDirs = null } = {}) {
  const root = path.resolve(cwd);
  const dirs = gitDirs || [commonGitDir(root), gitDirOf(root)];
  const activeBranch = branch !== null ? branch : (runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim() || null);
  return countActiveBlocked(readReviewLedger(dirs), String(mode || 'tier2').trim().toLowerCase(), activeBranch);
}

function checkReviewTree(dir, sha, branch) {
  const status = runGit(dir, ['status', '--porcelain=v1', '--untracked-files=all']);
  const ref = runGit(dir, ['symbolic-ref', '-q', 'HEAD']);
  if (status.status !== 0 || status.stdout || resolveCommit(dir, 'HEAD') !== sha ||
      (branch ? ref.stdout.trim() !== `refs/heads/${branch}` : ref.status !== 1)) {
    throw new Error(`Review target changed or dirty: ${dir}; expected ${sha}`);
  }
}

export function prepareReviewSnapshot(source, sha, { extraRound = false } = {}) {
  const branch = runGit(source, ['branch', '--show-current']).stdout.trim();
  if (!branch || !sha) throw new Error('Review snapshot requires a committed source branch');
  checkReviewTree(source, sha, branch);
  const state = activeBlockedState(readReviewLedger([commonGitDir(source), gitDirOf(source)]), 'tier2', branch);
  let allowExtra = false;
  if (state.count >= 2) {
    allowExtra = extraRound === true && state.count === 2 && !state.shas.has(String(sha).toLowerCase());
    if (!allowExtra) {
      throw new Error(extraRound
        ? 'Extra review round requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits.'
        : 'Tier 2 review 1+1 budget exhausted');
    }
  }
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'paseo-review-'));
  const add = runGit(source, ['worktree', 'add', '--quiet', '--detach', dir, sha]);
  if (add.status !== 0) {
    try { fs.rmdirSync(dir); } catch {}
    throw new Error(`Cannot prepare review snapshot: ${add.stderr}`);
  }
  try {
    writeTaskGuard(gitDirOf(dir), {
      taskId: `review:${sha}`, role: 'anchasi', readOnly: true,
      reviewBranch: branch, reviewSource: source, reviewSha: sha, scopes: [],
      ...(allowExtra ? { extraRound: true } : {}),
    });
    checkReviewTree(dir, sha, null);
    return dir;
  } catch (error) {
    runGit(source, ['worktree', 'remove', dir]);
    throw error;
  }
}

export function releaseReviewSnapshot(dir, { excludeAgentId = null } = {}) {
  const guard = readTaskGuard(gitDirOf(dir));
  if (!guard?.reviewSource || !guard.readOnly || guard.taskId !== `review:${guard.reviewSha}`) return false;
  try { checkReviewTree(dir, guard.reviewSha, null); } catch { return false; }
  const removed = runGit(guard.reviewSource, ['worktree', 'remove', dir]).status === 0;
  if (removed) try { archiveLocalWorkspaceForPath(dir, { excludeAgentId }); } catch {}
  return removed;
}

export function recordReview({
  cwd = process.cwd(), mode = 'tier2', verdict, reviewer = '', sha = 'HEAD', changeDir = null, reason = '', writeReviewMd = false, extraRound = false,
} = {}) {
  const rawMode = String(mode || '').trim().toLowerCase();
  const normVerdict = String(verdict || '').trim().toUpperCase();
  if (!REVIEW_MODES.includes(rawMode)) throw new Error(`--mode must be one of ${REVIEW_MODES.join(', ')}, got "${mode || ''}"`);
  if (!REVIEW_VERDICTS.includes(normVerdict)) throw new Error(`--verdict must be one of ${REVIEW_VERDICTS.join(', ')}, got "${verdict || ''}"`);
  const cleanReason = reason ? String(reason).trim().replace(/\r?\n+/g, ' ') : '';
  if (normVerdict === 'HUMAN_ACCEPT' && !isValidHumanAcceptReason(cleanReason)) {
    throw new Error('HUMAN_ACCEPT requires explicit --reason (>=10 chars) quoting the user\'s explicit acceptance decision; bare "继续"/"ok" or empty reasons are forbidden.');
  }
  const cleanReviewer = String(reviewer || '').trim();
  if (normVerdict !== 'HUMAN_ACCEPT' && !cleanReviewer) throw new Error(`--reviewer is required for verdict ${normVerdict}`);
  const snapshot = path.resolve(cwd);
  const guard = readTaskGuard(gitDirOf(snapshot));
  const pinned = rawMode === 'tier2' && guard?.taskId?.startsWith('review:');
  if (rawMode === 'tier2' && !pinned && runGit(snapshot, ['symbolic-ref', '-q', 'HEAD']).status === 1) {
    throw new Error('Detached review requires an intact snapshot guard');
  }
  const root = pinned ? guard.reviewSource : snapshot;
  if (pinned && (!guard.readOnly || !guard.reviewBranch || !guard.reviewSha ||
      guard.reviewSha !== sha || commonGitDir(snapshot) !== commonGitDir(root))) {
    throw new Error('Snapshot signoff requires the original full --sha and source repository');
  }
  const fullSha = resolveCommit(root, sha || 'HEAD');
  if (!fullSha) throw new Error(`invalid commit reference "${sha || 'HEAD'}" in ${root}`);
  const branchRes = runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']);
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : null;
  const resolvedChangeDir = changeDir ? path.resolve(root, changeDir) : null;
  if (resolvedChangeDir && !fs.existsSync(resolvedChangeDir)) throw new Error(`missing change directory: ${resolvedChangeDir}`);

  const ledgerDir = commonGitDir(root) || gitDirOf(root);
  if (!ledgerDir) throw new Error(`not a git repository: ${root}`);
  const upper = rawMode.toUpperCase();
  const line = normVerdict === 'PASS'
    ? `${upper}: pass(${cleanReviewer || 'human'}@${fullSha})`
    : normVerdict === 'HUMAN_ACCEPT'
      ? `${upper}: human-accept(@${fullSha})`
      : `${upper}: ${normVerdict.toLowerCase()}(${cleanReviewer || 'human'}@${fullSha})${cleanReason ? ` — ${cleanReason}` : ''}`;

  const targets = [];
  let existingBlocked = 0;
  const lockRes = withDirLock(path.join(ledgerDir, 'paseo-reviews.lock'), () => {
    const blockedState = activeBlockedState(readReviewLedger([commonGitDir(root), gitDirOf(root)]), rawMode, branch);
    existingBlocked = blockedState.count;
    if (existingBlocked >= 2 && normVerdict !== 'HUMAN_ACCEPT') {
      const canExtra = extraRound === true && existingBlocked === 2 && !blockedState.shas.has(fullSha.toLowerCase());
      if (!canExtra) {
        throw new Error(extraRound
          ? `Extra review round requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits (active BLOCKED=${existingBlocked} on ${branch || 'detached'}).`
          : `${upper} review 1+1 budget (max 2 rounds) exhausted (${existingBlocked} prior BLOCKED rounds on ${branch || 'detached'}). Ask the user to choose: (A) explicit HUMAN_ACCEPT with --reason, (B) +1 extra review round on a new repair SHA (--extra-round), or (C) abort.`);
      }
    }
    if (pinned) {
      checkReviewTree(snapshot, fullSha, null);
      checkReviewTree(root, fullSha, guard.reviewBranch);
      if (branch !== guard.reviewBranch) throw new Error('Review branch changed');
    }
    const ledger = path.join(ledgerDir, 'paseo-reviews.jsonl');
    appendLine(ledger, JSON.stringify({
      ts: Date.now(), mode: rawMode, verdict: normVerdict, reviewer: cleanReviewer || 'human', sha: fullSha,
      ...(branch ? { branch } : {}), ...(cleanReason ? { reason: cleanReason.slice(0, 240) } : {}),
    }));
    targets.push(ledger);
    if (resolvedChangeDir && writeReviewMd) {
      const reviewFile = path.join(resolvedChangeDir, 'review.md');
      appendLine(reviewFile, line);
      targets.push(reviewFile);
    }
  });
  if (!lockRes.acquired) throw new Error('Could not acquire review ledger lock; retry.');
  const snapshotReleased = pinned && releaseReviewSnapshot(snapshot, { excludeAgentId: cleanReviewer || null });
  const blockedRounds = existingBlocked + (normVerdict === 'BLOCKED' ? 1 : 0);
  emitTelemetry({ event: 'review_verdict', tier: rawMode === 'tier1' ? '1' : '2', verdict: normVerdict.toLowerCase(), blockedRounds, cwd: root });
  return { ok: true, ...(pinned ? { snapshotReleased } : {}), mode: rawMode, verdict: normVerdict, reviewer: cleanReviewer || 'human', sha: fullSha, ...(branch ? { branch } : {}), line, targets, blockedRounds, budgetExhausted: blockedRounds >= 2 };
}

const shaMatches = (a, b) => {
  const [x, y] = [String(a || '').trim().toLowerCase(), String(b || '').trim().toLowerCase()];
  return Boolean(x && y) && (x === y || (x.length >= 7 && y.startsWith(x)) || (y.length >= 7 && x.startsWith(y)));
};

export function isSignoffOnlyDescendant(root, recordedSha, targetFullSha, changeName = null) {
  if (!recordedSha || !targetFullSha || !/^[a-f0-9]{40,64}$/i.test(recordedSha) || !/^[a-f0-9]{40,64}$/i.test(targetFullSha)) return false;
  if (recordedSha.toLowerCase() === targetFullSha.toLowerCase()) return false;
  if (runGit(root, ['merge-base', '--is-ancestor', recordedSha, targetFullSha]).status !== 0) return false;
  const files = diffNamesZ(root, [recordedSha, targetFullSha]);
  if (!files.length) return false;
  const escaped = changeName ? changeName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : '[^/]+';
  const signoffOnly = new RegExp(`^openspec/changes/(?:archive/\\d{4}-\\d{2}-\\d{2}-)?${escaped}/(?:review\\.md|rulings\\.md|run-log\\.md|evidence/.*)$`);
  return files.every((f) => signoffOnly.test(f.replace(/\\/g, '/')));
}

export function isNonBehavioralReviewDescendant(root, recordedSha, targetFullSha) {
  if (!recordedSha || !targetFullSha || !/^[a-f0-9]{40,64}$/i.test(recordedSha) || !/^[a-f0-9]{40,64}$/i.test(targetFullSha)) return false;
  if (recordedSha.toLowerCase() === targetFullSha.toLowerCase()) return false;
  if (runGit(root, ['merge-base', '--is-ancestor', recordedSha, targetFullSha]).status !== 0) return false;
  // Merge commits (drift syncs) must stay invalidated per SCEN-HH-01.
  if (runGit(root, ['rev-list', '--merges', `${recordedSha}..${targetFullSha}`]).stdout.trim()) return false;
  try {
    const scanned = scanRepo({ cwd: root, base: recordedSha, head: targetFullSha, trackedOnly: true });
    return scanned.sourceFiles.length === 0
      && scanned.testMutations.length === 0
      && scanned.advisoryHits.length === 0
      && scanned.caveatRemovals.length === 0
      && scanned.hits.length === 0;
  } catch {
    return false;
  }
}

export function findReviewSignoff({ cwd = process.cwd(), changeDir = null, sha, ref = null, mode = 'tier2' } = {}) {
  const targetInput = sha || ref;
  if (!targetInput) return null;
  const root = path.resolve(cwd);
  const resolvedTargetSha = resolveCommit(root, targetInput);
  const targetSha = resolvedTargetSha || String(targetInput).trim();
  const targetMode = String(mode || 'tier2').trim().toLowerCase();
  const [exactMatches, ancestorMatches] = [[], []];
  const changeName = changeDir ? path.basename(path.resolve(root, changeDir)) : null;

  const pushRecord = (record, entrySha, resolvedEntrySha) => {
    if (shaMatches(resolvedEntrySha || entrySha, targetSha)) exactMatches.push(record);
    else if (resolvedTargetSha && resolvedEntrySha && (
      (!(targetMode === 'tier2' && record.verdict === 'PASS') && isSignoffOnlyDescendant(root, resolvedEntrySha, resolvedTargetSha, changeName))
      || (['PASS', 'HUMAN_ACCEPT'].includes(record.verdict) && isNonBehavioralReviewDescendant(root, resolvedEntrySha, resolvedTargetSha))
    )) ancestorMatches.push(record);
  };

  if (changeDir) {
    const reviewFile = path.join(path.resolve(root, changeDir), 'review.md');
    const readAtRef = (gitRef) => {
      const repoRoot = repoTopLevel(root) || root;
      const show = runGit(repoRoot, ['show', `${gitRef}:${path.relative(repoRoot, reviewFile).replace(/\\/g, '/')}`]);
      return show.status === 0 ? show.stdout : null;
    };
    let raw = ref ? readAtRef(ref) : null;
    if (raw === null) try { raw = fs.readFileSync(reviewFile, 'utf8'); } catch { raw = null; }
    if (raw === null && resolvedTargetSha) raw = readAtRef(resolvedTargetSha);
    if (raw !== null) {
      const re = new RegExp(`^${targetMode.toUpperCase()}:\\s*(pass|human-accept|blocked|incomplete)\\((?:([^@)]+)@)?([^)\\s]+)\\)`, 'gim');
      for (const m of raw.matchAll(re)) {
        const rawRef = m[3].trim();
        const resolvedEntrySha = /^[a-f0-9]{40,64}$/i.test(rawRef) ? rawRef : resolveCommit(root, rawRef);
        const rawVerdict = m[1].toUpperCase();
        pushRecord({
          source: 'review.md', mode: targetMode, verdict: rawVerdict === 'HUMAN-ACCEPT' ? 'HUMAN_ACCEPT' : rawVerdict,
          reviewer: (m[2] || 'human').trim(), sha: /^[a-f0-9]{7,40}$/i.test(rawRef) ? rawRef : (resolvedEntrySha || rawRef), ts: null, reason: null,
        }, rawRef, resolvedEntrySha);
      }
    }
  }

  for (const e of readReviewLedger([commonGitDir(root), gitDirOf(root)])) {
    if (e.mode !== targetMode) continue;
    const isFullHex = /^[a-f0-9]{40,64}$/i.test(String(e.sha || ''));
    pushRecord({ source: 'git-ledger', mode: e.mode, verdict: e.verdict, reviewer: e.reviewer, sha: e.sha, ts: e.ts ?? null, reason: e.reason ?? null }, e.sha, isFullHex ? e.sha : (resolveCommit(root, e.sha) || e.sha));
  }
  return exactMatches.at(-1) ?? ancestorMatches.at(-1) ?? null;
}
