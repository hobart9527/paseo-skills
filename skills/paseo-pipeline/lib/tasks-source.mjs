// Authoritative tasks.md reader (prefers integration/<change> over local worktree) and Done verifier.
import fs from 'node:fs';
import path from 'node:path';
import { runGit, resolveCommit, commitTrailers, repoTopLevel } from './git.mjs';
import { realOrResolved } from './paths.mjs';

function diskCopy(changeDir) {
  const file = path.join(changeDir, 'tasks.md');
  if (!fs.existsSync(file)) throw new Error(`no tasks.md in ${changeDir}`);
  return { markdown: fs.readFileSync(file, 'utf8'), source: 'worktree' };
}

export function readTasksMarkdown(changeDir, change) {
  const root = repoTopLevel(changeDir);
  if (!root) return diskCopy(changeDir);
  const ref = `refs/heads/integration/${change}`;
  const resolved = runGit(changeDir, ['rev-parse', '--verify', '--quiet', ref]);
  if (resolved.status === 1) return diskCopy(changeDir);
  if (resolved.status !== 0 || resolved.error) throw new Error(`cannot resolve ${ref}`);
  const rel = path.relative(root, realOrResolved(changeDir));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`${changeDir} is outside repository ${root}; cannot locate its tasks.md on ${ref}`);
  }
  const shown = runGit(changeDir, ['show', `${ref}:${rel.split(path.sep).join('/')}/tasks.md`]);
  if (shown.status !== 0) {
    throw new Error(`${ref} has no ${rel}/tasks.md; commit the frozen contract to integration/${change} before planning`);
  }
  return { markdown: shown.stdout, source: 'integration' };
}

export function doneVerification(change, tasks, cwd, integrationSha = null) {
  const intHead = integrationSha || resolveCommit(cwd, `refs/heads/integration/${change}`);
  if (!intHead) return [];
  const history = runGit(cwd, ['log', '--first-parent', '--merges', '--format=%H', intHead]);
  if (history.status !== 0) {
    return tasks.filter((t) => t.done).map((t) => ({ task: t.id, kind: 'DONE_UNVERIFIED', reason: 'cannot read integration first-parent history' }));
  }
  const merges = history.stdout.split('\n').filter(Boolean).map((sha) => ({
    task: commitTrailers(cwd, sha, 'Pipeline-Task')[0] || '',
    source: commitTrailers(cwd, sha, 'Pipeline-Source')[0] || '',
  })).filter((c) => c.task && c.source);
  return tasks
    .filter((t) => t.done && (!resolveCommit(cwd, t.done.source) || !merges.some((c) => c.task === t.id && c.source.startsWith(t.done.source))))
    .map((t) => ({ task: t.id, kind: 'DONE_UNVERIFIED', reason: `Done source ${t.done.source} has no matching first-parent merge trailer` }));
}
