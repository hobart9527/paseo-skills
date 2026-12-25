// Structured review verdict recorder & reader for Tier 1/2 independent review signoffs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { runGit, gitDirOf, commonGitDir, resolveCommit, diffNamesZ, repoTopLevel } from './git.mjs';
import { withDirLock, emitTelemetry, isValidHumanAcceptReason, readTaskGuard, writeTaskGuard, SHARED_POLICY } from './hook-core.mjs';
import { scanRepo } from './risk-scan.mjs';
export { isValidHumanAcceptReason };
import { archiveLocalWorkspaceForPath } from './paseo.mjs';

export const REVIEW_MODES = ['tier2', 'tier1'];
export const REVIEW_VERDICTS = ['PASS', 'BLOCKED', 'INCOMPLETE', 'HUMAN_ACCEPT'];
export const REVIEW_BUDGET_BLOCKED_MAX = Number(SHARED_POLICY.reviewBudgetBlockedMax) || 2;
export const REVIEW_BUDGET_CONVERGED_HARD_CAP = Math.max(REVIEW_BUDGET_BLOCKED_MAX, Number(SHARED_POLICY.reviewBudgetConvergedHardCap) || 3);

export function normalizeReviewCounts(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const parsePart = (v) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0) return null;
    return n;
  };
  if (raw.p0 === undefined && raw.p1 === undefined && raw.p2 === undefined) return null;
  const [p0, p1, p2] = [parsePart(raw.p0), parsePart(raw.p1), parsePart(raw.p2)];
  if (p0 === null || p1 === null || p2 === null) return null;
  return { p0, p1, p2 };
}

export function isConvergingBlockedCounts(blockedCounts) {
  if (!Array.isArray(blockedCounts) || blockedCounts.length !== REVIEW_BUDGET_BLOCKED_MAX) return false;
  const [r1, r2] = blockedCounts;
  if (!r1 || !r2) return false;
  const b1 = r1.p0 + r1.p1;
  const b2 = r2.p0 + r2.p1;
  return r2.p0 === 0 && r2.p1 <= 1 && b2 < b1;
}

export function canAllowNextReviewRound(state, { sha = null, extraRound = false } = {}) {
  const count = Number(state?.count) || 0;
  const maxBase = REVIEW_BUDGET_BLOCKED_MAX;
  const hardCap = REVIEW_BUDGET_CONVERGED_HARD_CAP;
  const converging = Boolean(state?.converging);
  const shas = state?.shas instanceof Set ? state.shas : new Set();
  const normSha = sha ? String(sha).trim().toLowerCase() : '';
  const distinctSha = Boolean(normSha && !shas.has(normSha));
  if (count < maxBase) {
    return { allowed: true, mode: 'base', effectiveMax: maxBase, converging };
  }
  if (count >= hardCap) {
    return { allowed: false, mode: 'exhausted', effectiveMax: hardCap, converging: false };
  }
  if (count === maxBase && converging && distinctSha) {
    return { allowed: true, mode: 'converged', effectiveMax: hardCap, converging: true };
  }
  if (count === maxBase && extraRound === true && distinctSha) {
    return { allowed: true, mode: 'extra', effectiveMax: hardCap, converging };
  }
  return { allowed: false, mode: 'exhausted', effectiveMax: converging ? hardCap : maxBase, converging };
}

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
  let blockedCounts = [];
  for (const e of entries) {
    if (e.mode !== mode || (e.branch || 'detached') !== target) continue;
    const v = String(e.verdict || '').toUpperCase();
    if (v === 'PASS' || v === 'HUMAN_ACCEPT') {
      blocked = 0;
      shas = new Set();
      blockedCounts = [];
    } else if (v === 'BLOCKED') {
      blocked += 1;
      if (e.sha) shas.add(String(e.sha).toLowerCase());
      blockedCounts.push(normalizeReviewCounts(e.counts));
    }
  }
  const converging = isConvergingBlockedCounts(blockedCounts);
  const effectiveMax = converging ? REVIEW_BUDGET_CONVERGED_HARD_CAP : REVIEW_BUDGET_BLOCKED_MAX;
  return { count: blocked, shas, blockedCounts, converging, effectiveMax };
}

