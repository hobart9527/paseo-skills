// Authoritative tasks.md reader (prefers integration/<change> over local worktree) and batched Done verifier.
import fs from 'node:fs';
import path from 'node:path';
import { runGit, resolveCommit, repoTopLevel } from './git.mjs';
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

/** Single batched `git log` replacing 2N `git show` spawns per merge commit. */
export function doneVerification(change, tasks, cwd, integrationSha = null) {
  const doneTasks = tasks.filter((t) => t.done);
  if (!doneTasks.length) return [];
  const intHead = integrationSha || resolveCommit(cwd, `refs/heads/integration/${change}`);
  if (!intHead) return [];
  const history = runGit(cwd, [
    'log', '--first-parent', '--merges',
    '--format=%(trailers:key=Pipeline-Task,valueonly,separator=%x1d)%x1f%(trailers:key=Pipeline-Source,valueonly,separator=%x1d)',
    intHead,
  ]);
  if (history.status !== 0) {
    return doneTasks.map((t) => ({ task: t.id, kind: 'DONE_UNVERIFIED', reason: 'cannot read integration first-parent history' }));
  }
  const merges = history.stdout.split('\n').filter(Boolean).map((line) => {
    const [tRaw = '', sRaw = ''] = line.split('\x1f');
    return { task: tRaw.split('\x1d')[0]?.trim() || '', source: sRaw.split('\x1d')[0]?.trim() || '' };
  }).filter((c) => c.task && c.source);
  return doneTasks
    .filter((t) => !merges.some((c) => c.task === t.id && c.source.startsWith(t.done.source)) || !resolveCommit(cwd, t.done.source))
    .map((t) => ({ task: t.id, kind: 'DONE_UNVERIFIED', reason: `Done source ${t.done.source} has no matching first-parent merge trailer` }));
}
