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

const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调/i;
const READ_ONLY_AGENT_TITLE_RE = /(?:^|\b)(?:review|tier2-review|r0|final|recon|audit|anchasi|chanpin)(?:\b|$)|审查|评审|复审|按察司|中书|调研/i;
const WRITE_AGENT_TITLE_RE = /(?:^|\b)(?:handoff|implement|fix|refactor|migrate|feat|patch|gongbu|gaogong|jiangzuo|hanlin)(?:\b|$)|修复|实现|工部|高工|将作|翰林/i;

export function isOrchestratorMeta(meta) {
  if (!meta || typeof meta !== 'object') return false;
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  if (String(labels['pipeline.role'] || '').trim().toLowerCase() === 'shangshu') return true;
  if (String(meta.profileId || '').trim().toLowerCase() === 'agent_profile_shangshu') return true;
  const title = `${meta.title || ''} ${meta.name || ''}`;
  return ORCHESTRATOR_TITLE_RE.test(title);
}

/** True for any Paseo child agent except an explicit orchestrator (shangshu). */
export function isSpawnedWorkerMeta(meta) {
  if (!meta || typeof meta !== 'object') return false;
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  if (!labels['paseo.parent-agent-id']) return false;
  return !isOrchestratorMeta(meta);
}

export function classifyAgentMetaAccess(meta) {
  if (!meta || typeof meta !== 'object') return 'writer';
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const role = String(labels['pipeline.role'] || '').trim().toLowerCase();
  if (role === 'anchasi') return 'reviewer';
  if (role === 'chanpin') return 'reader';
  if (['gongbu', 'gaogong', 'jiangzuo', 'hanlin', 'ceshi'].includes(role)) return 'writer';
  const modeId = String(meta.lastModeId || meta.config?.modeId || '').trim().toLowerCase();
  if (modeId === 'plan' || modeId === 'read-only') return 'reader';
  const title = `${meta.title || ''} ${meta.name || ''}`;
  const isReviewTitle = /(?:review|audit|tier2|r0|final|anchasi|审查|评审|复审|按察司)/i.test(title) && !WRITE_AGENT_TITLE_RE.test(title);
  if (isReviewTitle || (meta.provider === 'codex' && /review|审查|评审/i.test(title) && !WRITE_AGENT_TITLE_RE.test(title))) {
    return 'reviewer';
  }
  if (READ_ONLY_AGENT_TITLE_RE.test(title) && !WRITE_AGENT_TITLE_RE.test(title)) return 'reader';
  return 'writer';
}

/** O(active agents in target dir) lookup of running Paseo agents sharing the same worktree/cwd. */
export function findActiveWorktreeAgents(targetDir, {
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
  excludeAgentId = String(process.env.PASEO_AGENT_ID || '').trim(),
  staleMs = 60 * 60 * 1000,
  now = Date.now(),
} = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) return [];
  const dirs = [...new Set([targetDir, realOr(targetDir)])];
  const seen = new Set();
  const active = [];
  for (const dir of dirs) {
    const agentDir = path.join(paseoHome, 'agents', encodePaseoDir(dir));
    let files;
    try { files = fs.readdirSync(agentDir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const meta = readJsonObject(path.join(agentDir, name));
      if (!meta || meta.archivedAt) continue;
      const id = String(meta.id || name.slice(0, -5)).trim();
      if (!id || id === excludeAgentId || seen.has(id)) continue;
      if (String(meta.lastStatus || '').trim().toLowerCase() !== 'running') continue;
      const tsRaw = meta.lastActivityAt || meta.updatedAt;
      if (tsRaw && staleMs > 0) {
        const ts = Date.parse(tsRaw);
        if (Number.isFinite(ts) && now - ts > staleMs) continue;
      }
      seen.add(id);
      active.push({
        id,
        title: String(meta.title || meta.name || '').trim(),
        provider: String(meta.provider || '').trim(),
        labels: meta.labels && typeof meta.labels === 'object' ? meta.labels : {},
        access: classifyAgentMetaAccess(meta),
        isOrchestrator: isOrchestratorMeta(meta),
      });
    }
  }
  return active;
}

function matchAutoCompactWindow(model, modelSettings) {
  if (!model || !modelSettings || typeof modelSettings !== 'object') return null;
  const lower = String(model).trim().toLowerCase();
  if (!lower || lower === '<synthetic>') return null;
  for (const [k, v] of Object.entries(modelSettings)) {
    if (k.toLowerCase() === lower && Number.isInteger(v?.autoCompactWindow) && v.autoCompactWindow >= 50_000) {
      return v.autoCompactWindow;
    }
  }
  const byLen = Object.entries(modelSettings).sort((a, b) => b[0].length - a[0].length);
  for (const [k, v] of byLen) {
    if (lower.includes(k.toLowerCase()) && Number.isInteger(v?.autoCompactWindow) && v.autoCompactWindow >= 50_000) {
      return v.autoCompactWindow;
    }
  }
  return null;
}