export function activeBlockedStateInfo({ cwd = process.cwd(), mode = 'tier2', branch = null, gitDirs = null } = {}) {
  const root = path.resolve(cwd);
  const dirs = gitDirs || [commonGitDir(root), gitDirOf(root)];
  const activeBranch = branch !== null ? branch : (runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim() || null);
  return activeBlockedState(readReviewLedger(dirs), String(mode || 'tier2').trim().toLowerCase(), activeBranch);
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
  const roundCheck = canAllowNextReviewRound(state, { sha, extraRound });
  const allowExtra = roundCheck.mode === 'extra';
  if (!roundCheck.allowed) {
    throw new Error(state.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP
      ? `Tier 2 review absolute hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached.`
      : extraRound
        ? 'Extra review round requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits.'
        : 'Tier 2 review budget exhausted (non-converging or P0 remaining after 2 BLOCKED rounds)');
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
  cwd = process.cwd(), mode = 'tier2', verdict, reviewer = '', sha = 'HEAD', changeDir = null, reason = '', writeReviewMd = false, extraRound = false, incremental = false, counts = null,
} = {}) {
  const rawMode = String(mode || '').trim().toLowerCase();
  const normVerdict = String(verdict || '').trim().toUpperCase();
  if (!REVIEW_MODES.includes(rawMode)) throw new Error(`--mode must be one of ${REVIEW_MODES.join(', ')}, got "${mode || ''}"`);
  if (!REVIEW_VERDICTS.includes(normVerdict)) throw new Error(`--verdict must be one of ${REVIEW_VERDICTS.join(', ')}, got "${verdict || ''}"`);
  if (incremental && normVerdict === 'HUMAN_ACCEPT') throw new Error('--incremental cannot be combined with HUMAN_ACCEPT');
  const normCounts = counts === null || counts === undefined ? null : normalizeReviewCounts(counts);
  if (counts !== null && counts !== undefined && !normCounts) {
    throw new Error('review --p0/--p1/--p2 counts must be non-negative integers');
  }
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
  let nextState = { count: 0, converging: false, effectiveMax: REVIEW_BUDGET_BLOCKED_MAX };
  const lockRes = withDirLock(path.join(ledgerDir, 'paseo-reviews.lock'), () => {
    const entries = readReviewLedger([commonGitDir(root), gitDirOf(root)]);
    const blockedState = activeBlockedState(entries, rawMode, branch);
    existingBlocked = blockedState.count;
    if (normVerdict !== 'HUMAN_ACCEPT') {
      const roundCheck = canAllowNextReviewRound(blockedState, { sha: fullSha, extraRound });
      if (!roundCheck.allowed) {
        throw new Error(existingBlocked >= REVIEW_BUDGET_CONVERGED_HARD_CAP
          ? `${upper} review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached on ${branch || 'detached'}. Further automated/extra review rounds are forbidden; ask the user to choose: (A) explicit HUMAN_ACCEPT with --reason, or (B) abort/re-scope.`
          : extraRound
            ? `Extra review round requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits (active BLOCKED=${existingBlocked} on ${branch || 'detached'}).`
            : `${upper} review budget exhausted (${existingBlocked} prior BLOCKED rounds on ${branch || 'detached'}; not strictly converging to 0 P0 and <=1 P1). Ask the user to choose: (A) explicit HUMAN_ACCEPT with --reason, (B) +1 extra review round on a new repair SHA (--extra-round), or (C) abort.`);
      }
    }
    if (pinned) {
      checkReviewTree(snapshot, fullSha, null);
      checkReviewTree(root, fullSha, guard.reviewBranch);
      if (branch !== guard.reviewBranch) throw new Error('Review branch changed');
    }
    const ledger = path.join(ledgerDir, 'paseo-reviews.jsonl');
    const record = {
      ts: Date.now(), mode: rawMode, verdict: normVerdict, reviewer: cleanReviewer || 'human', sha: fullSha,
      ...(branch ? { branch } : {}), ...(cleanReason ? { reason: cleanReason.slice(0, 240) } : {}),
      ...(normCounts ? { counts: normCounts } : {}),
      ...(incremental ? { incremental: true } : {}),
    };
    appendLine(ledger, JSON.stringify(record));
    nextState = activeBlockedState([...entries, record], rawMode, branch);
    targets.push(ledger);
    if (resolvedChangeDir && writeReviewMd && !incremental) {
      const reviewFile = path.join(resolvedChangeDir, 'review.md');
      appendLine(reviewFile, line);
      targets.push(reviewFile);
    }
  });
  if (!lockRes.acquired) throw new Error('Could not acquire review ledger lock; retry.');
  const blockedRounds = normVerdict === 'PASS' || normVerdict === 'HUMAN_ACCEPT' ? 0 : nextState.count;
  const hardCapReached = nextState.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP;
  const budgetExhausted = normVerdict === 'BLOCKED'
    && (hardCapReached || (nextState.count >= REVIEW_BUDGET_BLOCKED_MAX && !nextState.converging));
  // Retain the detached snapshot & workspace on non-exhausted BLOCKED so R2/R3 warm reuse keeps a valid cwd.
  const retainForWarmRecheck = pinned && normVerdict === 'BLOCKED' && !budgetExhausted && !hardCapReached;
  const snapshotReleased = pinned && !retainForWarmRecheck
    ? releaseReviewSnapshot(snapshot, { excludeAgentId: cleanReviewer || null })
    : false;
  emitTelemetry({ event: 'review_verdict', tier: rawMode === 'tier1' ? '1' : '2', verdict: normVerdict.toLowerCase(), blockedRounds, ...(incremental ? { incremental: true } : {}), ...(normCounts ? { counts: normCounts } : {}), cwd: root });
  return {
    ok: true, ...(pinned ? { snapshotReleased, ...(retainForWarmRecheck ? { snapshotRetained: true } : {}) } : {}), mode: rawMode, verdict: normVerdict, reviewer: cleanReviewer || 'human', sha: fullSha,
    ...(branch ? { branch } : {}), ...(incremental ? { incremental: true } : {}), ...(normCounts ? { counts: normCounts } : {}), line, targets,
    blockedRounds, converging: nextState.converging, effectiveMaxRounds: nextState.effectiveMax,
    hardCapReached, budgetExhausted,
  };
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

// `git patch-id --stable` of the changes in `<fromSha>..<toSha>`: the identity `git cherry` and rebase use to
// recognize an already-seen change with line numbers ignored. null when git cannot compute it.
export function patchIdOfRange(root, fromSha, toSha) {
  const diff = runGit(root, ['diff', '--no-renames', fromSha, toSha], { maxBuffer: 256 * 1024 * 1024 });
  if (diff.status !== 0) return null;
  if (!diff.stdout) return 'empty';
  const res = runGit(root, ['patch-id', '--stable'], { input: diff.stdout });
  const id = res.status === 0 ? (res.stdout || '').trim().split(/\s+/)[0] : '';
  return /^[0-9a-f]{32,64}$/i.test(id || '') ? id : null;
}

// Walks the chain of drift syncs (each a two-parent merge whose first parent is the branch and whose second parent
// is base history) from `targetFullSha` back to `recordedSha`, proving every hop is a pure auto-merge.
export function inspectCleanDriftMerge(root, recordedSha, targetFullSha, { baseRef = null } = {}) {
  if (!recordedSha || !targetFullSha || !/^[a-f0-9]{40,64}$/i.test(recordedSha) || !/^[a-f0-9]{40,64}$/i.test(targetFullSha)) {
    return { clean: false, reason: 'invalid-sha' };
  }
  if (recordedSha.toLowerCase() === targetFullSha.toLowerCase()) {
    return { clean: false, reason: 'same-sha' };
  }
  const baseSha = baseRef ? resolveCommit(root, baseRef) : null;
  if (!baseSha) return { clean: false, reason: baseRef ? 'non-base-merge' : 'missing-base-ref' };
  const hops = [];
  let cur = targetFullSha;
  let reached = false;
  for (let i = 0; i < 64; i += 1) {
    if (cur.toLowerCase() === recordedSha.toLowerCase()) { reached = true; break; }
    const parentsRes = runGit(root, ['rev-list', '--parents', '-1', cur]);
    if (parentsRes.status !== 0) return { clean: false, reason: 'missing-commit' };
    const parts = parentsRes.stdout.trim().split(/\s+/).filter(Boolean);
    if (parts.length !== 3) return { clean: false, reason: hops.length ? 'first-parent-mismatch' : 'not-two-parent-merge' };
    const [, p1, p2] = parts;
    // Fail closed unless the merged second parent is proven to be an ancestor of the target base branch.
    if (runGit(root, ['merge-base', '--is-ancestor', p2, baseSha]).status !== 0) return { clean: false, reason: 'non-base-merge' };
    const treeRes = runGit(root, ['rev-parse', '--verify', `${cur}^{tree}`]);
    const mergeTreeRes = treeRes.status === 0 ? runGit(root, ['merge-tree', '--write-tree', p1, p2]) : { status: -1, stdout: '' };
    if (mergeTreeRes.status !== 0) return { clean: false, reason: 'merge-tree-conflict' };
    const autoTree = mergeTreeRes.stdout.trim().split(/\r?\n/)[0]?.trim() || '';
    if (!autoTree || autoTree !== treeRes.stdout.trim()) return { clean: false, reason: 'manual-merge-edits' };
    hops.push({ p1, p2 });
    cur = p1;
  }
  if (!reached) return { clean: false, reason: 'first-parent-mismatch' };

  const p1 = recordedSha;
  // hops are newest-first: the landing tree is compared against the newest synced base, which must contain every older one.
  const p2 = hops[0].p2;
  if (hops.some((h) => h.p2 !== p2 && runGit(root, ['merge-base', '--is-ancestor', h.p2, p2]).status !== 0)) {
    return { clean: false, reason: 'non-linear-base' };
  }
  const mbRes = runGit(root, ['merge-base', p1, p2]);
  if (mbRes.status !== 0 || !mbRes.stdout.trim()) return { clean: false, reason: 'no-merge-base' };
  const mergeBase = mbRes.stdout.trim();
  const branchFiles = diffNamesZ(root, [mergeBase, p1]);
  const baseFiles = new Set(diffNamesZ(root, [mergeBase, p2]));
  const overlapFiles = branchFiles.filter((f) => baseFiles.has(f)).sort();
  const before = patchIdOfRange(root, mergeBase, p1);
  const after = patchIdOfRange(root, p2, targetFullSha);
  const patchUnchanged = Boolean(before && after && before === after);
  return { clean: true, p1, p2, mergeBase, branchFiles, overlapFiles, patchUnchanged, syncs: hops.length };
}

export function isCleanDisjointDriftMerge(root, recordedSha, targetFullSha, { baseRef = null } = {}) {
  const info = inspectCleanDriftMerge(root, recordedSha, targetFullSha, { baseRef });
  return info.clean === true && info.overlapFiles.length === 0;
}

// A review verdict survives drift when every sync was a pure auto-merge and the branch still carries the identical
// patch (`patch-id`), or when base never touched the branch's files. Overlap in a file alone is not a re-review reason.
export function cleanDriftMergeCarry(root, recordedSha, targetFullSha, { baseRef = null } = {}) {
  const info = inspectCleanDriftMerge(root, recordedSha, targetFullSha, { baseRef });
  return info.clean === true && (info.patchUnchanged === true || info.overlapFiles.length === 0) ? info : null;
}

export function findScopedMergeReviewHint({ cwd = process.cwd(), changeDir = null, sha, baseRef = null, mode = 'tier2' } = {}) {
  if (!sha || !baseRef) return null;
  const root = path.resolve(cwd);
  const fullSha = resolveCommit(root, sha);
  if (!fullSha) return null;
  const parentsRes = runGit(root, ['rev-list', '--parents', '-1', fullSha]);
  const parts = parentsRes.status === 0 ? parentsRes.stdout.trim().split(/\s+/).filter(Boolean) : [];
  if (parts.length !== 3) return null;
  const p1 = parts[1];
  const priorSignoff = findReviewSignoff({ cwd: root, changeDir, sha: p1, mode, baseRef });
  if (!priorSignoff || !['PASS', 'HUMAN_ACCEPT'].includes(priorSignoff.verdict)) return null;
  const mergeInfo = inspectCleanDriftMerge(root, p1, fullSha, { baseRef });
  if (!mergeInfo.clean || mergeInfo.overlapFiles.length === 0) return null;
  return {
    priorReviewedSha: p1,
    syncedBaseSha: mergeInfo.p2,
    overlapFiles: mergeInfo.overlapFiles,
    untouchedBranchFiles: Math.max(0, mergeInfo.branchFiles.length - mergeInfo.overlapFiles.length),
  };
}

export function findReviewSignoff({ cwd = process.cwd(), changeDir = null, sha, ref = null, mode = 'tier2', baseRef = null } = {}) {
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
    else if (resolvedTargetSha && resolvedEntrySha) {
      if (!(targetMode === 'tier2' && record.verdict === 'PASS') && isSignoffOnlyDescendant(root, resolvedEntrySha, resolvedTargetSha, changeName)) {
        ancestorMatches.push(record);
      } else if (['PASS', 'HUMAN_ACCEPT'].includes(record.verdict) && isNonBehavioralReviewDescendant(root, resolvedEntrySha, resolvedTargetSha)) {
        ancestorMatches.push({ ...record, carriedVia: 'non-behavioral-descendant' });
      } else if (baseRef && ['PASS', 'HUMAN_ACCEPT'].includes(record.verdict)) {
        const carried = cleanDriftMergeCarry(root, resolvedEntrySha, resolvedTargetSha, { baseRef });
        if (carried) ancestorMatches.push({ ...record, carriedVia: 'clean-drift-merge', patchUnchanged: carried.patchUnchanged === true });
      }
    }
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
    // Incremental Phase checkpoint PASS watermarks never satisfy the final outer-gate signoff.
    if (e.incremental === true) continue;
    const isFullHex = /^[a-f0-9]{40,64}$/i.test(String(e.sha || ''));
    pushRecord({ source: 'git-ledger', mode: e.mode, verdict: e.verdict, reviewer: e.reviewer, sha: e.sha, ts: e.ts ?? null, reason: e.reason ?? null }, e.sha, isFullHex ? e.sha : (resolveCommit(root, e.sha) || e.sha));
  }
  return exactMatches.at(-1) ?? ancestorMatches.at(-1) ?? null;
}

