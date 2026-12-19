// Zero-dependency shared hook, worktree & scope primitives (ADR-0001 / ADR-0008 / ADR-0011).
// Strictly node:fs, node:os, node:path only to keep hook cold start minimal.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TASK_BRANCH_RE = /^task\/[^/]+\/[A-Za-z][A-Za-z0-9]*-\d+(?:-a\d+)?$/;
export const INTEGRATION_BRANCH_RE = /^integration\/[^/]+$/;
export const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调/i;
export const READ_ONLY_AGENT_TITLE_RE = /(?:^|\b)(?:review|tier2-review|r0|final|recon|audit|anchasi|chanpin)(?:\b|$)|审查|评审|复审|复核|签注|按察司|中书|调研/i;
export const WRITE_AGENT_TITLE_RE = /(?:^|\b)(?:handoff|implement|fix|refactor|migrate|feat|patch|gongbu|gaogong|jiangzuo|hanlin|ceshi)(?:\b|$)|修复|实现|工部|高工|将作|翰林/i;
export const REVIEW_TITLE_RE = /(?:review|audit|tier2|r0|final|anchasi|审查|评审|复审|复核|签注|按察)/i;

export function realOr(p) {
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); } catch {}
  const tail = [];
  let cur = abs;
  for (;;) {
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
    try { return path.join(fs.realpathSync(cur), ...tail); } catch {}
  }
}

export function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

