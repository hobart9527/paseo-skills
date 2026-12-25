// Zero-dependency shared hook, worktree & scope primitives (node:fs/os/path only).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let POLICY = {
  taskBranchPattern: '^(?:task|slice)/[^/]+',
  ephemeralScratchFiles: ['handoff-progress.md', '.DS_Store'],
  providerFaultPattern: '(?:unexpected status\\s+(?:429|50[234])|503\\s+Service\\s+Unavailable|429\\s+Too\\s+Many\\s+Requests|Individual\\s+quota\\s+reached|quota\\s+(?:reached|exceeded)|rate[_\\s-]?limit(?:ed)?|overloaded_error|ECONNRESET|service\\s+unavailable)',
  quotaFaultPattern: '(?:Individual\\s+quota\\s+reached|quota\\s+(?:reached|exceeded))',
  maxConcurrentWritersDefault: 3,
  reviewBudgetBlockedMax: 2,
  reviewBudgetConvergedHardCap: 3,
  maxAmendmentsBeforeSplit: 2,
  reviewSourceThreshold: 6,
  reviewCrossScopeMin: 2,
  reviewLightRiskSourceMin: 4,
  telemetryMaxBytes: 5 * 1024 * 1024,
  agentGuardsDir: 'paseo-task-guards',
};
try {
  const loaded = JSON.parse(fs.readFileSync(new URL('../plugin/server/policy.json', import.meta.url), 'utf8'));
  if (loaded && typeof loaded === 'object') POLICY = { ...POLICY, ...loaded };
} catch {}
export const SHARED_POLICY = POLICY;

export const TASK_BRANCH_RE = new RegExp(POLICY.taskBranchPattern, 'i');
export const AGENT_GUARDS_DIR = POLICY.agentGuardsDir || 'paseo-task-guards';
export const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调|编排/i;
export const READ_ONLY_AGENT_TITLE_RE = /(?:^|\b)(?:review|tier2-review|r0|final|recon|audit|anchasi|chanpin)(?:\b|$)|审查|评审|复审|复核|签注|按察司|中书|调研/i;
export const WRITE_AGENT_TITLE_RE = /(?:^|\b)(?:handoff|implement|fix|refactor|migrate|feat|patch|repair|slice|gongbu|gaogong|jiangzuo|hanlin|ceshi)(?:\b|$)|修复|实现|重构|开发|切片|工部|高工|将作|翰林|测试/i;
export const REVIEW_TITLE_RE = /(?:review(?:er)?|audit|tier2-review|r0|final|anchasi|审查|评审|复审|复核|签注|按察)/i;

const BARE_ACCEPT_REASON_RE = /^(?:继续|continue|ok|okay|yes|proceed|go|done|好|好的|可以|行|同意|确认|接受|human[ _-]?accept|accepted|lgtm|approved?)[.。!！\s]*$/i;

export function isValidHumanAcceptReason(reason) {
  const clean = String(reason || '').replace(/\r?\n+/g, ' ').trim();
  return clean.length >= 10 && !BARE_ACCEPT_REASON_RE.test(clean);
}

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

