// Shared Git helpers: pure-fs worktree metadata fast path + NUL-delimited diff/worktree queries.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realOrResolved, existingAncestor, filterDirtyPorcelain, isDocPath, unquotePorcelainPath } from './paths.mjs';
import { isPathWithinScopes, normalizeRelPath, pathsOverlap, inspectWorktreeAt, readWorktreeBranch, primaryRootFromGitDir, readTaskGuard } from './hook-core.mjs';

const canUseFsGit = () => !process.env.GIT_DIR && !process.env.GIT_WORK_TREE;
const fastWt = (cwd) => {
  if (!canUseFsGit()) return null;
  const dir = cwd ? path.resolve(cwd) : process.cwd();
  return fs.existsSync(dir) ? inspectWorktreeAt(dir) : null;
};

export function runGit(cwd, args, { input, maxBuffer, encoding = 'utf8', env } = {}) {
  return spawnSync('git', args, {
    cwd, encoding,
    ...(input === undefined ? {} : { input }),
    ...(maxBuffer === undefined ? {} : { maxBuffer }),
    ...(env === undefined ? {} : { env }),
  });
}

export function gitMaybe(cwd, args) {
  const result = runGit(cwd, args);
  return result.status === 0 ? result.stdout.trim() : null;
}

export function listWorktrees(cwd) {
  const result = runGit(cwd, ['worktree', 'list', '--porcelain', '-z']);
  if (result.error || result.status !== 0) {
    throw new Error(`git worktree list failed: ${(result.stderr || result.error?.message || '').trim()}`);
  }
  const trees = [];
  let current = null;
  for (const field of result.stdout.split('\0')) {
    if (field === '') { current = null; continue; }
    if (field.startsWith('worktree ')) { current = { path: field.slice(9), branch: null, prunable: false }; trees.push(current); }
    else if (current && field.startsWith('branch ')) current.branch = field.slice(7).replace(/^refs\/heads\//, '');
    else if (current && (field === 'prunable' || field.startsWith('prunable '))) current.prunable = true;
  }
  return trees;
}

export function listWorktreesMaybe(cwd) { try { return listWorktrees(cwd); } catch { return []; } }
export const worktreeForBranch = (cwd, branch) => listWorktreesMaybe(cwd).find((t) => t.branch === branch)?.path ?? null;

export function primaryWorktree(cwd) {
  const info = fastWt(cwd);
  if (info) {
    if (!info.isLinked) return info.wtRoot;
    const p = primaryRootFromGitDir(info.gitDir);
    if (p) return realOrResolved(p);
  }
  return listWorktreesMaybe(cwd)[0]?.path ?? null;
}

export function resolveGitPathDir(cwd, flag) {
  const info = fastWt(cwd);
  if (info) {
    if (flag === '--git-dir') return realOrResolved(info.gitDir);
    if (flag === '--git-common-dir') return realOrResolved(info.commonDir);
  }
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
  const info = fastWt(cwd);
  if (info) return info.wtRoot;
  const out = gitMaybe(cwd, ['rev-parse', '--show-toplevel']);
  return out ? realOrResolved(out) : null;
}

export function repoContext(target) {
  const probe = existingAncestor(target);
  const info = fastWt(probe);
  if (info) return { root: info.wtRoot, gitDir: info.gitDir, commonDir: info.commonDir, isPrimary: !info.isLinked, branch: readWorktreeBranch(info.gitDir) };
  const root = repoTopLevel(probe);
  if (!root) return null;
  const [gitDir, commonDir] = [gitDirOf(root), commonGitDir(root)];
  return { root, gitDir, commonDir, isPrimary: Boolean(gitDir && commonDir && gitDir === commonDir), branch: gitMaybe(root, ['symbolic-ref', '--short', '-q', 'HEAD']) || '' };
}

export function resolveCommit(cwd, ref) {
  const raw = String(ref || '').trim();
  return raw ? gitMaybe(cwd, ['rev-parse', '--verify', '--quiet', `${raw}^{commit}`]) : null;
}

export function defaultBranchOf(cwd) {
  const info = fastWt(cwd);
  if (info?.commonDir && fs.existsSync(path.join(info.commonDir, 'refs')) && !fs.existsSync(path.join(info.commonDir, 'reftable'))) {
    try {
      const originHead = fs.readFileSync(path.join(info.commonDir, 'refs', 'remotes', 'origin', 'HEAD'), 'utf8').trim();
      const m = originHead.match(/^ref:\s*refs\/remotes\/origin\/(.+)$/);
      if (m && m[1].trim()) return m[1].trim();
    } catch {}
    let packedRefs;
    const hasPackedHead = (name) => {
      if (packedRefs === undefined) {
        try { packedRefs = fs.readFileSync(path.join(info.commonDir, 'packed-refs'), 'utf8'); } catch { packedRefs = ''; }
      }
      return packedRefs ? new RegExp(`^[0-9a-f]+\\s+refs/heads/${name}\\r?$`, 'm').test(packedRefs) : false;
    };
    for (const name of ['main', 'master']) {
      if (fs.existsSync(path.join(info.commonDir, 'refs', 'heads', name)) || hasPackedHead(name)) return name;
    }
    return undefined;
  }
  const sym = runGit(cwd, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (sym.status === 0 && sym.stdout.trim()) return sym.stdout.trim().replace(/^origin\//, '');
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

export const porcelainRaw = (cwd) => runGit(cwd, ['status', '--porcelain=v1', '--untracked-files=all']).stdout || '';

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
  const norm = normalizeRelPath(file);
  return Boolean(norm) && !norm.startsWith('openspec/') && !norm.startsWith('.superpowers/') && !isDocPath(norm);
};

function guardedScopesForWorktree(wtPath) {
  const info = inspectWorktreeAt(wtPath);
  const guard = readTaskGuard(info?.gitDir);
  if (!guard || guard.readOnly === true || !Array.isArray(guard.scopes)) return [];
  return [...new Set(guard.scopes.map(normalizeRelPath).filter(isOverlapTrackable))];
}

function guardedReadScopesForWorktree(wtPath) {
  const info = inspectWorktreeAt(wtPath);
  const guard = readTaskGuard(info?.gitDir);
  if (!guard || guard.readOnly === true || !Array.isArray(guard.readScopes)) return [];
  return [...new Set(guard.readScopes.map(normalizeRelPath).filter(isOverlapTrackable))];
}

function dirtyPathsForWorktree(wtPath) {
  const out = [];
  for (const line of filterDirtyPorcelain(porcelainRaw(wtPath)).realDirtyLines) {
    let raw = line.slice(3).trim();
    if (raw.includes(' -> ')) raw = raw.split(' -> ').at(-1).trim();
    raw = unquotePorcelainPath(raw);
    if (raw) out.push(raw.replace(/\\/g, '/'));
  }
  return out;
}

export function detectWorktreeOverlaps({ cwd = process.cwd(), base = null, targetFiles = null, targetReadFiles = null } = {}) {
  const currentRoot = repoTopLevel(cwd);
  if (!currentRoot) return { base: base || null, currentWorktree: null, checkedWorktrees: 0, overlaps: [], rwDependencies: [] };
  const trees = listWorktreesMaybe(currentRoot).filter((wt) => !wt.prunable && wt.path && fs.existsSync(wt.path));
  const baseRef = base || defaultBranchOf(currentRoot) || 'HEAD';
  const primaryRoot = trees[0]?.path ? realOrResolved(trees[0].path) : null;
  const currentIsPrimary = Boolean(primaryRoot && currentRoot === primaryRoot);
  const curTree = trees.find((wt) => realOrResolved(wt.path) === currentRoot);

  const mineRaw = Array.isArray(targetFiles)
    ? targetFiles
    : [...(curTree?.branch === baseRef ? [] : diffNamesZ(currentRoot, [`${baseRef}...HEAD`])), ...dirtyPathsForWorktree(currentRoot), ...(!currentIsPrimary ? guardedScopesForWorktree(currentRoot) : [])];
  const mine = new Set(mineRaw.map(normalizeRelPath).filter(isOverlapTrackable));
  const mineReadRaw = Array.isArray(targetReadFiles) ? targetReadFiles : (!currentIsPrimary ? guardedReadScopesForWorktree(currentRoot) : []);
  const mineRead = [...new Set(mineReadRaw.map(normalizeRelPath).filter(isOverlapTrackable))];
  if (!mine.size && !mineRead.length) return { base: baseRef, currentWorktree: currentRoot, checkedWorktrees: 0, overlaps: [], rwDependencies: [] };
  const mineArr = [...mine];

  let checked = 0;
  const overlaps = [];
  const rwDependencies = [];
  for (const wt of trees) {
    const wtRoot = realOrResolved(wt.path);
    if (wtRoot === currentRoot) continue;
    checked += 1;
    const isPrimary = primaryRoot && wtRoot === primaryRoot;
    const otherFiles = new Set();
    if (!isPrimary && wt.branch && wt.branch !== baseRef) {
      for (const f of diffNamesZ(wtRoot, [`${baseRef}...HEAD`])) otherFiles.add(normalizeRelPath(f));
    }
    for (const f of dirtyPathsForWorktree(wtRoot)) otherFiles.add(normalizeRelPath(f));
    const reservedScopes = !isPrimary ? guardedScopesForWorktree(wtRoot) : [];
    const otherReadScopes = !isPrimary ? guardedReadScopesForWorktree(wtRoot) : [];
    const otherWritePool = [...new Set([...otherFiles, ...reservedScopes])].filter(isOverlapTrackable);

    const matchedFiles = [...otherFiles].filter((f) => isOverlapTrackable(f) && (mine.has(f) || isPathWithinScopes(f, mineArr) || mineArr.some((m) => pathsOverlap(f, m))));
    const matchedReserved = reservedScopes.filter((s) => mineArr.some((m) => pathsOverlap(s, m))).sort();
    const shared = [...new Set([...matchedFiles, ...matchedReserved])].sort();
    const branchName = wt.branch || (isPrimary ? 'primary' : 'detached');
    if (shared.length) {
      overlaps.push({ worktree: wtRoot, branch: branchName, files: shared, ...(matchedReserved.length ? { reserved: matchedReserved } : {}) });
    }
    const readsActiveWrites = mineRead.filter((r) => otherWritePool.some((w) => pathsOverlap(r, w))).sort();
    if (readsActiveWrites.length) {
      rwDependencies.push({ worktree: wtRoot, branch: branchName, direction: 'reads-active-writes', files: readsActiveWrites });
    }
    const writesActiveReads = otherReadScopes.filter((r) => mineArr.some((m) => pathsOverlap(r, m))).sort();
    if (writesActiveReads.length) {
      rwDependencies.push({ worktree: wtRoot, branch: branchName, direction: 'writes-active-reads', files: writesActiveReads });
    }
  }
  return { base: baseRef, currentWorktree: currentRoot, checkedWorktrees: checked, overlaps, rwDependencies };
}

export function resolveCanonicalGateScript() {
  const selfScript = path.resolve(new URL('../hooks/pre-merge-commit-gate.mjs', import.meta.url).pathname);
  const candidates = [];
  const envHome = String(process.env.PIPELINE_HOME || '').trim();
  if (envHome) candidates.push(path.resolve(envHome, 'hooks', 'pre-merge-commit-gate.mjs'));
  const selfWt = inspectWorktreeAt(selfScript);
  if (selfWt?.isLinked) {
    const primaryRoot = primaryRootFromGitDir(selfWt.gitDir);
    if (primaryRoot) candidates.push(path.resolve(primaryRoot, 'skills', 'paseo-pipeline', 'hooks', 'pre-merge-commit-gate.mjs'));
  }
  candidates.push(selfScript);
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    const wt = inspectWorktreeAt(cand);
    if (wt?.isLinked && cand !== selfScript) continue;
    if (!wt?.isLinked) return cand;
  }
  return fs.existsSync(selfScript) ? selfScript : null;
}

export function ensureManagedGitHooks(cwd) {
  try {
    if (['1', 'true', 'yes'].includes(String(process.env.PIPELINE_SKIP_GIT_HOOKS ?? '').trim().toLowerCase())) {
      return { ok: true, skipped: 'env-skip', installed: [] };
    }
    const cDir = commonGitDir(cwd);
    if (!cDir) return { ok: false, skipped: 'not-git', installed: [] };
    const gateScript = resolveCanonicalGateScript();
    if (!gateScript) return { ok: false, skipped: 'missing-gate-script', installed: [] };
    const gateInLinkedWt = Boolean(inspectWorktreeAt(gateScript)?.isLinked);
    const hooksDir = path.join(cDir, 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const installed = [];
    const skipped = [];
    for (const hookName of ['prepare-commit-msg', 'pre-push']) {
      const dest = path.join(hooksDir, hookName);
      const desired = `#!/usr/bin/env bash\n# paseo-pipeline-managed\nexec node "${gateScript}" --hook=${hookName} "$@"\n`;
      if (fs.existsSync(dest)) {
        const current = fs.readFileSync(dest, 'utf8');
        if (!current.includes('paseo-pipeline-managed')) {
          skipped.push(`${hookName}:unmanaged`);
          continue;
        }
        if (current === desired) continue;
        if (gateInLinkedWt) {
          const m = current.match(/exec node "([^"]+)"/);
          if (m && fs.existsSync(m[1]) && !inspectWorktreeAt(m[1])?.isLinked) {
            skipped.push(`${hookName}:keep-primary`);
            continue;
          }
        }
      }
      fs.writeFileSync(dest, desired, { encoding: 'utf8', mode: 0o755 });
      try { fs.chmodSync(dest, 0o755); } catch {}
      installed.push(hookName);
    }
    return { ok: true, installed, skipped };
  } catch (err) {
    return { ok: false, error: err?.message || String(err), installed: [] };
  }
}
