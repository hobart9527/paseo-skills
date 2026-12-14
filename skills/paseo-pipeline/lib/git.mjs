// Shared Git helpers: single invocation wrapper + NUL-delimited worktree/diff/metadata discovery.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realOrResolved, filterDirtyPorcelain, isDocPath } from './paths.mjs';
import { isPathWithinScopes } from './hook-core.mjs';

/**
 * Run git and return the raw result (`status`, `stdout`, `stderr`, `error`).
 * `cwd` may be undefined to inherit the current directory.
 */
export function runGit(cwd, args, { input, maxBuffer, encoding = 'utf8', env } = {}) {
  return spawnSync('git', args, {
    cwd, encoding,
    ...(input === undefined ? {} : { input }),
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
    ...(env === undefined ? {} : { env }),
  });
}

/** Trimmed stdout on success, `null` on any failure. For read-only probes. */
export function gitMaybe(cwd, args) {
  const result = runGit(cwd, args);
  return result.status === 0 ? result.stdout.trim() : null;
}

/**
 * Parse `git worktree list --porcelain -z` into `{ path, branch, prunable }` records.
 * Uses NUL-delimited records so worktree paths containing spaces or newlines never truncate.
 */
export function listWorktrees(cwd) {
  const result = runGit(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (result.error || result.status !== 0) {
    throw new Error(`git worktree list failed: ${(result.stderr || result.error?.message || '').trim()}`);
  }
  const trees = [];
  let current = null;
  for (const field of result.stdout.split('\0')) {
    if (field === '') {
      current = null;
      continue;
    }
    if (field.startsWith('worktree ')) {
      current = { path: field.slice('worktree '.length), branch: null, prunable: false };
      trees.push(current);
    } else if (current && field.startsWith('branch ')) {
      current.branch = field.slice('branch '.length).replace(/^refs\/heads\//, '');
    } else if (current && (field === 'prunable' || field.startsWith('prunable '))) {
      current.prunable = true;
    }
  }
  return trees;
}

export function listWorktreesMaybe(cwd) {
  try { return listWorktrees(cwd); } catch { return []; }
}

export function worktreeForBranch(cwd, branch) {
  return listWorktreesMaybe(cwd).find((tree) => tree.branch === branch)?.path ?? null;
}

/** Primary repository checkout (first `git worktree list` entry), or `null` outside Git. */
export function primaryWorktree(cwd) {
  return listWorktreesMaybe(cwd)[0]?.path ?? null;
}

export function resolveGitPathDir(cwd, flag) {
  const abs = runGit(cwd, ['rev-parse', '--path-format=absolute', flag]);
  if (abs.status === 0 && abs.stdout.trim()) return realOrResolved(abs.stdout.trim());
  const rel = runGit(cwd, ['rev-parse', flag]);
  if (rel.status !== 0 || !rel.stdout.trim()) return null;
  const v = rel.stdout.trim();
  return realOrResolved(path.isAbsolute(v) ? v : (cwd ? path.resolve(cwd, v) : path.resolve(v)));
}

export const gitDirOf = (cwd) => resolveGitPathDir(cwd, '--git-dir');
export const commonGitDir = (cwd) => resolveGitPathDir(cwd, '--git-common-dir');

export function repoTopLevel(cwd) {
  const out = gitMaybe(cwd, ['rev-parse', '--show-toplevel']);
  return out ? realOrResolved(out) : null;
}

export function resolveCommit(cwd, ref) {
  const raw = String(ref || '').trim();
  return raw ? gitMaybe(cwd, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`]) : null;
}

export function defaultBranchOf(cwd) {
  return ['main', 'master'].find((name) => runGit(cwd, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).status === 0);
}

export function diffNamesZ(cwd, args) {
  const res = runGit(cwd, ['diff', '--no-renames', '--name-only', '-z', ...args]);
  return res.status === 0 ? res.stdout.split('\0').filter(Boolean) : [];
}

export function commitFilesZ(cwd, commit) {
  const res = runGit(cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit]);
  return res.status === 0 ? res.stdout.split('\0').filter(Boolean) : null;
}

export function commitTrailers(cwd, commit, key) {
  return (gitMaybe(cwd, ['show', '-s', `--format=%(trailers:key=${key},valueonly)`, commit]) || '')
    .split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
}

export const porcelainRaw = (cwd) => runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout || '';

/** Parse `git diff --name-status -z` output into `{ status, file, from? }` entries. */
export function parseNameStatusZ(raw) {
  const tokens = String(raw || '').split('\0').filter((t) => t.length > 0);
  const out = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const kind = tokens[i][0];
    if (kind === 'R' || kind === 'C') {
      const from = tokens[++i];
      const to = tokens[++i];
      if (to) out.push({ status: kind, file: to, from });
    } else {
      const file = tokens[++i];
      if (file) out.push({ status: kind, file });
    }
  }
  return out;
}

const isOverlapTrackable = (file) => {
  const norm = String(file || '').replace(/\\/g, '/').replace(/^\.\//, '');
  return Boolean(norm) && !norm.startsWith('openspec/') && !norm.startsWith('.superpowers/') && !isDocPath(norm);
};

function dirtyPathsForWorktree(wtPath) {
  const { realDirtyLines } = filterDirtyPorcelain(porcelainRaw(wtPath));
  const out = [];
  for (const line of realDirtyLines) {
    let raw = line.slice(3).trim();
    if (raw.includes(' -> ')) raw = raw.split(' -> ').at(-1).trim();
    if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) raw = raw.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    if (raw) out.push(raw.replace(/\\/g, '/'));
  }
  return out;
}

/**
 * Cross-worktree active file overlap radar: compares `targetFiles` (or current worktree's diff vs `base`)
 * against committed + dirty files in all other live worktrees of the same repository.
 */
export function detectWorktreeOverlaps({ cwd = process.cwd(), base = null, targetFiles = null } = {}) {
  const currentRoot = repoTopLevel(cwd);
  if (!currentRoot) return { base: base || null, currentWorktree: null, checkedWorktrees: 0, overlaps: [] };
  const trees = listWorktreesMaybe(currentRoot).filter((wt) => !wt.prunable && wt.path && fs.existsSync(wt.path));
  const baseRef = base || defaultBranchOf(currentRoot) || 'HEAD';
  const primaryRoot = trees[0]?.path ? realOrResolved(trees[0].path) : null;

  const mineRaw = Array.isArray(targetFiles)
    ? targetFiles
    : [...diffNamesZ(currentRoot, [`${baseRef}...HEAD`]), ...dirtyPathsForWorktree(currentRoot)];
  const mine = new Set(mineRaw.map((f) => String(f || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')).filter(isOverlapTrackable));
  if (!mine.size) return { base: baseRef, currentWorktree: currentRoot, checkedWorktrees: 0, overlaps: [] };
  const mineArr = [...mine];

  let checked = 0;
  const overlaps = [];
  for (const wt of trees) {
    const wtRoot = realOrResolved(wt.path);
    if (wtRoot === currentRoot) continue;
    checked += 1;
    const isPrimary = primaryRoot && wtRoot === primaryRoot;
    const otherFiles = new Set();
    if (!isPrimary && wt.branch && wt.branch !== baseRef) {
      for (const f of diffNamesZ(wtRoot, [`${baseRef}...HEAD`])) otherFiles.add(f.replace(/\\/g, '/'));
    }
    for (const f of dirtyPathsForWorktree(wtRoot)) otherFiles.add(f);
    const shared = [...otherFiles].filter((f) => isOverlapTrackable(f) && (mine.has(f) || isPathWithinScopes(f, mineArr))).sort();
    if (shared.length) overlaps.push({ worktree: wtRoot, branch: wt.branch || (isPrimary ? 'primary' : 'detached'), files: shared });
  }
  return { base: baseRef, currentWorktree: currentRoot, checkedWorktrees: checked, overlaps };
}