export const normalizeRelPath = (raw) => String(raw || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');

export function pathsOverlap(a, b) {
  const [na, nb] = [normalizeRelPath(a), normalizeRelPath(b)];
  return Boolean(na && nb) && (na === nb || na.startsWith(`${nb}/`) || nb.startsWith(`${na}/`));
}

export function isPathWithinScopes(relPath, scopes) {
  const norm = normalizeRelPath(relPath);
  if (!norm || norm.startsWith('..') || path.isAbsolute(norm)) return false;
  return (scopes || []).some((raw) => {
    const s = normalizeRelPath(raw);
    if (!s) return false;
    if (s.includes('*')) {
      const esc = s
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\//g, '\u0001')
        .replace(/\*\*/g, '\u0000')
        .replace(/\*/g, '[^/]*')
        .replace(/\u0001/g, '(?:.*/)?')
        .replace(/\u0000/g, '.*');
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

function sessionWtStateFile(sessionId) {
  const safe = sanitizeAgentId(sessionId);
  return safe ? path.join(tierGateStateDir(), `session-worktree-${safe}.json`) : null;
}

function agentWtStateFile(agentId) {
  const safe = sanitizeAgentId(agentId);
  return safe ? path.join(tierGateStateDir(), `agent-worktree-${safe}.json`) : null;
}

export function recordSessionActiveWorktree(sessionId, wtRoot, agentId = String(process.env.PASEO_AGENT_ID || '').trim()) {
  if (!wtRoot) return;
  const payload = JSON.stringify({ wtRoot: realOr(wtRoot), updatedAt: Date.now() });
  const file = sessionWtStateFile(sessionId);
  if (file) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, payload, 'utf8');
    } catch {}
  }
  const agentFile = agentWtStateFile(agentId);
  if (agentFile) {
    try {
      fs.mkdirSync(path.dirname(agentFile), { recursive: true });
      fs.writeFileSync(agentFile, payload, 'utf8');
    } catch {}
  }
}

export function readSharedAgentActiveWorktree(agentId = String(process.env.PASEO_AGENT_ID || '').trim()) {
  const file = agentWtStateFile(agentId);
  if (!file) return null;
  const rec = readJsonObject(file);
  if (!rec || typeof rec.wtRoot !== 'string' || !rec.wtRoot) return null;
  return fs.existsSync(rec.wtRoot) ? rec.wtRoot : null;
}

export function readSessionActiveWorktree(sessionId) {
  const file = sessionWtStateFile(sessionId);
  if (!file) return null;
  const rec = readJsonObject(file);
  if (!rec || typeof rec.wtRoot !== 'string' || !rec.wtRoot) return null;
  return fs.existsSync(rec.wtRoot) ? rec.wtRoot : null;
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
        return { wtRoot, gitDir, commonDir, isLinked: /(?:^|[\\/])worktrees[\\/]/.test(gitDirRaw) || realOr(gitDir) !== realOr(commonDir), rel: path.relative(wtRoot, resolved).split(path.sep).join('/'), resolved };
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

export function primaryRootFromGitDir(gitDir) {
  if (!gitDir) return null;
  try {
    const cp = path.join(gitDir, 'commondir');
    if (fs.existsSync(cp)) {
      const common = fs.realpathSync(path.resolve(gitDir, fs.readFileSync(cp, 'utf8').trim()));
      if (path.basename(common) === '.git') return path.dirname(common);
    }
  } catch {}
  const parent = path.dirname(path.dirname(gitDir));
  return path.basename(parent) === '.git' ? path.dirname(parent) : null;
}

export const readTaskGuard = (gitDir) => (gitDir ? readJsonObject(path.join(gitDir, 'paseo-task-guard.json')) : null);

export const sanitizeAgentId = (agentId) => String(agentId || '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 128);

export function agentGuardPath(gitDir, agentId = String(process.env.PASEO_AGENT_ID || '').trim()) {
  const safe = sanitizeAgentId(agentId);
  return gitDir && safe ? path.join(gitDir, AGENT_GUARDS_DIR, `${safe}.json`) : null;
}

export function readAgentGuard(gitDir, agentId = String(process.env.PASEO_AGENT_ID || '').trim()) {
  const p = agentGuardPath(gitDir, agentId);
  return p ? readJsonObject(p) : null;
}

export function readEffectiveTaskGuard(gitDir, agentId = String(process.env.PASEO_AGENT_ID || '').trim()) {
  const envFile = String(process.env.PIPELINE_AGENT_GUARD_FILE || '').trim();
  if (envFile) {
    const envGuard = readJsonObject(envFile);
    if (envGuard) return envGuard;
  }
  const perAgent = readAgentGuard(gitDir, agentId);
  if (perAgent) return perAgent;
  return readTaskGuard(gitDir);
}

export function writeAgentGuard(gitDir, agentId, guard) {
  const filePath = agentGuardPath(gitDir, agentId);
  if (!filePath) return null;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, readOnly: false, sharedWorktree: true, agentId: String(agentId), ...guard, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  return filePath;
}

export function clearAgentGuard(gitDir, agentId) {
  const filePath = agentGuardPath(gitDir, agentId);
  if (filePath) try { fs.rmSync(filePath, { force: true }); } catch {}
}

export function listAgentGuards(gitDir) {
  if (!gitDir) return [];
  const dir = path.join(gitDir, AGENT_GUARDS_DIR);
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const g = readJsonObject(path.join(dir, name));
    if (g) out.push(g);
  }
  return out;
}

export function parseLeaseScope(raw) {
  const items = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : []);
  return [...new Set(items.map((s) => normalizeRelPath(s)).filter((s) => s && s !== '.'))].sort();
}

export function writeTaskGuard(gitDir, guard) {
  if (!gitDir) return null;
  const filePath = path.join(gitDir, 'paseo-task-guard.json');
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, readOnly: false, ...guard, updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  return filePath;
}

export function clearTaskGuard(gitDir) {
  if (gitDir) try { fs.rmSync(path.join(gitDir, 'paseo-task-guard.json'), { force: true }); } catch {}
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
  const m = title.match(/^\[(?:Pipeline|Slice)\]\s+(chanpin|anchasi|hanlin)\b/i) || title.match(/\b(chanpin|anchasi|hanlin)\b/i);
  return m ? m[1].toLowerCase() : null;
}

export function evaluateWriteBoundary({
  root, rel, gitDir = null, callerCwd = '', extraRoots = [], checkCallerInWt = true,
  prefix = '[tool-guard]', scopeCode = 'task_scope_violation', isShell = false,
}) {
  const roots = [primaryRootFromGitDir(gitDir), root, callerCwd, ...extraRoots].filter(Boolean);
  const agentRole = detectPipelineAgentRole(roots);
  if (agentRole === 'anchasi' || agentRole === 'chanpin') {
    return { reasonCode: 'readonly_role_write', reason: `${prefix} Read-only role (${agentRole}) cannot modify repository files: ${rel}` };
  }
  if (agentRole === 'hanlin' && rel !== 'openspec' && !rel.startsWith('openspec/')) {
    return { reasonCode: 'hanlin_outside_openspec', reason: `${prefix} Author role (hanlin) may only edit under openspec/; blocked: ${rel}` };
  }
  const callerWt = typeof callerCwd === 'string' && callerCwd ? inspectWorktreeAt(callerCwd) : null;
  const callerGuard = callerWt?.isLinked ? readEffectiveTaskGuard(callerWt.gitDir) : null;
  if (callerGuard) {
    const targetAbs = realOr(path.resolve(root, rel));
    if (!isInside(realOr(callerWt.wtRoot), targetAbs)) {
      if (callerGuard.readOnly === true) {
        return { reasonCode: 'readonly_role_write', reason: `${prefix} Read-only guarded workspace (${callerGuard.role || 'observer'}) cannot edit files: ${rel}` };
      }
      return {
        reasonCode: scopeCode,
        reason: `${prefix} Cross-worktree write ${targetAbs} escapes ${callerGuard.taskId || 'task'} frozen Write scope (${(callerGuard.scopes || []).join(', ')}).`,
      };
    }
  }
  const guard = readEffectiveTaskGuard(gitDir);
  if (gitDir) {
    const binding = readJsonObject(path.join(gitDir, 'paseo-change-binding.json'));
    const normRel = normalizeRelPath(rel);
    const isSpecOrHandoff = !normRel || normRel === 'openspec' || normRel.startsWith('openspec/') || normRel === 'handoff-progress.md';
    // SDD contract-before-code lock: size="spec" changes lock non-openspec/ edits until bind-change completes.
    // Applies to workers too: a task guard lease must never bypass an unbound contract.
    if (binding?.mode === 'openspec' && binding?.pendingSpec === true && !isSpecOrHandoff) {
      return {
        reasonCode: 'pending_spec_contract',
        reason: `${prefix} Contract-before-code lock: OpenSpec change "${binding.change || 'openspec'}" is still pending binding. Fill baseline-facts.md, specs/, and tasks.md, then run \`pipeline-run.mjs bind-change ${binding.change || '<name>'}\` before editing ${normRel}.`,
      };
    }
    // ADR-0019: Direct-worktree edits are allowed by default; only strictTdd bindings lock the orchestrator out of code/tests.
    if (!guard && binding?.mode === 'openspec' && binding?.strictTdd === true && !isSpecOrHandoff) {
      return {
        reasonCode: 'orchestrator_direct_code_edit',
        reason: `${prefix} Orchestrator cannot directly edit non-spec path (${normRel}) on strict-tdd Tier 2-Spec feature worktree (${binding.change || 'openspec'}). Dispatch a slice via slice_dispatch (\`ceshi\` for tests, \`gongbu\`/\`gaogong\`/\`jiangzuo\` for implementation).`,
      };
    }
  }
  if (!guard) return null;
  if (guard.readOnly === true) {
    return { reasonCode: 'readonly_role_write', reason: `${prefix} Read-only guarded workspace (${guard.role || 'observer'}) cannot edit files: ${rel}` };
  }
  if (checkCallerInWt && typeof callerCwd === 'string' && callerCwd && !isInside(root, realOr(callerCwd))) return null;
  const normRel = normalizeRelPath(rel);
  if (Array.isArray(guard.immutablePaths) && guard.immutablePaths.some((p) => pathsOverlap(normRel, p))) {
    return { reasonCode: 'immutable_path_write', reason: `${prefix} Immutable test path cannot be edited: ${normRel}` };
  }
  if (guard.change && (rel === `openspec/changes/${guard.change}` || rel.startsWith(`openspec/changes/${guard.change}/`))) {
    return { reasonCode: 'frozen_contract_edit', reason: `${prefix} Frozen OpenSpec contract is read-only for worker ${guard.taskId || ''}: ${rel}` };
  }
  if (rel !== 'handoff-progress.md' && Array.isArray(guard.scopes) && guard.scopes.length > 0 && !isPathWithinScopes(rel, guard.scopes)) {
    const kind = isShell ? `Shell write to ${rel} escapes` : `${rel} is outside`;
    return { reasonCode: scopeCode, reason: `${prefix} ${kind} ${guard.taskId || 'task'} frozen Write scope (${guard.scopes.join(', ')}). Commit valid in-scope work and report "blocked: scope expansion needed for ${rel}".` };
  }
  return null;
}

export function isOrchestratorMeta(meta) {
  if (!meta || typeof meta !== 'object') return false;
  if (String(meta.labels?.['pipeline.role'] || '').trim().toLowerCase() === 'shangshu') return true;
  if (String(meta.profileId || '').trim().toLowerCase() === 'agent_profile_shangshu') return true;
  return ORCHESTRATOR_TITLE_RE.test(`${meta.title || ''} ${meta.name || ''}`);
}

export const isSpawnedWorkerMeta = (meta) => Boolean(meta && typeof meta === 'object' && meta.labels?.['paseo.parent-agent-id'] && !isOrchestratorMeta(meta));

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
  staleMs = 60 * 60 * 1000, now = Date.now(),
} = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) return [];
  const [seen, active] = [new Set(), []];
  for (const dir of [...new Set([targetDir, realOr(targetDir)])]) {
    const agentDir = path.join(paseoHome, 'agents', encodePaseoDir(dir));
    let files;
    try { files = fs.readdirSync(agentDir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const full = path.join(agentDir, name);
      if (staleMs > 0) try { if (now - fs.statSync(full).mtimeMs > Math.max(staleMs * 2, 24 * 3600_000)) continue; } catch { continue; }
      const meta = readJsonObject(full);
      if (!meta || meta.archivedAt || String(meta.lastStatus || '').trim().toLowerCase() !== 'running') continue;
      const id = String(meta.id || name.slice(0, -5)).trim();
      if (!id || id === excludeAgentId || seen.has(id)) continue;
      const ts = Date.parse(meta.lastActivityAt || meta.updatedAt || '');
      if (staleMs > 0 && Number.isFinite(ts) && now - ts > staleMs) continue;
      seen.add(id);
      const leaseRaw = meta.labels?.['pipeline.lease'];
      const writeScope = parseLeaseScope(leaseRaw);
      active.push({ id, title: String(meta.title || meta.name || '').trim(), provider: String(meta.provider || '').trim(), labels: meta.labels && typeof meta.labels === 'object' ? meta.labels : {}, access: classifyAgentMetaAccess(meta), isOrchestrator: isOrchestratorMeta(meta), ...(writeScope.length ? { writeScope } : {}) });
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
    let text = buf.subarray(0, fs.readSync(fd, buf, 0, buf.length, readFrom)).toString('utf8');
    if (readFrom > 0) { const nl = text.indexOf('\n'); text = nl >= 0 ? text.slice(nl + 1) : ''; }
    return text;
  } catch { return ''; } finally { try { fs.closeSync(fd); } catch {} }
}

export function readLatestContextUsage(transcriptPath, maxTailBytes = 48 * 1024) {
  const text = readTranscriptTail(transcriptPath, maxTailBytes);
  let [tokens, model] = [null, null];
  for (const line of text.split('\n')) {
    if (!line.includes('"usage"')) continue;
    try {
      const msg = JSON.parse(line)?.message;
      const u = msg?.usage;
      if (u && typeof u === 'object') {
        const total = (Number(u.input_tokens) || 0) + (Number(u.cache_read_input_tokens) || 0) + (Number(u.cache_creation_input_tokens) || 0);
        if (total > 0) {
          tokens = total;
          if (typeof msg.model === 'string' && msg.model.trim()) model = msg.model.trim();
        }
      }
    } catch {}
  }
  return { tokens, model };
}

export const readLatestContextTokens = (transcriptPath, maxTailBytes = 48 * 1024) => readLatestContextUsage(transcriptPath, maxTailBytes).tokens;

const TELEMETRY_MAX_BYTES = Number(POLICY.telemetryMaxBytes) || (5 * 1024 * 1024);

export function isTempOrFixturePath(target) {
  if (typeof target !== 'string' || !target.trim()) return false;
  const resolved = path.resolve(target).replace(/\\/g, '/');
  const tmpRoot = path.resolve(os.tmpdir()).replace(/\\/g, '/').replace(/\/+$/, '');
  if (resolved === tmpRoot || resolved.startsWith(`${tmpRoot}/`)) return true;
  if (/^\/(?:tmp|var\/folders|private\/var\/folders)(?:\/|$)/.test(resolved)) return true;
  if (/(?:^|\/)(?:fixtures?|__fixtures__|test-fixtures?)(?:\/|$)/i.test(resolved)) return true;
  return false;
}

export function shouldDropProductionTelemetry({ explicitFile = '', targetFile = '', cwd = '', repo = '' } = {}) {
  if (String(explicitFile || '').trim()) return false;
  if (process.env.NODE_TEST_CONTEXT) return true;
  const prodFile = path.resolve(path.join(os.homedir(), '.paseo', 'harness-metrics.jsonl'));
  const resolvedTarget = targetFile ? path.resolve(targetFile) : prodFile;
  if (resolvedTarget !== prodFile) return false;
  if (cwd && isTempOrFixturePath(cwd)) return true;
  if (repo && (isTempOrFixturePath(repo) || repo === 'repo' || /^(?:paseo-test|tmp|fixture)-/i.test(repo))) return true;
  return false;
}

export function emitTelemetry(record) {
  try {
    if (['0', 'off', 'false'].includes(String(process.env.PIPELINE_TELEMETRY ?? '').trim().toLowerCase())) return;
    if (!record || typeof record !== 'object') return;
    const explicitFile = String(process.env.PIPELINE_TELEMETRY_FILE || '').trim();
    const { cwd, ...rest } = record;
    let repo = rest.repo;
    if (!repo && typeof cwd === 'string' && cwd) {
      const wt = inspectWorktreeAt(cwd);
      const baseDir = wt ? (wt.isLinked ? (primaryRootFromGitDir(wt.gitDir) || wt.wtRoot) : wt.wtRoot) : cwd;
      repo = path.basename(baseDir);
    }
    const file = explicitFile || path.join(process.env.PASEO_HOME || path.join(os.homedir(), '.paseo'), 'harness-metrics.jsonl');
    if (shouldDropProductionTelemetry({ explicitFile, targetFile: file, cwd: typeof cwd === 'string' ? cwd : '', repo: typeof repo === 'string' ? repo : '' })) return;
    const line = JSON.stringify({ ts: Date.now(), source: 'cli-hook', ...rest, ...(repo ? { repo } : {}) });
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size >= TELEMETRY_MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch {}
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch {}
}

const SLEEP_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;
export function sleepMsSync(ms) {
  const wait = Math.max(1, Math.floor(Number(ms) || 1));
  if (SLEEP_BUF) try { Atomics.wait(SLEEP_BUF, 0, 0, wait); return; } catch {}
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
      try { if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      if (Date.now() >= deadline) break;
      sleepMsSync(pollMs);
    }
  }
  if (!acquired) return { acquired: false, value: undefined };
  try { return { acquired: true, value: fn() }; }
  finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {} }
}
