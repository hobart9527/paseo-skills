// Cherry-pick provenance & batched writer-commit verification (NUL/nonce-framed single git log).
import crypto from 'node:crypto';
import { runGit } from './git.mjs';
import { WRITER_ROLES } from './roles.mjs';

export const PATCH_LOG_LIMIT = 256 * 1024 * 1024;

export function patchIdOf(commit, { git = runGit, cwd = undefined } = {}) {
  const shown = git(cwd, ['show', '--no-color', '--format=commit %H', commit]);
  if (shown.status !== 0) return null;
  const result = git(cwd, ['patch-id', '--stable'], { input: shown.stdout });
  if (result.status !== 0) return null;
  return String(result.stdout || '').trim().split(/\r?\n/)[0]?.split(/\s+/)[0] || null;
}

export function samePatchCommits(commit, { git = runGit, cwd = undefined, limit = PATCH_LOG_LIMIT } = {}) {
  const files = git(cwd, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', commit]);
  if (files.status !== 0) return null;
  const paths = String(files.stdout || '').split('\0').filter(Boolean);
  if (!paths.length) return [];
  const target = patchIdOf(commit, { git, cwd });
  if (!target) return null;
  const log = git(cwd, ['log', '--all', '--no-merges', '--no-color', '-p', '--', ...paths], { maxBuffer: limit });
  if (log.error || log.status !== 0 || Buffer.byteLength(log.stdout || '') >= limit) return null;
  const ids = git(cwd, ['patch-id', '--stable'], { input: log.stdout, maxBuffer: limit });
  if (ids.error || ids.status !== 0) return null;
  const out = [];
  for (const line of String(ids.stdout || '').split(/\r?\n/)) {
    const match = line.trim().match(/^([0-9a-f]{7,64})\s+([0-9a-f]{7,64})$/);
    if (match && match[1] === target && match[2] !== commit) out.push(match[2]);
  }
  return out;
}

/** Single batched `git log --no-walk=unsorted` scan framed by NUL + runtime nonce (immune to filenames with \x1e/\x1f/\n). */
export function scanWriterCommits({ cwd, commits, allowTestInfra = false, callerAgentId = '' }) {
  const authors = new Set();
  const ceshiFiles = new Set();
  const list = Array.isArray(commits) ? commits.filter(Boolean) : [];
  if (!list.length) return { ok: true, authors, ceshiFiles };

  const uniqueCommits = [...new Set(list)];
  const nonce = `PASEO_${crypto.randomBytes(12).toString('hex')}`;
  const res = runGit(cwd, [
    'log', '--no-walk=unsorted', '--no-renames', '--name-only', '-z',
    `--format=%x00${nonce}%x00%H%x00%(trailers:key=Pipeline-Role,valueonly,separator=%x1d)%x00%(trailers:key=Pipeline-Author,valueonly,separator=%x1d)%x00`,
    ...uniqueCommits,
  ], { maxBuffer: 64 * 1024 * 1024 });

  const bySha = new Map();
  if (res.status === 0 && res.stdout) {
    const tokens = res.stdout.split('\0');
    const isHdrAt = (idx) => idx + 5 < tokens.length && tokens[idx] === '' && tokens[idx + 1] === nonce && /^[0-9a-f]{40,64}$/i.test(tokens[idx + 2]) && tokens[idx + 5] === '';
    for (let i = 0; i < tokens.length;) {
      if (!isHdrAt(i)) { i += 1; continue; }
      const sha = tokens[i + 2];
      if (bySha.has(sha)) return { ok: false, kind: 'bad_commit_files', commit: sha, authors, ceshiFiles };
      const roles = tokens[i + 3].split('\x1d').map((x) => x.trim().toLowerCase()).filter(Boolean);
      const ids = tokens[i + 4].split('\x1d').map((x) => x.trim()).filter(Boolean);
      const files = [];
      let j = i + 6;
      while (j < tokens.length && !isHdrAt(j)) {
        const f = j === i + 6 ? tokens[j].replace(/^\n/, '') : tokens[j];
        if (f) files.push(f);
        j += 1;
      }
      bySha.set(sha, { roles, ids, files });
      i = j;
    }
  }

  const callerLower = String(callerAgentId || '').trim().toLowerCase();
  for (const commit of list) {
    const info = bySha.get(commit);
    if (!info) return { ok: false, kind: 'bad_commit_files', commit, authors, ceshiFiles };
    if (!info.roles.length || info.roles.some((r) => !WRITER_ROLES.has(r)) || !info.ids.length) {
      return { ok: false, kind: 'missing_trailers', commit, authors, ceshiFiles };
    }
    if (callerLower && info.ids.some((id) => id.toLowerCase() === callerLower)) {
      return { ok: false, kind: 'self_author', commit, authors, ceshiFiles };
    }
    for (const id of info.ids) authors.add(id.toLowerCase());
    if (info.roles.includes('ceshi')) {
      for (const f of info.files) ceshiFiles.add(f);
    } else if (!allowTestInfra) {
      const tampered = info.files.filter((f) => ceshiFiles.has(f));
      if (tampered.length) return { ok: false, kind: 'ceshi_tampered', commit, tampered, authors, ceshiFiles };
    }
  }
  return { ok: true, authors, ceshiFiles };
}