export function findLatestPassWatermark({ cwd = process.cwd(), branch = null, tipSha = 'HEAD', baseSha = null, mode = 'tier2' } = {}) {
  const root = path.resolve(cwd);
  const fullTip = resolveCommit(root, tipSha || 'HEAD');
  if (!fullTip) return null;
  const fullBase = baseSha ? resolveCommit(root, baseSha) : null;
  const targetMode = String(mode || 'tier2').trim().toLowerCase();
  const targetBranch = branch || (runGit(root, ['symbolic-ref', '--short', '-q', 'HEAD']).stdout || '').trim() || null;
  const entries = readReviewLedger([commonGitDir(root), gitDirOf(root)]);
  let latest = null;
  for (const e of entries) {
    if (e.mode !== targetMode) continue;
    if (targetBranch && (e.branch || 'detached') !== targetBranch) continue;
    if (String(e.verdict || '').toUpperCase() !== 'PASS') continue;
    const resolved = resolveCommit(root, e.sha);
    if (!resolved || resolved === fullTip) continue;
    if (fullBase && resolved === fullBase) continue;
    if (runGit(root, ['merge-base', '--is-ancestor', resolved, fullTip]).status !== 0) continue;
    if (fullBase && runGit(root, ['merge-base', '--is-ancestor', fullBase, resolved]).status !== 0) continue;
    latest = { sha: resolved, ts: e.ts ?? null, incremental: e.incremental === true, reviewer: e.reviewer || null };
  }
  return latest;
}