/** Reads the active model's autoCompactWindow from ~/.claude/settings.json (prefers request alias over response model). */
export function readModelAutoCompactWindow({
  transcriptPath = '',
  cwd = '',
  settingsPath = process.env.CLAUDE_SETTINGS_FILE || path.join(os.homedir(), '.claude', 'settings.json'),
} = {}) {
  const settings = readJsonObject(settingsPath);
  const modelSettings = settings?.modelSettings && typeof settings.modelSettings === 'object' ? settings.modelSettings : null;
  if (!modelSettings) return null;
  let apiModel = '';
  let msgModel = '';
  if (typeof transcriptPath === 'string' && transcriptPath) {
    let fd;
    try {
      fd = fs.openSync(transcriptPath, 'r');
      const size = fs.fstatSync(fd).size;
      if (size > 0) {
        const readFrom = Math.max(0, size - 96 * 1024);
        const buf = Buffer.alloc(size - readFrom);
        const bytes = fs.readSync(fd, buf, 0, buf.length, readFrom);
        let text = buf.subarray(0, bytes).toString('utf8');
        if (readFrom > 0) {
          const nl = text.indexOf('\n');
          text = nl >= 0 ? text.slice(nl + 1) : '';
        }
        for (const line of text.split('\n')) {
          if (!line.includes('"model"')) continue;
          try {
            const entry = JSON.parse(line);
            const pm = entry?.params?.model;
            if (typeof pm === 'string' && pm.trim() && pm.trim() !== '<synthetic>') apiModel = pm.trim();
            const mm = entry?.message?.model;
            if (typeof mm === 'string' && mm.trim() && mm.trim() !== '<synthetic>') msgModel = mm.trim();
          } catch {}
        }
      }
    } catch {} finally {
      if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    }
  }
  for (const candidate of [apiModel, msgModel]) {
    const win = matchAutoCompactWindow(candidate, modelSettings);
    if (win) return win;
  }
  if (typeof cwd === 'string' && cwd.trim()) {
    const meta = findPaseoAgentMeta([cwd]);
    const agentModel = meta?.config?.model || meta?.persistence?.metadata?.model || '';
    const win = matchAutoCompactWindow(agentModel, modelSettings);
    if (win) return win;
  }
  const envModel = String(process.env.ANTHROPIC_MODEL || settings?.env?.ANTHROPIC_MODEL || '').trim();
  return matchAutoCompactWindow(envModel, modelSettings);
}

/** O(1) check against ~/.paseo/finish-subscriptions.json for active async child agents awaiting callback. */
export function hasActiveChildSubscriptions({
  agentId = String(process.env.PASEO_AGENT_ID || '').trim(),
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
} = {}) {
  if (!agentId) return { active: false, count: 0, childIds: [] };
  const subPath = path.join(paseoHome, 'finish-subscriptions.json');
  try {
    const raw = JSON.parse(fs.readFileSync(subPath, 'utf8'));
    if (!Array.isArray(raw)) return { active: false, count: 0, childIds: [] };
    const hits = raw
      .filter((entry) => entry && typeof entry === 'object' && String(entry.callerAgentId || '').trim() === agentId && typeof entry.childAgentId === 'string' && entry.childAgentId.trim())
      .map((entry) => entry.childAgentId.trim());
    return { active: hits.length > 0, count: hits.length, childIds: hits };
  } catch {
    return { active: false, count: 0, childIds: [] };
  }
}

/** O(1) tail read of Claude session transcript to read the latest assistant turn context size in tokens. */
export function readLatestContextTokens(transcriptPath, maxTailBytes = 48 * 1024) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return null;
  let fd;
  try { fd = fs.openSync(transcriptPath, 'r'); } catch { return null; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return null;
    const readFrom = Math.max(0, size - maxTailBytes);
    const buf = Buffer.alloc(size - readFrom);
    const bytes = fs.readSync(fd, buf, 0, buf.length, readFrom);
    let text = buf.subarray(0, bytes).toString('utf8');
    if (readFrom > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    let latest = null;
    for (const line of text.split('\n')) {
      if (!line.trim() || !line.includes('"usage"')) continue;
      try {
        const entry = JSON.parse(line);
        const u = entry?.message?.usage;
        if (!u || typeof u !== 'object') continue;
        const total = (Number(u.input_tokens) || 0)
          + (Number(u.cache_read_input_tokens) || 0)
          + (Number(u.cache_creation_input_tokens) || 0);
        if (total > 0) latest = total;
      } catch {}
    }
    return latest;
  } finally {
    fs.closeSync(fd);
  }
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
