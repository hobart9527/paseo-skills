// Verified fast-forward merges (tier2-merge, tier2-ship), OpenSpec archiving, and escalate-tier2.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseTimeout, emitOut } from './cli.mjs';
import { runGit, worktreeForBranch, primaryWorktree, gitDirOf, commonGitDir, repoTopLevel, repoContext, resolveCommit, defaultBranchOf, diffNamesZ, porcelainRaw, listWorktreesMaybe, ensureManagedGitHooks } from './git.mjs';
import { realOrResolved, filterDirtyPorcelain, isEphemeralScratch } from './paths.mjs';
import { CliFail, fail, parseOrFail, relInside, shaOf, headBranchOf, hydrateWorktree } from './worktree-ops.mjs';
import { findOpenSpecChange, validateOpenSpecChange, clearChangeBinding, writeChangeBinding, checkSpecClosure, readChangeBinding } from './openspec.mjs';
import { emitTelemetry } from './hook-core.mjs';
import { readVerifyReceipt, writeVerifyReceipt } from './change-state.mjs';

const UNMERGED_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);

function inspectBaseDirtyOverlap(target, { baseSha, branchTip, archiveChangeName = null, skipArchive = false } = {}) {
  const stRes = runGit(target, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (stRes.status !== 0) return { ok: false, dirtyFiles: [], overlaps: [], untracked: [], unmerged: false };
  const parts = (stRes.stdout || '').split('\0').filter(Boolean);
  const dirtyPaths = [];
  const untracked = new Set();
  let unmerged = false;
  for (let i = 0; i < parts.length; i += 1) {
    const code = parts[i].slice(0, 2);
    const rel = parts[i].slice(3).replace(/\\/g, '/');
    const isUntracked = code === '??';
    if (isUntracked && isEphemeralScratch(rel)) continue;
    if (UNMERGED_CODES.has(code)) unmerged = true;
    dirtyPaths.push(rel);
    if (isUntracked) untracked.add(rel);
    if (code[0] === 'R' || code[0] === 'C' || code[1] === 'R' || code[1] === 'C') {
      const fromRel = parts[++i];
      if (fromRel) dirtyPaths.push(fromRel.replace(/\\/g, '/'));
    }
  }
  const uniqueDirty = [...new Set(dirtyPaths.filter(Boolean))].sort();
  const untrackedFiles = [...untracked];
  if (!uniqueDirty.length) return { ok: true, dirtyFiles: [], overlaps: [], untracked: [], unmerged: false };
  if (unmerged || !baseSha || !branchTip) {
    return { ok: false, dirtyFiles: uniqueDirty, overlaps: uniqueDirty, untracked: untrackedFiles, unmerged };
  }
  // Three-dot = files the branch itself changed since it forked; two-dot would also count files only the base changed after the fork.
  const incomingFiles = new Set(diffNamesZ(target, [`${baseSha}...${branchTip}`]).map((f) => f.replace(/\\/g, '/')));
  const archivePrefixes = (!skipArchive && archiveChangeName)
    ? [`openspec/changes/${archiveChangeName}/`, 'openspec/changes/archive/', 'openspec/specs/']
    : [];
  const overlaps = uniqueDirty.filter((d) => incomingFiles.has(d) || archivePrefixes.some((p) => d.startsWith(p)));
  return { ok: overlaps.length === 0, dirtyFiles: uniqueDirty, overlaps, untracked: untrackedFiles, unmerged: false };
}

// The commit `mergeTip` represents on a dirty base: the branch tip once it already contains the base tip, otherwise a
// commit object (object DB only, no refs or worktrees touched) with the exact tree `syncDriftMerge` would produce. A
// staged patch's context comes from current base history, so previewing against a pre-sync tree gives false conflicts.
function previewLandingTarget(target, mergeTip, baseSha) {
  if (!mergeTip || !baseSha) return null;
  if (runGit(target, ['merge-base', '--is-ancestor', baseSha, mergeTip]).status === 0) return mergeTip;
  const mt = runGit(target, ['merge-tree', '--write-tree', mergeTip, baseSha]);
  const tree = (mt.stdout || '').split(/\r?\n/)[0]?.trim() || '';
  // Base drift itself conflicts with the branch: the sync step reports that conflict, not a dirty-base one.
  if (mt.status !== 0 || !/^[0-9a-f]{40,64}$/.test(tree)) return null;
  const ct = runGit(target, ['commit-tree', tree, '-p', mergeTip, '-p', baseSha], { input: 'paseo-tier2 dirty-overlap preview\n' });
  const sha = (ct.stdout || '').trim();
  return ct.status === 0 && /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
}

// `git stash apply --index` reinstates the staged half as a patch onto the post-landing index (`git apply --cached`), not
// as a merge, so a clean worktree preview says nothing about it. Replay exactly that against a throwaway index seeded
// from the landing tree; the real worktree and index are never touched.
function indexRestorePreview(target, mergeTip, stashSha) {
  const staged = runGit(target, ['rev-parse', '--verify', '-q', `${stashSha}^2`]);
  if (staged.status !== 0) return { ok: true, conflicts: [] }; // no index commit: there is no index half to restore
  const patch = runGit(target, ['diff-tree', '--binary', '--full-index', '-p', `${stashSha}^1`, `${stashSha}^2`], { maxBuffer: 256 * 1024 * 1024 });
  if (patch.status !== 0) return { ok: false, conflicts: [], reason: 'index-preview-failed' };
  // `git stash create` records an index commit even when nothing is staged; an empty staged diff is a clean preview,
  // and `git apply` rejects empty input rather than accepting it.
  if (!patch.stdout.trim()) return { ok: true, conflicts: [] };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'paseo-index-preview-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(scratch, 'index') };
    if (runGit(target, ['read-tree', mergeTip], { env }).status !== 0) return { ok: false, conflicts: [], reason: 'index-preview-failed' };
    const check = runGit(target, ['apply', '--cached', '--check', '-'], { input: patch.stdout, env });
    if (check.status === 0) return { ok: true, conflicts: [] };
    const conflicts = [...new Set((check.stderr || '').split(/\r?\n/).map((l) => /^error: patch failed: (\S+):\d+/.exec(l)?.[1]).filter(Boolean))];
    return { ok: false, conflicts, reason: 'index-conflict' };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

// Whether the base worktree's uncommitted changes can ride through a fast-forward to `mergeTip`.
// `git stash create` snapshots tracked changes into a commit without touching the worktree, index, or stash list;
// `git merge-tree` then replays the later stash re-apply (a 3-way merge) ahead of time.
export function inspectBaseDirtyReconcile(target, mergeTip) {
  const created = runGit(target, ['stash', 'create']);
  const stashSha = (created.stdout || '').trim();
  if (created.status !== 0 || !/^[0-9a-f]{40,64}$/i.test(stashSha)) {
    return { ok: false, conflicts: [], reason: `stash-create-failed: ${(created.stderr || '').trim().slice(0, 160)}` };
  }
  const merged = runGit(target, ['merge-tree', '-z', '--write-tree', mergeTip, stashSha]);
  if (merged.status === 0) return indexRestorePreview(target, mergeTip, stashSha);
  if (merged.status === 1) {
    const conflicts = [];
    for (const field of (merged.stdout || '').split('\0').slice(1)) {
      if (!field) break;
      const conflicted = /^\d{6} [0-9a-f]{40,64} [123]\t(.+)$/s.exec(field);
      if (conflicted && !conflicts.includes(conflicted[1])) conflicts.push(conflicted[1]);
    }
    return { ok: false, conflicts, reason: 'conflict' };
  }
  return { ok: false, conflicts: [], reason: `merge-tree-failed: ${(merged.stderr || merged.stdout || '').trim().slice(0, 160)}` };
}

function dropStashAt(target, stashSha) {
  const line = runGit(target, ['reflog', 'show', '--format=%H', 'refs/stash']).stdout.split(/\r?\n/).findIndex((s) => s.trim() === stashSha);
  return line >= 0 && runGit(target, ['stash', 'drop', '-q', `stash@{${line}}`]).status === 0;
}

// Fast-forward the base worktree. When its uncommitted changes overlap the incoming files, set them aside and re-apply
// them afterwards as a 3-way merge (`--index` keeps staged files staged), the way `git merge --autostash` does. A failed
// re-apply discards nothing: the stash stays and its SHA is reported.
function landOnBase(target, mergeTip, { baseBranch, branch, autostashFiles }) {
  const plain = () => {
    const ff = runGit(target, ['merge', '--ff-only', mergeTip]);
    return ff.status === 0
      ? { baseUpdated: true, autostash: null }
      : { baseUpdated: false, autostash: null, error: `fast-forward merge into ${baseBranch} failed: ${ff.stderr}` };
  };
  if (!autostashFiles.length) return plain();
  const topStash = () => runGit(target, ['rev-parse', '--verify', '-q', 'refs/stash']).stdout.trim();
  const topBefore = topStash();
  const pushed = runGit(target, ['stash', 'push', '-q', '-m', `paseo-tier2 autostash: ${branch} -> ${baseBranch}`]);
  if (pushed.status !== 0) {
    return { baseUpdated: false, autostash: null, error: `autostash in ${target} failed: ${(pushed.stderr || pushed.stdout || '').trim().slice(0, 200)}` };
  }
  // Another landing may have emptied the worktree first: no new stash entry means there was nothing left to set aside.
  const topAfter = topStash();
  const stashSha = topAfter && topAfter !== topBefore ? topAfter : null;
  const landing = plain();
  const applied = stashSha ? runGit(target, ['stash', 'apply', '--index', stashSha]) : { status: 0, stderr: '' };
  if (applied.status === 0) {
    if (stashSha) dropStashAt(target, stashSha);
    return { ...landing, autostash: landing.baseUpdated ? { files: autostashFiles.length, reapplied: true, stashSha } : null };
  }
  // The staged half no longer fits (the preview missed a race): restore the worktree half unstaged, the way
  // `git merge --autostash` would, and KEEP the stash, because only it still holds the staged state.
  const unstaged = stashSha && landing.baseUpdated ? runGit(target, ['stash', 'apply', stashSha]) : { status: 1 };
  const detail = (applied.stderr || applied.stdout || '').trim().slice(0, 240);
  if (!landing.baseUpdated) return { ...landing, error: `${landing.error}; uncommitted changes in ${target} are kept in stash ${stashSha.slice(0, 7)} (${detail})` };
  return { ...landing, autostash: { files: autostashFiles.length, reapplied: unstaged.status === 0 ? 'unstaged' : false, stashSha, detail } };
}

function checkBaseWorktreeForMerge({ root, baseBranch, branch, branchTip, mergeTip = null, wtCwd, changeDir = null, skipArchive = false, commandName = 'tier2-merge', requireCheckout = true }) {
  const raw = worktreeForBranch(root, baseBranch) || (runGit(root, ['symbolic-ref', '--short', 'HEAD']).stdout.trim() === baseBranch ? root : null);
  const target = raw ? realOrResolved(raw) : null;
  if (!target) { if (requireCheckout) fail(`checkout ${baseBranch} in a clean worktree before ${commandName}`, 3); return { ok: true, target: null, untouchedDirtyFiles: [], overlaps: [], autostashFiles: [] }; }
  const effectiveChange = changeDir
    ? { name: path.basename(path.resolve(wtCwd, changeDir)) }
    : findOpenSpecChange({ cwd: wtCwd, root, base: baseBranch });
  const baseSha = shaOf(target, baseBranch);
  const dirtyCheck = inspectBaseDirtyOverlap(target, {
    baseSha,
    branchTip,
    archiveChangeName: effectiveChange && !effectiveChange.error ? effectiveChange.name : null,
    skipArchive,
  });
  const passed = (extra = {}) => ({ ok: true, target, baseSha, untouchedDirtyFiles: dirtyCheck.dirtyFiles, overlaps: [], autostashFiles: [], ...extra });
  if (dirtyCheck.ok) return passed();
  const overlaps = dirtyCheck.overlaps;
  // OpenSpec archiving commits `git add openspec` inside the base worktree, so dirty spec files must never ride along.
  // Stash never sets untracked files aside, and Git refuses a fast-forward that would overwrite one: a certain failure.
  const untrackedOverlaps = overlaps.filter((d) => dirtyCheck.untracked.includes(d));
  const archiveDirty = overlaps.filter((d) => archivePrefixesOf(effectiveChange, skipArchive).some((p) => d.startsWith(p)));
  const autostashFiles = overlaps.filter((d) => !archiveDirty.includes(d) && !untrackedOverlaps.includes(d));
  // Git itself refuses a fast-forward over conflicting local changes; predict that on the landing tree, so nothing is disturbed.
  const canPreview = !dirtyCheck.unmerged && !archiveDirty.length && !untrackedOverlaps.length;
  const previewTarget = canPreview ? previewLandingTarget(target, mergeTip, baseSha) : null;
  const preview = previewTarget ? inspectBaseDirtyReconcile(target, previewTarget) : null;
  if (!dirtyCheck.unmerged && !untrackedOverlaps.length && (preview?.ok || (canPreview && !previewTarget))) {
    // Either the landing-tree preview is clean, or base drift conflicts with the branch so the sync step reports that.
    // The landing step re-runs this check against the actual merge commit.
    return passed({ autostashFiles });
  }
  const conflictKind = untrackedOverlaps.length
    ? 'untracked'
    : preview && !preview.ok && ['conflict', 'index-conflict'].includes(preview.reason) ? 'content' : null;
  const reasonCode = conflictKind ? 'MAIN_DIRTY_CONFLICT' : 'MAIN_DIRTY_OVERLAP';
  const files = conflictKind === 'untracked'
    ? untrackedOverlaps
    : conflictKind === 'content' ? (preview.conflicts.length ? preview.conflicts : autostashFiles) : overlaps;
  const detail = dirtyCheck.unmerged
    ? 'contains unmerged/conflicted entries'
    : conflictKind === 'untracked'
      ? `has untracked file(s) that ${branch} would overwrite (${files.slice(0, 8).join(', ')})`
      : conflictKind === 'content'
        ? `has uncommitted changes that conflict with ${branch} (${files.slice(0, 8).join(', ')})`
        : `has overlapping uncommitted changes (${files.slice(0, 8).join(', ')})`;
  const nextAction = conflictKind === 'untracked'
    ? `Nothing was modified. Move or commit ${files.slice(0, 5).join(', ')} in ${target}, then re-run ${commandName}.`
    : conflictKind === 'content'
      ? `Nothing was modified. Commit or stash ${files.slice(0, 5).join(', ')} in ${target}, resolve against ${branch} there, then re-run ${commandName}.`
      : `Commit, stash, or revert overlapping file(s) on ${baseBranch} (${files.slice(0, 5).join(', ')}) before re-running ${commandName}.`;
  return {
    ok: false, target, baseSha, untouchedDirtyFiles: dirtyCheck.dirtyFiles, overlaps: files, autostashFiles: [],
    reasonCode, nextAction,
    error: `${reasonCode}: ${baseBranch} worktree ${target} ${detail}; ${reasonCode === 'MAIN_DIRTY_CONFLICT' ? 'base left untouched' : 'aborting merge'}`,
  };
}

function archivePrefixesOf(effectiveChange, skipArchive) {
  if (skipArchive || !effectiveChange?.name || effectiveChange.error) return [];
  return [`openspec/changes/${effectiveChange.name}/`, 'openspec/changes/archive/', 'openspec/specs/'];
}

function readDriftMarker(p) {
  if (!p || !fs.existsSync(p)) return null;
  const raw = fs.readFileSync(p, 'utf8').trim();
  if (!raw) return {};
  try { const o = JSON.parse(raw); return o && typeof o === 'object' ? o : { baseSha: raw }; } catch { return { baseSha: raw }; }
}

function resolveDriftSignoff({ signoffCwd, root, relChangeDir, tipSha, tipRef, driftMarker, mode, findReviewSignoff, branchWt = null, branch = null, baseRef = null }) {
  const lookup = (sha, ref) => findReviewSignoff({ cwd: signoffCwd, changeDir: relChangeDir, sha, ref, mode, baseRef }) || (branchWt && branchWt !== root ? findReviewSignoff({ cwd: root, changeDir: relChangeDir, sha, ref: ref || branch, mode, baseRef }) : null);
  const tipSignoff = lookup(tipSha, tipRef);
  let validSha = ['PASS', 'HUMAN_ACCEPT'].includes(tipSignoff?.verdict) ? tipSha : null;
  if (!validSha && driftMarker?.signedPreSyncSha && runGit(root, ['merge-base', '--is-ancestor', driftMarker.signedPreSyncSha, tipSha]).status === 0 && lookup(driftMarker.signedPreSyncSha, driftMarker.signedPreSyncSha)?.verdict === 'HUMAN_ACCEPT') validSha = driftMarker.signedPreSyncSha;
  return { tipSignoff, validSha };
}

export function syncDriftMerge(branchWt, branchTip, baseShaBefore, { baseBranch, branch }) {
  const res = runGit(branchWt, ['merge', '--no-ff', '--no-edit', baseShaBefore]);
  if (res.status !== 0) {
    runGit(branchWt, ['merge', '--abort']);
    const detail = `${res.stderr || ''}\n${res.stdout || ''}`.trim();
    const isConflict = /CONFLICT|Automatic merge failed/i.test(detail);
    return {
      ok: false,
      code: 10,
      error: isConflict
        ? `${baseBranch} drifted and conflicts with ${branch}; resolve manually in ${branchWt} and re-run tier2-verify`
        : `${baseBranch} drift merge failed for ${branch}: ${detail.split(/\r?\n/)[0] || `exit ${res.status}`}`,
    };
  }
  const mergeTip = shaOf(branchWt, 'HEAD');
  if (runGit(branchWt, ['rev-list', '--parents', '-1', mergeTip]).stdout.trim() !== `${mergeTip} ${branchTip} ${baseShaBefore}`) {
    return { ok: false, code: 3, error: 'Unexpected drift commit; verify and review again' };
  }
  return { ok: true, mergeTip };
}

function tryArchiveOpenSpecChange(targetBaseWt, changeName, { skipArchive = false, skipReason = 'opt-out' } = {}) {
  if (skipArchive || !changeName) return { attempted: false, skippedReason: skipArchive ? skipReason : 'no-change', ...(changeName ? { change: changeName } : {}) };
  const changeDir = path.join(targetBaseWt, 'openspec', 'changes', changeName);
  if (!fs.existsSync(changeDir)) return { attempted: false, skippedReason: 'not-present', change: changeName };
  const res = spawnSync('openspec', ['archive', changeName, '-y', ...(fs.existsSync(path.join(changeDir, 'specs')) ? [] : ['--skip-specs'])], { cwd: targetBaseWt, encoding: 'utf8', timeout: 60_000 });
  if (res.error || res.status !== 0) return { attempted: true, ok: false, change: changeName, error: (res.error?.message || res.stderr || res.stdout || `exit ${res.status}`).trim().slice(0, 240) };
  if (!porcelainRaw(targetBaseWt).trim()) return { attempted: true, ok: true, change: changeName, committed: false };
  const add = runGit(targetBaseWt, ['add', 'openspec']);
  if (add.status !== 0) return { attempted: true, ok: false, change: changeName, error: `git add openspec failed: ${add.stderr.trim()}` };
  const cm = runGit(targetBaseWt, ['commit', '-m', `chore(openspec): archive ${changeName}`]);
  return cm.status !== 0 ? { attempted: true, ok: false, change: changeName, error: `git commit archive failed: ${cm.stderr.trim()}` } : { attempted: true, ok: true, change: changeName, committed: true, archiveSha: shaOf(targetBaseWt, 'HEAD') };
}

// Best-effort and never fatal: archive Paseo workspaces opened on `dirs` (worktrees just removed). Reads both the CLI shape (`workspaceId`, `cwd`) and the protocol shape (`id`, `workspaceDirectory`); PIPELINE_SKIP_PASEO_ARCHIVE=1 opts out.
export function archivePaseoWorkspaces(dirs) {
  const archived = [];
  if (!dirs?.length || process.env.PIPELINE_SKIP_PASEO_ARCHIVE === '1') return archived;
  try {
    const ls = spawnSync('paseo', ['workspace', 'ls', '--json', '--background'], { encoding: 'utf8', timeout: 5000 });
    const listed = ls.error || ls.status !== 0 ? null : JSON.parse(ls.stdout);
    const targets = new Set(dirs.filter(Boolean).map((d) => realOrResolved(d)));
    for (const e of Array.isArray(listed) ? listed : listed?.entries || listed?.workspaces || []) {
      const dir = e?.workspaceDirectory || e?.cwd || e?.projectRootPath, id = e?.id || e?.workspaceId;
      if (typeof dir === 'string' && id && !e.archivedAt && !e.archivingAt && !/^archiv/i.test(e.status) && targets.has(realOrResolved(dir)) && spawnSync('paseo', ['workspace', 'archive', id], { encoding: 'utf8', timeout: 5000 }).status === 0) archived.push(id);
    }
  } catch {}
  return archived;
}

export async function runTier2Merge(argv, { cwd: defaultCwd = process.cwd(), quiet = false, precomputedRisk = null, precomputedVerify = null } = {}) {
  const parsed = parseOrFail({ base: 'value', 'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', 'no-archive': 'boolean', 'defer-review': 'boolean', cwd: 'value', timeout: 'value', 'skip-drift-verify': 'boolean', json: 'boolean' }, argv);
  if (parsed.positional.length !== 1) fail('tier2-merge needs <branch>');
  const branch = parsed.positional[0];
  const timeout = parseTimeout(parsed.options.timeout);
  if (timeout === null) fail('--timeout must be a positive integer');
  const cwd = path.resolve(defaultCwd, parsed.options.cwd || '.');
  const root = repoTopLevel(cwd);
  if (!root) fail(`not a git repository: ${cwd}`, 3);
  const baseBranch = parsed.options.base || 'main';
  const defBranch = defaultBranchOf(root) || 'main';
  const nonDefaultBase = ![defBranch, 'main', 'master'].includes(baseBranch);
  const isSliceOntoFeature = branch.startsWith('slice/') && nonDefaultBase;
  if (branch === baseBranch) fail(`branch and --base cannot both be ${baseBranch}`);
  if (!resolveCommit(root, `refs/heads/${branch}`)) fail(`missing branch ${branch}`, 3);
  const branchWt = (() => { const r = worktreeForBranch(root, branch); return r ? fs.realpathSync(r) : null; })();
  if (branchWt && filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) fail(`branch worktree ${branchWt} has uncommitted changes; commit/clean and re-run tier2-verify`, 3);
  const [branchTip, checkCwd] = [shaOf(root, branch), branchWt || root];
  const absChange = parsed.options['change-dir'] ? path.resolve(checkCwd, parsed.options['change-dir']) : null;
  const relChangeDir = absChange ? relInside(checkCwd, absChange) : null;
  if (absChange && !relChangeDir) fail(`change directory ${absChange} is outside repository ${checkCwd}`, 3);
  const changeName = absChange ? path.basename(absChange) : null;
  const skipArchivePlanned = Boolean(parsed.options['no-archive']) || isSliceOntoFeature;
  const baseCheck = checkBaseWorktreeForMerge({
    root, baseBranch, branch, branchTip, mergeTip: branchTip, wtCwd: checkCwd,
    changeDir: parsed.options['change-dir'] || null, skipArchive: skipArchivePlanned, commandName: 'tier2-merge',
  });
  if (!baseCheck.ok) fail(baseCheck.error, 3);
  const { target: targetBaseWt, baseSha: baseShaBefore, untouchedDirtyFiles } = baseCheck;

  const [{ findReviewSignoff, isSignoffOnlyDescendant, countActiveBlockedReviews }, { scanRepo }, { proveVerifyCommand, runVerifyCommand, discoverPackageVerifyCommands }] = await Promise.all([import('./review-record.mjs'), import('./risk-scan.mjs'), import('./verify-runner.mjs')]);
  const gitCommon = commonGitDir(root);
  const pendingDriftMarker = gitCommon ? path.join(gitCommon, `paseo-tier2-pending-${branch.replace(/[^A-Za-z0-9._-]/g, '_')}`) : null;
  const driftMarker = readDriftMarker(pendingDriftMarker);
  const branchGitDir = branchWt ? gitDirOf(branchWt) : null;
  let receipt = branchGitDir ? readVerifyReceipt(branchGitDir) : null;
  const branchBinding = branchWt ? readChangeBinding(gitDirOf(branchWt)) : readChangeBinding(gitDirOf(checkCwd));
  const requireClosureReceipt = !nonDefaultBase && (Boolean(changeName) || branchBinding?.mode === 'openspec');
  const shaOk = (s, sha) => Boolean(s && s.allVerifyPassed === true && s.closureOk !== false && (!requireClosureReceipt || s.closureRequested === true) && s.tip && (s.tip === sha || isSignoffOnlyDescendant(checkCwd, s.tip, sha, changeName)));
  let validVerify = shaOk(receipt, branchTip);
  if (!validVerify && isSliceOntoFeature && precomputedVerify?.verdict === 'PASS' && precomputedVerify.tip === branchTip) {
    receipt = { tip: branchTip, allVerifyPassed: true, closureOk: true, commands: (precomputedVerify.verifyResults || []).map((r) => r.command) };
    validVerify = true;
  }
  let verifiedPreSyncSha = validVerify ? receipt.tip : null;
  if (!validVerify && driftMarker?.verifiedPreSyncSha && runGit(root, ['merge-base', '--is-ancestor', driftMarker.verifiedPreSyncSha, branchTip]).status === 0 && shaOk(receipt, driftMarker.verifiedPreSyncSha)) { validVerify = true; verifiedPreSyncSha = driftMarker.verifiedPreSyncSha; }
  if (!validVerify) fail(`refusing tier2-merge: missing or stale tier2-verify PASS receipt for ${branch} @ ${branchTip.slice(0, 7)}; run \`pipeline-run.mjs tier2-verify ${baseBranch}\` in its worktree first`, 3);

  const { tipSignoff, validSha: validReviewSha } = resolveDriftSignoff({ signoffCwd: checkCwd, root, relChangeDir, tipSha: branchTip, tipRef: branchWt ? null : branch, driftMarker, mode: 'tier2', findReviewSignoff, branchWt, branch, baseRef: baseBranch });
  if (tipSignoff?.verdict === 'BLOCKED') fail(`Tier 2 review is BLOCKED on ${branch} (${branchTip.slice(0, 7)})`, 3);
  const risk = precomputedRisk || scanRepo({ cwd: checkCwd, base: baseBranch, head: branchTip });
  const activeBlocked = countActiveBlockedReviews({ cwd: checkCwd, branch });
  const canDeferReview = Boolean(parsed.options['defer-review']) && branch.startsWith('slice/') && nonDefaultBase;
  const reviewDeferred = canDeferReview && Boolean(risk.reviewRequired) && !validReviewSha;
  if (!validReviewSha && (risk.reviewRequired || activeBlocked > 0)) {
    if (!(canDeferReview && activeBlocked === 0)) fail(`refusing tier2-merge: missing valid Tier 2 review signoff (PASS or HUMAN_ACCEPT) for risky diff on ${branch} @ ${branchTip.slice(0, 7)}`, 3);
  }
  const activeChange = changeName
    ? { name: changeName, dir: absChange, source: 'explicit' }
    : findOpenSpecChange({ cwd: checkCwd, root, base: baseBranch });
  if (activeChange?.error) fail(`refusing tier2-merge: ${activeChange.error}`, 3);
  if (activeChange?.name) {
    const validated = validateOpenSpecChange({ cwd: checkCwd, name: activeChange.name });
    if (!validated.ok) fail(`refusing tier2-merge: OpenSpec strict validation failed for ${activeChange.name}: ${validated.error}`, 3);
    if (!nonDefaultBase && activeChange.dir) {
      const closure = checkSpecClosure({ cwd: checkCwd, base: baseBranch, head: branchTip, dir: activeChange.dir });
      if (!closure.ok) fail(`refusing tier2-merge: OpenSpec closure check failed for ${activeChange.name}: ${closure.error}`, 3);
    }
  }

  let mergeTip = branchTip;
  let [driftedSynced, driftVerified, driftVerifyResults] = [Boolean(driftMarker), false, []];
  if (runGit(targetBaseWt, ['merge-base', '--is-ancestor', baseShaBefore, branchTip]).status !== 0) {
    if (!branchWt) fail(`${baseBranch} advanced past ${branch} base and ${branch} has no checked-out worktree to sync`, 3);
    if (filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) fail(`branch worktree ${branchWt} is dirty`, 3);
    if (shaOf(branchWt, 'HEAD') !== branchTip) fail('Source changed before drift sync; verify again', 3);
    const sync = syncDriftMerge(branchWt, branchTip, baseShaBefore, { baseBranch, branch });
    if (!sync.ok) fail(sync.error, sync.code);
    mergeTip = sync.mergeTip;
    // A PASS follows its own sync when the merge is a pure auto-merge of the identical patch (cleanDriftMergeCarry): the
    // post-sync Verify below then runs once and lands. Any other change to the reviewed commit is re-verified and
    // re-reviewed first. Baseline-waived receipts stay on that two-phase path: the inline Verify has no base comparison.
    const synced = resolveDriftSignoff({ signoffCwd: checkCwd, root, relChangeDir, tipSha: mergeTip, tipRef: null, driftMarker, mode: 'tier2', findReviewSignoff, branchWt, branch, baseRef: baseBranch });
    if (tipSignoff?.verdict === 'PASS' && !(synced.validSha && !receipt?.baselineWaived)) fail('Drift changed reviewed SHA; verify and review the synchronized commit before merging', 3);
    driftedSynced = true;
    if (pendingDriftMarker) fs.writeFileSync(pendingDriftMarker, `${JSON.stringify({ baseSha: baseShaBefore, verifiedPreSyncSha: driftMarker?.verifiedPreSyncSha || verifiedPreSyncSha || branchTip, signedPreSyncSha: driftMarker?.signedPreSyncSha || validReviewSha || branchTip, verifyCommands: receipt?.commands || [] })}\n`);
  }
  if (driftedSynced) {
    if (parsed.options['skip-drift-verify']) { if (pendingDriftMarker && fs.existsSync(pendingDriftMarker)) fs.unlinkSync(pendingDriftMarker); }
    else {
      if (!branchWt) fail(`pending post-drift Verify requires a checked-out worktree for ${branch}`, 3);
      if (filterDirtyPorcelain(porcelainRaw(branchWt)).realDirtyLines.length > 0) fail(`branch worktree ${branchWt} is dirty; commit or clean changes before retrying tier2-merge`, 3);
      let cmds = [...(parsed.options.verify ?? [])];
      if (!cmds.length && receipt?.commands?.length) cmds = [...receipt.commands];
      if (!cmds.length && driftMarker?.verifyCommands?.length) cmds = [...driftMarker.verifyCommands];
      if (!cmds.length && parsed.options['auto-verify']) cmds = discoverPackageVerifyCommands(branchWt, baseBranch);
      const unprovable = cmds.map((c) => ({ c, ...proveVerifyCommand(c) })).filter((r) => !r.ok);
      if (!cmds.length || unprovable.length) fail(`synced ${baseBranch} drift into ${branch}, but refusing to fast-forward ${baseBranch} unverified (${!cmds.length ? 'no Verify commands found' : `unprovable Verify: ${unprovable.map((u) => u.c).join(', ')}`})`, 20);
      for (const cmd of cmds) {
        const res = await runVerifyCommand(cmd, { cwd: branchWt, timeout, streamToStdout: !quiet && !parsed.options.json });
        driftVerifyResults.push({ command: cmd, ok: res.ok, status: res.status, durationMs: res.durationMs });
        if (!res.ok) fail(`synced ${baseBranch} drift into ${branch}, but post-sync Verify failed (command=${cmd}, status=${res.status}); ${baseBranch} was NOT updated`, 20);
      }
      if (branchGitDir && receipt) try { writeVerifyReceipt(branchGitDir, { ...receipt, tip: mergeTip, verifyResults: driftVerifyResults.map((r) => ({ command: r.command, ok: r.ok, status: r.status, durationMs: r.durationMs })), at: Date.now() }); } catch {}
      if (pendingDriftMarker && fs.existsSync(pendingDriftMarker)) fs.unlinkSync(pendingDriftMarker);
      driftVerified = true;
    }
  }
  if (shaOf(root, `refs/heads/${branch}`) !== mergeTip || shaOf(targetBaseWt, 'HEAD') !== baseShaBefore || headBranchOf(targetBaseWt) !== baseBranch) {
    fail('Source or target changed during merge; verify and review again', 3);
  }
  // Re-read the base worktree at landing time: Verify took minutes, so its dirty state may have changed since the early check.
  const landingCheck = checkBaseWorktreeForMerge({
    root, baseBranch, branch, branchTip: mergeTip, mergeTip, wtCwd: checkCwd,
    changeDir: parsed.options['change-dir'] || null, skipArchive: skipArchivePlanned, commandName: 'tier2-merge',
  });
  if (!landingCheck.ok) fail(landingCheck.error, 3);
  const landing = landOnBase(targetBaseWt, mergeTip, { baseBranch, branch, autostashFiles: landingCheck.autostashFiles });
  if (!landing.baseUpdated) fail(landing.error, 1);
  const mergedSha = shaOf(targetBaseWt, 'HEAD');
  // Persist verified receipt in commonGitDir so pre-push can verify even after --cleanup removes the branch worktree.
  if (!nonDefaultBase && gitCommon && receipt) {
    try { writeVerifyReceipt(gitCommon, { ...receipt, tip: mergedSha, at: Date.now() }); } catch {}
  }
  const archiveTarget = activeChange?.name || changeName || (() => { const names = new Set(); for (const rel of diffNamesZ(targetBaseWt, [`${baseShaBefore}..${mergedSha}`])) { const m = rel.replace(/\\/g, '/').match(/^openspec\/changes\/([^/]+)\//); if (m && m[1] !== 'archive') names.add(m[1]); } return names.size === 1 ? [...names][0] : null; })();
  const skipArchive = Boolean(parsed.options['no-archive']) || isSliceOntoFeature;
  const archive = tryArchiveOpenSpecChange(targetBaseWt, archiveTarget, { skipArchive, skipReason: isSliceOntoFeature ? 'slice-to-feature' : 'opt-out' });
  if (archive.attempted && archive.ok) for (const dir of [targetBaseWt, checkCwd, branchWt].filter(Boolean)) clearChangeBinding(gitDirOf(dir), { allowInternal: true });
  const baseDirtyNote = landing.autostash
    ? landing.autostash.reapplied === true
      ? `, autostashed ${landing.autostash.files} overlapping dirty file(s) in the ${baseBranch} worktree and re-applied them cleanly`
      : landing.autostash.reapplied === 'unstaged'
        ? `, landed; the ${baseBranch} worktree's changes were re-applied unstaged and their staged state is kept in stash ${landing.autostash.stashSha.slice(0, 7)}`
        : `, landed; re-applying the ${baseBranch} worktree's stashed changes needs attention (stash kept: ${landing.autostash.stashSha.slice(0, 7)}${landing.autostash.detail ? ` — ${landing.autostash.detail}` : ''})`
    : untouchedDirtyFiles.length ? `, preserved ${untouchedDirtyFiles.length} unrelated dirty file(s)` : '';
  const payload = {
    ok: true, branch, base: baseBranch, rollbackSha: baseShaBefore, mergedSha, driftedSynced, driftVerified, driftVerifyResults,
    ...(landing.autostash ? { baseAutostash: landing.autostash } : untouchedDirtyFiles.length ? { untouchedBaseDirtyFiles: untouchedDirtyFiles } : {}),
    ...(reviewDeferred ? { reviewDeferred: true } : {}), archive,
  };
  if (!quiet) emitOut(parsed.options.json, payload, () => console.log(`tier2-merge ok: ${branch} -> ${baseBranch} @ ${mergedSha.slice(0, 7)} (rollback=${baseShaBefore.slice(0, 7)}${driftedSynced ? `, synced drift & verified (${driftVerifyResults.length} cmd)` : ''}${baseDirtyNote}${archive.attempted ? `, archive=${archive.ok ? 'ok' : 'warn'}` : ''})`));
  return { status: 0, data: payload };
}

export async function runTier2Ship(argv, { cwd: defaultCwd = process.cwd(), quiet = false } = {}) {
  const parsed = parseOrFail({ base: 'value', branch: 'value', 'change-dir': 'value', verify: 'repeat', 'auto-verify': 'boolean', 'no-fail-fast': 'boolean', 'auto-review': 'boolean', 'no-archive': 'boolean', cleanup: 'boolean', 'keep-branch': 'boolean', 'defer-review': 'boolean', 'contract-none': 'value', 'allow-preexisting-baseline-fail': 'value', closure: 'boolean', fast: 'boolean', incremental: 'boolean', cwd: 'value', timeout: 'value', 'skip-drift-verify': 'boolean', 'no-cache': 'boolean', json: 'boolean' }, argv);
  if (parsed.positional.length > 1) fail('Usage: pipeline-run.mjs tier2-ship [<base>] [options]');
  const root = repoTopLevel(path.resolve(defaultCwd, parsed.options.cwd || '.'));
  if (!root) fail(`not a git repository: ${parsed.options.cwd || defaultCwd}`, 3);
  const branch = parsed.options.branch || headBranchOf(root);
  const wtCwd = realOrResolved((parsed.options.branch ? worktreeForBranch(root, branch) : root) || root);
  const defBranch = defaultBranchOf(wtCwd) || 'main';
  const baseBranch = parsed.positional[0] || parsed.options.base || defBranch;
  if (!branch || branch === baseBranch) fail(`tier2-ship must target a feature branch distinct from ${baseBranch}`, 3);

  const nonDefaultBase = ![defBranch, 'main', 'master'].includes(baseBranch);
  const isSliceOntoFeature = branch.startsWith('slice/') && nonDefaultBase;
  // Resolved while the branch worktree still exists: --cleanup may remove it before the last event, and the telemetry row's `repo` must stay the primary repository name.
  const originRoot = realOrResolved(primaryWorktree(wtCwd) || root);
  const emitShip = (ok, stage, extra = {}) => emitTelemetry({ event: 'tier2_ship', ok, stage, branch, base: baseBranch, cwd: originRoot, ...extra });
  const shipMergeFailed = (status, error) => {
    const out = { ok: false, stage: 'tier2-merge', branch, base: baseBranch, verify: null, merge: null, error };
    if (!quiet) emitOut(parsed.options.json, out, () => console.error(`[tier2-ship] tier2-merge failed: ${out.error}`));
    emitShip(false, 'tier2-merge');
    return { status, data: out };
  };

  // Fail-fast: reuse the single base worktree overlap guard before spending time on verify. A conflicting overlap stops
  // here with nothing modified; a reconcilable one rides along via autostash at landing time.
  const preTip = shaOf(wtCwd, branch) || shaOf(wtCwd, 'HEAD');
  const preCheck = checkBaseWorktreeForMerge({
    root, baseBranch, branch,
    branchTip: preTip, mergeTip: preTip,
    wtCwd, changeDir: parsed.options['change-dir'] || null,
    skipArchive: Boolean(parsed.options['no-archive']) || isSliceOntoFeature,
    commandName: 'tier2-ship', requireCheckout: false,
  });
  if (!preCheck.ok) {
    const out = { ok: false, stage: 'precheck', reasonCode: preCheck.reasonCode, nextAction: preCheck.nextAction, branch, base: baseBranch, overlappingFiles: preCheck.overlaps, verify: null, merge: null, error: `[pipeline-run] ${preCheck.error}` };
    if (!quiet) emitOut(parsed.options.json, out, () => console.error(`[tier2-ship] stopped at precheck: reasonCode=${preCheck.reasonCode}\n${out.error}\nNEXT: ${preCheck.nextAction}`));
    emitShip(false, 'precheck', { reasonCode: preCheck.reasonCode });
    return { status: 3, data: out };
  }

  // Sync drift BEFORE Verify so the gate runs once, on the exact tree the base branch will receive.
  let preSyncedDrift = false;
  if (headBranchOf(wtCwd) === branch) {
    const wtCtx = repoContext(wtCwd);
    const gitCommon = commonGitDir(root);
    const pendingDriftMarker = gitCommon ? path.join(gitCommon, `paseo-tier2-pending-${branch.replace(/[^A-Za-z0-9._-]/g, '_')}`) : null;
    const hasPendingDrift = Boolean(readDriftMarker(pendingDriftMarker));
    const wtClean = filterDirtyPorcelain(porcelainRaw(wtCwd)).realDirtyLines.length === 0;
    const rawBaseWt = worktreeForBranch(root, baseBranch) || (headBranchOf(root) === baseBranch ? root : null);
    const targetBaseWt = rawBaseWt ? realOrResolved(rawBaseWt) : null;
    if (wtCtx && !wtCtx.isPrimary && !hasPendingDrift && wtClean && targetBaseWt) {
      const branchTip = shaOf(wtCwd, 'HEAD');
      const baseShaBefore = shaOf(targetBaseWt, baseBranch);
      if (branchTip && baseShaBefore && runGit(targetBaseWt, ['merge-base', '--is-ancestor', baseShaBefore, branchTip]).status !== 0) {
        const absChange = parsed.options['change-dir'] ? path.resolve(wtCwd, parsed.options['change-dir']) : null;
        const explicitRelChange = absChange ? relInside(wtCwd, absChange) : null;
        const changeValid = !absChange || Boolean(explicitRelChange);
        const foundChange = changeValid ? (absChange ? { dir: absChange } : findOpenSpecChange({ cwd: wtCwd, root: wtCwd, base: baseBranch })) : { error: 'outside repo' };
        const relChangeDir = foundChange && !foundChange.error && foundChange.dir ? (explicitRelChange || relInside(wtCwd, foundChange.dir)) : null;
        if (!foundChange?.error) {
          const { findReviewSignoff } = await import('./review-record.mjs');
          const { tipSignoff } = resolveDriftSignoff({ signoffCwd: wtCwd, root, relChangeDir, tipSha: branchTip, tipRef: null, driftMarker: null, mode: 'tier2', findReviewSignoff, branchWt: wtCwd, branch, baseRef: baseBranch });
          // A BLOCKED tip keeps its SHA (findings and budget stay anchored). A HUMAN_ACCEPT tip keeps the merge-time
          // sync, where the recorded acceptance survives any clean sync. PASS is re-evaluated on the synced tip by
          // tier2-verify: carried while the branch patch is identical, scoped review otherwise.
          if (!['BLOCKED', 'HUMAN_ACCEPT'].includes(tipSignoff?.verdict)) {
            if (shaOf(wtCwd, 'HEAD') !== branchTip) return shipMergeFailed(3, '[pipeline-run] Source changed before drift sync; verify again');
            const sync = syncDriftMerge(wtCwd, branchTip, baseShaBefore, { baseBranch, branch });
            if (!sync.ok) return shipMergeFailed(sync.code, `[pipeline-run] ${sync.error}`);
            preSyncedDrift = true;
          }
        }
      }
    }
  }

  const shared = [...(parsed.options['change-dir'] ? ['--change-dir', parsed.options['change-dir']] : []), ...((parsed.options.verify ?? []).flatMap((v) => ['--verify', v])), ...(parsed.options['auto-verify'] ? ['--auto-verify'] : []), ...(parsed.options.timeout !== undefined ? ['--timeout', String(parsed.options.timeout)] : [])];
  const verifyOnly = [
    ...(parsed.options['contract-none'] !== undefined ? ['--contract-none', String(parsed.options['contract-none'])] : []),
    ...(parsed.options['allow-preexisting-baseline-fail'] !== undefined ? ['--allow-preexisting-baseline-fail', String(parsed.options['allow-preexisting-baseline-fail'])] : []),
    ...(parsed.options.closure ? ['--closure'] : []),
    ...(parsed.options.fast ? ['--fast'] : []),
    ...(parsed.options.incremental ? ['--incremental'] : []),
    ...(parsed.options['defer-review'] ? ['--defer-review'] : []),
  ];
  const verifyArgs = [baseBranch, ...shared, ...verifyOnly, ...['no-fail-fast', 'auto-review', 'no-cache'].filter((f) => parsed.options[f]).map((f) => `--${f}`), '--cwd', wtCwd, '--json'];
  const verifyRes = await (await import('../tier2-verify.mjs')).runTier2Verify(verifyArgs, { cwd: wtCwd, quiet: true });
  const verifyData = verifyRes.data;
  if (verifyRes.status !== 0 || verifyData?.verdict !== 'PASS') {
    const reasonCode = verifyData?.reasonCode || (verifyData?.verdict === 'REVIEW_REQUIRED' ? 'REVIEW_REQUIRED' : 'VERIFY_FAILED');
    const nextAction = verifyData?.nextAction || null;
    const out = { ok: false, stage: 'tier2-verify', reasonCode, ...(nextAction ? { nextAction } : {}), branch, base: baseBranch, verdict: verifyData?.verdict || 'FAIL', verify: verifyData, ...(preSyncedDrift ? { preSyncedDrift: true } : {}), ...(verifyRes.stderr ? { error: verifyRes.stderr } : {}) };
    if (!quiet) emitOut(parsed.options.json, out, () => {
      console.error(`[tier2-ship] stopped at tier2-verify: verdict=${out.verdict} reasonCode=${reasonCode}`);
      if (verifyRes.stderr) console.error(verifyRes.stderr);
      if (verifyData?.specClosure && !verifyData.specClosure.ok) console.error(`  closure: ${verifyData.specClosure.error}`);
      for (const r of verifyData?.verifyResults || []) if (!r.ok) console.error(`  failed cmd: ${r.command}${r.failingTests?.length ? ` (${r.failingTests.length} failing test(s): ${r.failingTests.slice(0, 5).join(', ')})` : ''}`);
      for (const adv of verifyData?.advisories || []) if (/^(PRE_EXISTING_BASELINE_FAIL|BASELINE_COMPARE_REJECTED|REVIEW_CARRIED_CLEAN_MERGE|SCOPED_MERGE_REVIEW)/.test(adv)) console.error(`  ${adv}`);
      if (nextAction) console.error(`NEXT: ${nextAction}`);
      for (const a of verifyData?.nextActions || []) if (a.briefCmd) console.error(`NEXT: ${a.briefCmd} -> ${a.recordCmd}`);
    });
    emitShip(false, 'tier2-verify', { reasonCode, verdict: out.verdict });
    return { status: verifyRes.status || 1, data: out };
  }
  try {
    const mergeRes = await runTier2Merge([branch, '--base', baseBranch, ...shared, ...(parsed.options['skip-drift-verify'] ? ['--skip-drift-verify'] : []), ...(parsed.options['no-archive'] ? ['--no-archive'] : []), ...(parsed.options['defer-review'] ? ['--defer-review'] : []), '--cwd', wtCwd, '--json'], { cwd: wtCwd, quiet: true, precomputedRisk: verifyData.risk || null, precomputedVerify: verifyData });
    let cleanupInfo = null;
    if (parsed.options.cleanup) {
      const realOrigin = originRoot;
      const realWt = realOrResolved(wtCwd);
      const removedSnapshotPaths = [];
      if (!nonDefaultBase) {
        for (const wt of listWorktreesMaybe(realOrigin)) {
          if (wt.branch || !wt.path || realOrResolved(wt.path) === realOrigin) continue;
          const snapGitDir = gitDirOf(wt.path);
          if (!snapGitDir) continue;
          let g = null;
          try { g = JSON.parse(fs.readFileSync(path.join(snapGitDir, 'paseo-task-guard.json'), 'utf8')); } catch {}
          if (g?.readOnly === true && g?.taskId?.startsWith('review:') && g?.reviewBranch === branch) {
            if (wt.prunable || filterDirtyPorcelain(porcelainRaw(wt.path)).realDirtyLines.length === 0) {
              if (runGit(realOrigin, ['worktree', 'remove', wt.path]).status === 0) removedSnapshotPaths.push(wt.path);
            }
          }
        }
      }
      if (realWt !== realOrigin && runGit(realOrigin, ['merge-base', '--is-ancestor', branch, baseBranch]).status === 0) {
        const rmWt = runGit(realOrigin, ['worktree', 'remove', realWt]);
        // `git branch -d` only (never `-D`): ancestry is re-checked after the removal, and Git itself still refuses anything unmerged.
        const deletable = rmWt.status === 0 && !parsed.options['keep-branch'] && ![baseBranch, defBranch, 'main', 'master'].includes(branch);
        const del = deletable && runGit(realOrigin, ['merge-base', '--is-ancestor', branch, baseBranch]).status === 0 ? runGit(realOrigin, ['branch', '-d', branch]) : { status: 1, stderr: deletable ? 'not-ancestor' : '' };
        cleanupInfo = { removedWorktree: rmWt.status === 0, deletedBranch: del.status === 0, ...(rmWt.status !== 0 ? { error: rmWt.stderr.trim() } : {}), ...(del.stderr.trim() ? { branchError: (del.stderr.trim() || del.stdout.trim()).slice(0, 240) } : {}), ...(removedSnapshotPaths.length ? { removedSnapshots: removedSnapshotPaths.length, removedSnapshotPaths } : {}) };
      } else {
        cleanupInfo = { removedWorktree: false, ...(removedSnapshotPaths.length ? { removedSnapshots: removedSnapshotPaths.length, removedSnapshotPaths } : {}), skippedReason: realWt === realOrigin ? 'primary-worktree' : 'not-ancestor' };
      }
      if (cleanupInfo.removedWorktree || removedSnapshotPaths.length) cleanupInfo.prunedMetadata = runGit(realOrigin, ['worktree', 'prune']).status === 0;
      cleanupInfo.archivedWorkspaces = archivePaseoWorkspaces([...(cleanupInfo.removedWorktree ? [realWt] : []), ...removedSnapshotPaths]);
    }
    const resetHint = !nonDefaultBase ? 'Change closed on base branch. Continue next intent on a new feat/* worktree; start a fresh session via handoff-progress.md only when context approaches compaction.' : null;
    const out = { ok: true, stage: 'shipped', branch, base: baseBranch, ...(preSyncedDrift ? { preSyncedDrift: true } : {}), ...(cleanupInfo ? { cleanup: cleanupInfo } : {}), ...(resetHint ? { resetHint } : {}), verify: verifyData, merge: mergeRes.data };
    if (!quiet) emitOut(parsed.options.json, out, () => {
      console.log(`tier2-ship ok: ${branch} -> ${baseBranch} @ ${mergeRes.data.mergedSha?.slice(0, 7) || 'HEAD'} (verify=${verifyData.verdict}${preSyncedDrift ? ', drift synced before verify' : ''}${mergeRes.data.baseAutostash ? `, base autostash reapplied=${mergeRes.data.baseAutostash.reapplied}` : ''}${cleanupInfo?.removedWorktree ? ', worktree removed' : ''}${cleanupInfo?.removedSnapshots ? `, snapshots removed=${cleanupInfo.removedSnapshots}` : ''}${cleanupInfo?.deletedBranch ? ', branch deleted' : cleanupInfo?.branchError ? `, branch kept: ${cleanupInfo.branchError.split(/\r?\n/)[0]}` : ''}${cleanupInfo?.archivedWorkspaces?.length ? `, paseo workspaces archived=${cleanupInfo.archivedWorkspaces.length}` : ''})`);
      const stash = mergeRes.data.baseAutostash;
      if (stash && stash.reapplied !== true) console.error(stash.reapplied === 'unstaged'
        ? `WARN: uncommitted changes in the ${baseBranch} worktree were re-applied without their staged state; that state is kept in stash ${stash.stashSha.slice(0, 7)}.`
        : `WARN: uncommitted changes in the ${baseBranch} worktree were set aside for the fast-forward and could not be re-applied automatically; they are kept in stash ${stash.stashSha.slice(0, 7)} — resolve there with \`git stash pop\`.`);
      if (resetHint) console.log(resetHint);
    });
    emitShip(true, 'shipped');
    return { status: 0, data: out };
  } catch (err) {
    const msg = err instanceof CliFail ? `[pipeline-run] ${err.message}` : (err.message || 'tier2-merge failed');
    const out = { ok: false, stage: 'tier2-merge', branch, base: baseBranch, verify: verifyData, merge: null, error: msg };
    if (!quiet) emitOut(parsed.options.json, out, () => console.error(`[tier2-ship] tier2-merge failed: ${out.error}`));
    emitShip(false, 'tier2-merge');
    return { status: err instanceof CliFail ? err.code : 1, data: out };
  }
}

export async function runEscalateTier2(argv, { quiet = false } = {}) {
  const parsed = parseOrFail({ into: 'value', branch: 'value', path: 'value', cwd: 'value', hydrate: 'boolean', json: 'boolean' }, argv);
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  let [primaryRoot, wtPath, slug, branch, isInto] = [null, null, null, null, Boolean(parsed.options.into)];
  if (isInto) {
    if (parsed.options.branch || parsed.options.path) fail('--into cannot be combined with --branch or --path');
    if (parsed.positional.length > 1) fail('Usage: pipeline-run.mjs escalate-tier2 [<slug>] --into <existing-worktree> [--cwd <dir>] [--hydrate] [--json]');
    const cand = path.resolve(cwd, parsed.options.into);
    if (!fs.existsSync(cand)) fail(`target worktree does not exist: ${cand}`);
    const wtCtx = repoContext(cand);
    if (!wtCtx) fail(`not a git repository: ${cand}`);
    if (wtCtx.isPrimary) fail(`--into target must be a linked worktree, got primary checkout (${wtCtx.root})`);
    if (filterDirtyPorcelain(porcelainRaw(wtCtx.root)).realDirtyLines.length > 0) fail(`target linked worktree ${wtCtx.root} must be clean before pulling primary changes`, 3);
    const rawPrimary = primaryWorktree(wtCtx.root);
    if (!rawPrimary) fail(`cannot locate primary checkout for ${wtCtx.root}`);
    [primaryRoot, wtPath, slug, branch] = [fs.realpathSync(rawPrimary), wtCtx.root, parsed.positional[0] || wtCtx.branch || path.basename(wtCtx.root), wtCtx.branch || null];
  } else {
    [slug] = parsed.positional;
    if (!slug || parsed.positional.length > 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) fail('Usage: pipeline-run.mjs escalate-tier2 <slug> [--branch <name>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]');
    const ctx = repoContext(cwd);
    if (!ctx) fail(`not a git repository: ${cwd}`);
    if (!ctx.isPrimary) fail(`already in linked worktree (${ctx.root})`);
    primaryRoot = ctx.root;
    branch = parsed.options.branch || `feat/${slug}`;
    if (resolveCommit(ctx.root, `refs/heads/${branch}`)) fail(`branch already exists: ${branch}`);
    wtPath = path.resolve(parsed.options.path || path.join(path.dirname(ctx.root), `${path.basename(ctx.root)}-wt-${slug}`));
    if (fs.existsSync(wtPath)) fail(`worktree path already exists: ${wtPath}`);
  }
  const baseSha = shaOf(primaryRoot, 'HEAD');
  if (!baseSha) fail(`cannot resolve HEAD in ${primaryRoot}`);
  const stRes = runGit(primaryRoot, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (stRes.status !== 0) fail(`git status failed: ${stRes.stderr}`);
  const [migratedSet, deletedSet, untrackedFiles] = [new Set(), new Set(), []];
  let hasTracked = false;
  const parts = (stRes.stdout || '').split('\0').filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    const [code, fp] = [parts[i].slice(0, 2), parts[i].slice(3)];
    if (code === '??') { migratedSet.add(fp); untrackedFiles.push(fp); continue; }
    hasTracked = true;
    if (code[0] === 'R' || code[0] === 'C') { const from = parts[++i]; if (code[0] === 'R' && from) deletedSet.add(from); }
    let exists = false; try { fs.lstatSync(path.join(primaryRoot, fp)); exists = true; } catch {}
    if (exists) { migratedSet.add(fp); deletedSet.delete(fp); } else { deletedSet.add(fp); migratedSet.delete(fp); }
  }
  const [migratedFiles, deletedFiles] = [[...migratedSet].sort(), [...deletedSet].sort()];
  if (isInto) {
    const wtHead = shaOf(wtPath, 'HEAD');
    if (wtHead && wtHead !== baseSha) {
      const wtChanged = new Set(diffNamesZ(wtPath, [`${baseSha}..${wtHead}`]));
      const conflicts = [...migratedFiles, ...deletedFiles].filter((r) => wtChanged.has(r));
      if (conflicts.length) fail(`refusing --into migration: target worktree ${branch || wtPath} already modified overlapping file(s): ${conflicts.join(', ')}`);
    }
  } else {
    const wtAdd = runGit(primaryRoot, ['worktree', 'add', '-q', '-b', branch, wtPath, 'HEAD']);
    if (wtAdd.status !== 0) fail(`git worktree add failed: ${wtAdd.stderr || wtAdd.stdout}`, 1);
    wtPath = fs.realpathSync(wtPath);
  }
  for (const rel of migratedFiles) {
    const [src, dst] = [path.join(primaryRoot, rel), path.join(wtPath, rel)];
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    const st = fs.lstatSync(src);
    if (st.isSymbolicLink()) { const t = fs.readlinkSync(src); try { fs.unlinkSync(dst); } catch {} fs.symlinkSync(t, dst); }
    else { fs.copyFileSync(src, dst); fs.chmodSync(dst, st.mode & 0o777); }
  }
  for (const rel of deletedFiles) fs.rmSync(path.join(wtPath, rel), { force: true });
  for (const rel of untrackedFiles) fs.rmSync(path.join(primaryRoot, rel), { force: true });
  if (hasTracked) { const r = runGit(primaryRoot, ['reset', '--hard', '-q', 'HEAD']); if (r.status !== 0) fail(`git reset --hard HEAD failed in primary ${primaryRoot}: ${r.stderr}`, 1); }
  const hydrated = parsed.options.hydrate ? hydrateWorktree(wtPath) : null;
  const result = { ok: true, ...(isInto ? { mode: 'into' } : {}), slug, branch, worktree: wtPath, primary: primaryRoot, baseSha, migratedFiles, deletedFiles, hydrated };
  if (!quiet) emitOut(parsed.options.json, result, () => console.log(`escalate-tier2${isInto ? ' --into' : ''} ok: ${isInto ? `${branch || wtPath} <- ${primaryRoot}` : `${branch} -> ${result.worktree}`} (base=${baseSha.slice(0, 7)}, migrated=${migratedFiles.length}, deleted=${deletedFiles.length})`));
  return { status: 0, data: result };
}

export async function runQuickFix(argv, { quiet = false } = {}) {
  const parsed = parseOrFail({ 'into-branch': 'value', path: 'value', cwd: 'value', hydrate: 'boolean', json: 'boolean' }, argv);
  const [slug] = parsed.positional;
  if (!slug || parsed.positional.length > 1 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug)) fail('Usage: pipeline-run.mjs quick-fix <slug> [--into-branch <feat>] [--path <dir>] [--cwd <dir>] [--hydrate] [--json]');
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  const ctx = repoContext(cwd);
  if (!ctx) fail(`not a git repository: ${cwd}`, 3);
  const primaryRoot = realOrResolved(primaryWorktree(ctx.root) || ctx.root);
  const defBranch = defaultBranchOf(primaryRoot) || 'main';
  const branch = `fix/${slug}`;
  if (resolveCommit(primaryRoot, `refs/heads/${branch}`)) fail(`branch already exists: ${branch}`);
  const wtPath = path.resolve(parsed.options.path || path.join(path.dirname(primaryRoot), `${path.basename(primaryRoot)}-fix-${slug}`));
  if (fs.existsSync(wtPath)) fail(`worktree path already exists: ${wtPath}`);
  const originatingBranch = parsed.options['into-branch'] || (!ctx.isPrimary && ctx.branch && ctx.branch !== defBranch ? ctx.branch : null);

  const add = runGit(primaryRoot, ['worktree', 'add', '-q', '-b', branch, wtPath, defBranch]);
  if (add.status !== 0) fail(`git worktree add failed: ${add.stderr || add.stdout}`, 1);
  const realWt = fs.realpathSync(wtPath);
  const bindingPath = writeChangeBinding(gitDirOf(realWt), { mode: 'none', reason: 'blocking-infra-hotfix' });
  ensureManagedGitHooks(primaryRoot);
  const hydrated = parsed.options.hydrate ? hydrateWorktree(realWt) : null;
  const nextSteps = [
    `1. Fix & test in ${realWt} (${branch}), commit cleanly (for stale test alignment after UI/spec changes, update tests to match current behavior rather than adding legacy product hacks).`,
    `2. Ship to ${defBranch}: node "$PIPELINE_HOME/pipeline-run.mjs" tier2-ship ${defBranch} --cwd ${JSON.stringify(realWt)} --auto-verify --cleanup`,
    ...(originatingBranch ? [`3. Sync ${defBranch} back into ${originatingBranch}: git merge ${defBranch}`] : []),
  ];
  const result = { ok: true, slug, branch, base: defBranch, worktree: realWt, primary: primaryRoot, originatingBranch, bindingPath, hydrated, nextSteps };
  if (!quiet) emitOut(parsed.options.json, result, () => console.log(`[quick-fix] ${branch} ready at ${realWt} (base=${defBranch}, bound=none)\n${nextSteps.join('\n')}`));
  return { status: 0, data: result };
}
