// Zero-dependency shared hook & scope primitives (ADR-0001 / Wave A).
// Kept strictly free of heavy imports (node:fs, node:os, node:path only) to preserve <=25ms hook cold start.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function realOr(p) {
  const abs = path.resolve(p);
  try {
    return fs.realpathSync(abs);
  } catch {}
  const tail = [];
  let cur = abs;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
    try {
      return path.join(fs.realpathSync(cur), ...tail);
    } catch {}
  }
}

export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function isPathWithinScopes(relPath, scopes) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
  if (!norm || norm.startsWith('..') || path.isAbsolute(norm)) return false;
  return (scopes || []).some((raw) => {
    const s = String(raw || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
    if (!s) return false;
    if (s.includes('*')) {
      const esc = s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
      return new RegExp(`^${esc}(?:/.*)?$`).test(norm);
    }
    return norm === s || norm.startsWith(`${s}/`);
  });
}

export function readJsonObject(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function inspectWorktreeAt(target) {
  if (!target) return null;
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try { if (fs.statSync(current).isDirectory()) break; } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const resolved = path.join(realOr(current), ...tail);
  for (;;) {
    const dotGit = path.join(current, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory()) {
        const wtRoot = realOr(current);
        return {
          wtRoot,
          gitDir: realOr(dotGit),
          isLinked: false,
          rel: path.relative(wtRoot, resolved).split(path.sep).join('/'),
          resolved,
        };
      }
      if (st.isFile()) {
        const line = fs.readFileSync(dotGit, 'utf8').trim();
        if (!line.startsWith('gitdir:')) return null;
        const gitDirRaw = line.slice(7).trim();
        const isLinked = /(?:^|[\\/])worktrees[\\/]/.test(gitDirRaw);
        const wtRoot = realOr(current);
        return {
          wtRoot,
          gitDir: path.resolve(current, gitDirRaw),
          isLinked,
          rel: path.relative(wtRoot, resolved).split(path.sep).join('/'),
          resolved,
        };
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function readWorktreeBranch(gitDir) {
  if (!gitDir) return null;
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length).trim() : null;
  } catch {
    return null;
  }
}

export function primaryRootFromGitDir(gitDir) {
  if (!gitDir) return null;
  try {
    const commondirPath = path.join(gitDir, 'commondir');
    if (fs.existsSync(commondirPath)) {
      const rel = fs.readFileSync(commondirPath, 'utf8').trim();
      const common = fs.realpathSync(path.resolve(gitDir, rel));
      if (path.basename(common) === '.git') return path.dirname(common);
    }
  } catch {}
  const parent = path.dirname(path.dirname(gitDir));
  return path.basename(parent) === '.git' ? path.dirname(parent) : null;
}

export function encodePaseoDir(dir) {
  return String(dir || '').replace(/^\/+/, '').replace(/[\\/]+/g, '-');
}

export function findPaseoAgentMeta(roots, {
  agentId = String(process.env.PASEO_AGENT_ID || '').trim(),
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
} = {}) {
  if (!agentId) return null;
  const dirs = [...new Set((roots || []).filter(Boolean).flatMap((d) => [d, realOr(d)]))];
  for (const dir of dirs) {
    const meta = readJsonObject(path.join(paseoHome, 'agents', encodePaseoDir(dir), `${agentId}.json`));
    if (meta) return meta;
  }
  return null;
}

export function detectPipelineAgentRole(roots, opts = {}) {
  const meta = findPaseoAgentMeta(roots, opts);
  if (!meta) return null;
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const labelRole = String(labels['pipeline.role'] || '').trim().toLowerCase();
  if (['chanpin', 'anchasi', 'hanlin'].includes(labelRole)) return labelRole;
  const title = `${meta.title || ''} ${meta.name || ''}`;
  const m = title.match(/^\[Pipeline\]\s+(chanpin|anchasi|hanlin)\b/i) || title.match(/\b(chanpin|anchasi|hanlin)\b/i);
  return m ? m[1].toLowerCase() : null;
}

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function sleepMsSync(ms) {
  const wait = Math.max(1, Math.floor(Number(ms) || 1));
  if (SLEEP_BUF) {
    try {
      Atomics.wait(SLEEP_BUF, 0, 0, wait);
      return;
    } catch {}
  }
  const end = Date.now() + wait;
  while (Date.now() < end) {}
}

export function withDirLock(lockDir, fn, { timeoutMs = 2500, staleMs = 10_000, pollMs = 25 } = {}) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let acquired = false;
  for (;;) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > staleMs) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      if (Date.now() >= deadline) break;
      sleepMsSync(pollMs);
    }
  }
  if (!acquired) return { acquired: false, value: undefined };
  try {
    return { acquired: true, value: fn() };
  } finally {
    try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
  }
}