export function normalizeRelPath(raw) {
  return String(raw || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
}

export function pathsOverlap(a, b) {
  const na = normalizeRelPath(a);
  const nb = normalizeRelPath(b);
  if (!na || !nb) return false;
  return na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`);
}

export function isPathWithinScopes(relPath, scopes) {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.startsWith('..') || path.isAbsolute(norm)) return false;
  return (scopes || []).some((raw) => {
    const s = normalizeRelPath(raw);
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
  } catch { return null; }
}

export async function readStdinJson() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

export const tierGateStateDir = () => process.env.PIPELINE_TIER_GATE_STATE || path.join(os.tmpdir(), 'paseo-tier-gate');
export const sessionStateFile = (sid) => path.join(tierGateStateDir(), `${String(sid).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
export const sessionSnapFile = (sid) => sessionStateFile(sid).replace(/\.json$/, '.snap.json');

export function worktreeCompactLimitFromEnv(fallback = 2) {
  const raw = String(process.env.PIPELINE_WORKTREE_COMPACT_LIMIT ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 ? n : fallback;
}

export function fileSig(target) {
  try {
    const st = fs.statSync(target);
    return st.isFile() ? `${st.size}:${st.mtimeMs}` : 'nonfile';
  } catch { return 'missing'; }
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
        const gitDir = realOr(dotGit);
        return { wtRoot, gitDir, commonDir: gitDir, isLinked: false, rel: path.relative(wtRoot, resolved).split(path.sep).join('/'), resolved };
      }
      if (st.isFile()) {
        const line = fs.readFileSync(dotGit, 'utf8').trim();
        if (!line.startsWith('gitdir:')) return null;
        const gitDirRaw = line.slice(7).trim();
        const gitDir = path.resolve(current, gitDirRaw);
        let commonDir = gitDir;
        try {
          const relCommon = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim();
          if (relCommon) commonDir = realOr(path.resolve(gitDir, relCommon));
        } catch {}
        const wtRoot = realOr(current);
        return {
          wtRoot, gitDir, commonDir,
          isLinked: /(?:^|[\\/])worktrees[\\/]/.test(gitDirRaw) || realOr(gitDir) !== realOr(commonDir),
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
  } catch { return null; }
}

export function readHeadShaFast(wtInfo) {
  if (!wtInfo?.gitDir) return null;
  try {
    const headText = fs.readFileSync(path.join(wtInfo.gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{40,64}$/i.test(headText)) return headText;
    if (headText.startsWith('ref: ')) {
      const refPath = headText.slice(5).trim();
      for (const base of new Set([wtInfo.gitDir, wtInfo.commonDir || wtInfo.gitDir])) {
        try {
          const sha = fs.readFileSync(path.join(base, refPath), 'utf8').trim();
          if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha;
        } catch {}
      }
    }
  } catch {}
  return null;
}

export function primaryRootFromGitDir(gitDir) {
  if (!gitDir) return null;
  try {
    const commondirPath = path.join(gitDir, 'commondir');
    if (fs.existsSync(commondirPath)) {
      const common = fs.realpathSync(path.resolve(gitDir, fs.readFileSync(commondirPath, 'utf8').trim()));
      if (path.basename(common) === '.git') return path.dirname(common);
    }
  } catch {}
  const parent = path.dirname(path.dirname(gitDir));
  return path.basename(parent) === '.git' ? path.dirname(parent) : null;
}

export const readTaskGuard = (gitDir) => (gitDir ? readJsonObject(path.join(gitDir, 'paseo-task-guard.json')) : null);

export function writeTaskGuard(gitDir, guard) {
  if (!gitDir) return null;
  const payload = { version: 1, readOnly: false, ...guard, updatedAt: new Date().toISOString() };
  const filePath = path.join(gitDir, 'paseo-task-guard.json');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return filePath;
}

export function clearTaskGuard(gitDir) {
  if (!gitDir) return;
  try { fs.rmSync(path.join(gitDir, 'paseo-task-guard.json'), { force: true }); } catch {}
}

export const encodePaseoDir = (dir) => String(dir || '').replace(/^\/+/, '').replace(/[\\/]+/g, '-');

export function findPaseoAgentMeta(roots, {
  agentId = String(process.env.PASEO_AGENT_ID || '').trim(),
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
} = {}) {
  if (!agentId) return null;
  for (const dir of [...new Set((roots || []).filter(Boolean).flatMap((d) => [d, realOr(d)]))]) {
    const meta = readJsonObject(path.join(paseoHome, 'agents', encodePaseoDir(dir), `${agentId}.json`));
    if (meta) return meta;
  }
  return null;
}

export function detectPipelineAgentRole(roots, opts = {}) {
  const meta = findPaseoAgentMeta(roots, opts);
  if (!meta) return null;
  const labelRole = String(meta.labels?.['pipeline.role'] || '').trim().toLowerCase();
  if (['chanpin', 'anchasi', 'hanlin'].includes(labelRole)) return labelRole;
  const title = `${meta.title || ''} ${meta.name || ''}`;
  const m = title.match(/^\[Pipeline\]\s+(chanpin|anchasi|hanlin)\b/i) || title.match(/\b(chanpin|anchasi|hanlin)\b/i);
  return m ? m[1].toLowerCase() : null;
}

/** Single authoritative 6-rule write boundary for Write/Edit hooks and Bash confinement. */
export function evaluateWriteBoundary({
  root, rel, gitDir = null, callerCwd = '', extraRoots = [], checkCallerInWt = true,
  prefix = '[tier-gate]', scopeCode = 'task_scope_violation', isShell = false,
}) {
  const roots = [primaryRootFromGitDir(gitDir), root, callerCwd, ...extraRoots].filter(Boolean);
  const agentRole = detectPipelineAgentRole(roots);
  if (agentRole === 'anchasi' || agentRole === 'chanpin') {
    return { reasonCode: 'readonly_role_write', reason: `${prefix} Read-only role (${agentRole}) cannot modify repository files: ${rel}` };
  }
  if (agentRole === 'hanlin' && rel !== 'openspec' && !rel.startsWith('openspec/')) {
    return {
      reasonCode: 'hanlin_outside_openspec',
      reason: isShell
        ? `${prefix} Author role (hanlin) may only modify files under openspec/; shell write blocked: ${rel}`
        : `${prefix} Author role (hanlin) may only edit under openspec/; blocked: ${rel}`,
    };
  }
  const guard = readTaskGuard(gitDir);
  if (!guard) return null;
  const guardTier = /^slice:/i.test(String(guard.taskId || '')) ? '2' : '3';
  if (guard.readOnly === true) {
    return { tier: guardTier, reasonCode: 'readonly_role_write', reason: `${prefix} Read-only guarded workspace (${guard.role || 'observer'}) cannot edit files: ${rel}` };
  }
  if (checkCallerInWt && typeof callerCwd === 'string' && callerCwd && !isInside(root, realOr(callerCwd))) return null;
  if (Array.isArray(guard.immutablePaths) && guard.immutablePaths.includes(rel)) {
    const callerId = String(process.env.PASEO_AGENT_ID || '').trim();
    const isOriginalCeshi = Boolean(callerId && Array.isArray(guard.ceshiAuthors) && guard.ceshiAuthors.includes(callerId));
    if (!isOriginalCeshi) {
      return {
        tier: guardTier,
        reasonCode: 'ceshi_red_immutable',
        reason: isShell
          ? `${prefix} Shell write blocked on immutable ceshi Red test path: ${rel}`
          : `${prefix} ceshi Red test path is immutable: ${rel} (fix implementation or report blocked: instead of weakening Red tests)`,
      };
    }
  }
  if (guard.change && (rel === `openspec/changes/${guard.change}` || rel.startsWith(`openspec/changes/${guard.change}/`))) {
    return {
      tier: guardTier,
      reasonCode: 'frozen_contract_edit',
      reason: isShell
        ? `${prefix} Shell write blocked on frozen OpenSpec contract: ${rel}`
        : `${prefix} Frozen OpenSpec contract is read-only for task worker ${guard.taskId || ''}: ${rel}`,
    };
  }
  if (rel !== 'handoff-progress.md' && Array.isArray(guard.scopes) && guard.scopes.length > 0 && !isPathWithinScopes(rel, guard.scopes)) {
    return {
      tier: guardTier,
      reasonCode: scopeCode,
      reason: isShell
        ? `${prefix} Shell write to ${rel} escapes ${guard.taskId || 'task'} frozen Write scope (${guard.scopes.join(', ')}). Do not retry out-of-scope writes; commit valid in-scope work and report "blocked: scope expansion needed for ${rel}" to parent.`
        : `${prefix} ${rel} is outside ${guard.taskId || 'task'} frozen Write scope (${guard.scopes.join(', ')}). Do not retry out-of-scope edits; commit valid in-scope work and report "blocked: scope expansion needed for ${rel}" to parent.`,
    };
  }
  return null;
}

export function isOrchestratorMeta(meta) {
  if (!meta || typeof meta !== 'object') return false;
  if (String(meta.labels?.['pipeline.role'] || '').trim().toLowerCase() === 'shangshu') return true;
  if (String(meta.profileId || '').trim().toLowerCase() === 'agent_profile_shangshu') return true;
  return ORCHESTRATOR_TITLE_RE.test(`${meta.title || ''} ${meta.name || ''}`);
}

export function isSpawnedWorkerMeta(meta) {
  return Boolean(meta && typeof meta === 'object' && meta.labels?.['paseo.parent-agent-id'] && !isOrchestratorMeta(meta));
}

export function classifyAgentMetaAccess(meta) {
  if (!meta || typeof meta !== 'object') return 'writer';
  const role = String(meta.labels?.['pipeline.role'] || '').trim().toLowerCase();
  if (role === 'anchasi') return 'reviewer';
  if (role === 'chanpin') return 'reader';
  if (['gongbu', 'gaogong', 'jiangzuo', 'hanlin', 'ceshi'].includes(role)) return 'writer';
  const modeId = String(meta.lastModeId || meta.config?.modeId || '').trim().toLowerCase();
  if (modeId === 'plan' || modeId === 'read-only') return 'reader';
  const title = `${meta.title || ''} ${meta.name || ''}`;
  const notWrite = !WRITE_AGENT_TITLE_RE.test(title);
  if (notWrite && (REVIEW_TITLE_RE.test(title) || (meta.provider === 'codex' && /review|审查|评审/i.test(title)))) return 'reviewer';
  if (notWrite && READ_ONLY_AGENT_TITLE_RE.test(title)) return 'reader';
  return 'writer';
}

export function findActiveWorktreeAgents(targetDir, {
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
  excludeAgentId = String(process.env.PASEO_AGENT_ID || '').trim(),
  staleMs = 60 * 60 * 1000,
  now = Date.now(),
} = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) return [];
  const seen = new Set();
  const active = [];
  for (const dir of [...new Set([targetDir, realOr(targetDir)])]) {
    const agentDir = path.join(paseoHome, 'agents', encodePaseoDir(dir));
    let files;
    try { files = fs.readdirSync(agentDir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(agentDir, name);
      if (staleMs > 0) {
        try { if (now - fs.statSync(full).mtimeMs > Math.max(staleMs * 2, 24 * 3600_000)) continue; } catch { continue; }
      }
      const meta = readJsonObject(full);
      if (!meta || meta.archivedAt || String(meta.lastStatus || '').trim().toLowerCase() !== 'running') continue;
      const id = String(meta.id || name.slice(0, -5)).trim();
      if (!id || id === excludeAgentId || seen.has(id)) continue;
      const ts = Date.parse(meta.lastActivityAt || meta.updatedAt || '');
      if (staleMs > 0 && Number.isFinite(ts) && now - ts > staleMs) continue;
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

export function readTranscriptTail(transcriptPath, maxTailBytes = 96 * 1024) {
  if (typeof transcriptPath !== 'string' || !transcriptPath) return '';
  let fd;
  try { fd = fs.openSync(transcriptPath, 'r'); } catch { return ''; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size <= 0) return '';
    const readFrom = Math.max(0, size - maxTailBytes);
    const buf = Buffer.alloc(size - readFrom);
    const bytes = fs.readSync(fd, buf, 0, buf.length, readFrom);
    let text = buf.subarray(0, bytes).toString('utf8');
    if (readFrom > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text;
  } catch { return ''; } finally {
    try { fs.closeSync(fd); } catch {}
  }
}

function matchAutoCompactWindow(model, modelSettings) {
  if (!model || !modelSettings || typeof modelSettings !== 'object') return null;
  const lower = String(model).trim().toLowerCase();
  if (!lower || lower === '<synthetic>') return null;
  for (const [k, v] of Object.entries(modelSettings)) {
    if (k.toLowerCase() === lower && Number.isInteger(v?.autoCompactWindow) && v.autoCompactWindow >= 50_000) return v.autoCompactWindow;
  }
  for (const [k, v] of Object.entries(modelSettings).sort((a, b) => b[0].length - a[0].length)) {
    if (lower.includes(k.toLowerCase()) && Number.isInteger(v?.autoCompactWindow) && v.autoCompactWindow >= 50_000) return v.autoCompactWindow;
  }
  return null;
}

/** Single-pass transcript tail scan returning both model autoCompactWindow and latest context tokens. */
export function readTranscriptSnapshot({
  transcriptPath = '', cwd = '',
  settingsPath = process.env.CLAUDE_SETTINGS_FILE || path.join(os.homedir(), '.claude', 'settings.json'),
  maxTailBytes = 96 * 1024,
} = {}) {
  const settings = readJsonObject(settingsPath);
  const modelSettings = settings?.modelSettings && typeof settings.modelSettings === 'object' ? settings.modelSettings : null;
  let apiModel = '';
  let msgModel = '';
  let tokens = null;
  const text = readTranscriptTail(transcriptPath, maxTailBytes);
  if (text) {
    for (const line of text.split('\n')) {
      const hasModel = modelSettings && line.includes('"model"');
      const hasUsage = line.includes('"usage"');
      if (!hasModel && !hasUsage) continue;
      try {
        const entry = JSON.parse(line);
        if (hasModel) {
          const pm = entry?.params?.model;
          if (typeof pm === 'string' && pm.trim() && pm.trim() !== '<synthetic>') apiModel = pm.trim();
          const mm = entry?.message?.model;
          if (typeof mm === 'string' && mm.trim() && mm.trim() !== '<synthetic>') msgModel = mm.trim();
        }
        if (hasUsage) {
          const u = entry?.message?.usage;
          if (u && typeof u === 'object') {
            const total = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
            if (total > 0) tokens = total;
          }
        }
      } catch {}
    }
  }
  let autoCompactWindow = null;
  if (modelSettings) {
    for (const candidate of [apiModel, msgModel]) {
      const win = matchAutoCompactWindow(candidate, modelSettings);
      if (win) { autoCompactWindow = win; break; }
    }
    if (!autoCompactWindow && typeof cwd === 'string' && cwd.trim()) {
      const meta = findPaseoAgentMeta([cwd]);
      autoCompactWindow = matchAutoCompactWindow(meta?.config?.model || meta?.persistence?.metadata?.model || '', modelSettings);
    }
    if (!autoCompactWindow) {
      autoCompactWindow = matchAutoCompactWindow(String(process.env.ANTHROPIC_MODEL || settings?.env?.ANTHROPIC_MODEL || '').trim(), modelSettings);
    }
  }
  return { autoCompactWindow, tokens };
}

export const readModelAutoCompactWindow = (opts = {}) => readTranscriptSnapshot(opts).autoCompactWindow;

export function readLatestContextTokens(transcriptPath, maxTailBytes = 48 * 1024) {
  return readTranscriptSnapshot({ transcriptPath, settingsPath: '', maxTailBytes }).tokens;
}

export function hasActiveChildSubscriptions({
  agentId = String(process.env.PASEO_AGENT_ID || '').trim(),
  paseoHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'),
} = {}) {
  if (!agentId) return { active: false, count: 0, childIds: [] };
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(paseoHome, 'finish-subscriptions.json'), 'utf8'));
    if (!Array.isArray(raw)) return { active: false, count: 0, childIds: [] };
    const hits = raw
      .filter((e) => e && typeof e === 'object' && String(e.callerAgentId || '').trim() === agentId && typeof e.childAgentId === 'string' && e.childAgentId.trim())
      .map((e) => e.childAgentId.trim());
    return { active: hits.length > 0, count: hits.length, childIds: hits };
  } catch { return { active: false, count: 0, childIds: [] }; }
}

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

export function sleepMsSync(ms) {
  const wait = Math.max(1, Math.floor(Number(ms) || 1));
  if (SLEEP_BUF) {
    try { Atomics.wait(SLEEP_BUF, 0, 0, wait); return; } catch {}
  }
  const end = Date.now() + wait;
  while (Date.now() < end) {}
}

export function withDirLock(lockDir, fn, { timeoutMs = 2500, staleMs = 10_000, pollMs = 25 } = {}) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let acquired = false;
  for (;;) {
    try { fs.mkdirSync(lockDir); acquired = true; break; }
    catch (err) {
      if (err?.code !== 'EEXIST') break;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) fs.rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      if (Date.now() >= deadline) break;
      sleepMsSync(pollMs);
    }
  }
  if (!acquired) return { acquired: false, value: undefined };
  try { return { acquired: true, value: fn() }; }
  finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {} }
}
