// Single Paseo CLI & profile config adapter shared by pipeline scripts and hooks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { realOrResolved } from './paths.mjs';
import { ROLES, profileIdOf, roleFallbackChain } from './roles.mjs';

const GENERIC_ROLE_PREFIXES = /^(?:兼容入口|测试|开发|审查|调研|架构|协调|攻坚|界面)$/;
const profileCache = new Map();

export const paseoHome = () => process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');

export function loadProfiles({ configPath = null, home = null, strict = false } = {}) {
  const file = configPath || path.join(home || paseoHome(), 'config.json');
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    const cached = profileCache.get(file);
    if (cached && cached.mtimeMs === mtimeMs) return cached.profiles;
    const profiles = JSON.parse(fs.readFileSync(file, 'utf8'))?.daemon?.agentProfiles;
    const list = Array.isArray(profiles) ? profiles : [];
    profileCache.set(file, { mtimeMs, profiles: list });
    return list;
  } catch (err) {
    if (strict) throw err;
    return [];
  }
}

export const profilePair = (p) => (p?.provider && p?.model ? `${p.provider}/${p.model}` : null);

export function profileMatchTokens(profile, { strict = false } = {}) {
  const tokens = new Set();
  const id = typeof profile?.id === 'string' ? profile.id.trim() : '';
  if (id) tokens.add(id.toLowerCase());
  const idMatch = id.match(/^agent_profile_([a-z][a-z0-9-]+)$/i);
  if (idMatch) tokens.add(idMatch[1].toLowerCase());
  const name = typeof profile?.name === 'string' ? profile.name.trim() : '';
  if (name) {
    tokens.add(name.toLowerCase());
    for (const m of name.matchAll(/[（(]([^）)]+)[）)]/g)) {
      const inner = m[1].trim();
      if (!inner || (strict && /[，,]/.test(inner))) continue;
      if (!strict) tokens.add(inner.toLowerCase());
      else if (/^[a-z0-9-]+$/i.test(inner) ? inner.length >= 3 : (inner.length >= 2 && inner.length <= 6)) {
        tokens.add(/^[a-z0-9-]+$/i.test(inner) ? inner.toLowerCase() : inner);
      }
    }
    const lead = name.split(/[\s（(]/)[0].trim();
    if (!strict && lead) tokens.add(lead.toLowerCase());
    else if (strict && lead.length >= 2 && !GENERIC_ROLE_PREFIXES.test(lead) && (!/^[a-z0-9-]+$/i.test(lead) || lead.length >= 3)) {
      tokens.add(/^[a-z0-9-]+$/i.test(lead) ? lead.toLowerCase() : lead);
    }
  }
  return [...tokens];
}

const tryJson = (text) => { try { return JSON.parse(String(text || '').trim()); } catch { return null; } };

function runPaseoJson(args, timeout = 10_000) {
  const res = spawnSync('paseo', args, { encoding: 'utf8', timeout });
  return { ok: !res.error && res.status === 0, status: res.status ?? 1, res, data: tryJson(res.stdout), detail: (res.stderr || res.error?.message || res.stdout || '').trim() };
}

function runPaseoJsonAsync(args, timeout = 10_000) {
  return new Promise((resolve) => {
    execFile('paseo', args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const [out, errText] = [String(stdout || ''), String(stderr || '')];
      const status = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ ok: !error && status === 0, status, res: { error: error || null, status, stdout: out, stderr: errText }, data: tryJson(out), detail: (errText || error?.message || out || '').trim() });
    });
  });
}

export function listAgents() {
  const r = runPaseoJson(['ls', '--all', '--json']);
  if (!r.ok) return { error: 'cannot resolve agent provider/model from `paseo ls --all --json`' };
  return Array.isArray(r.data) ? { agents: r.data } : { error: 'invalid JSON from `paseo ls --all --json`' };
}

export function inspectAgent(agentId, { timeout = 10_000 } = {}) {
  const r = runPaseoJson(['inspect', agentId, '--json'], timeout);
  return r.ok && r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : null;
}
export async function inspectAgentAsync(agentId, { timeout = 10_000 } = {}) {
  const r = await runPaseoJsonAsync(['inspect', agentId, '--json'], timeout);
  return r.ok && r.data && typeof r.data === 'object' && !Array.isArray(r.data) ? r.data : null;
}
export const inspectPaseoAgent = inspectAgent;
export const nameOf = (a) => (typeof (a?.name ?? a?.Name) === 'string' ? (a?.name ?? a?.Name) : '');
export const findAgents = (agentId, agents) => {
  const wanted = String(agentId || '').toLowerCase();
  return wanted ? agents.filter((a) => [a.id, a.shortId].some((v) => typeof v === 'string' && v.toLowerCase().startsWith(wanted))) : [];
};

export function listPaseoAgents({ label = null, timeout = 10_000 } = {}) {
  const args = ['ls', '--global', '--background', ...(label ? ['--label', label] : []), '--json'];
  const r = runPaseoJson(args, timeout);
  if (!r.ok) return { error: `cannot read Paseo state (\`paseo ${args.join(' ')}\`)` };
  return r.data === null ? { error: 'invalid JSON from `paseo ls --json`' } : (Array.isArray(r.data) ? { agents: r.data } : { error: 'invalid Paseo agent list' });
}

const parseWsList = (r) => (!r.ok
  ? { error: `cannot read Paseo workspaces (\`paseo workspace ls --background --json\`${r.detail ? `: ${r.detail}` : ''})` }
  : (r.data === null ? { error: 'invalid JSON from `paseo workspace ls --background --json`' } : (Array.isArray(r.data) ? { workspaces: r.data } : { error: 'invalid Paseo workspace list' })));

export const listPaseoWorkspaces = ({ timeout = 10_000 } = {}) => parseWsList(runPaseoJson(['workspace', 'ls', '--background', '--json'], timeout));
export const listPaseoWorkspacesAsync = async ({ timeout = 10_000 } = {}) => parseWsList(await runPaseoJsonAsync(['workspace', 'ls', '--background', '--json'], timeout));

export function resolveProfileForRole(roleQuery, { configPath = null, home = null } = {}) {
  const key = String(roleQuery || '').trim().toLowerCase();
  if (!key) return null;
  const mappedId = (ROLES[key]?.profileId || profileIdOf(key)).toLowerCase();
  return loadProfiles({ configPath, home }).find((p) => {
    const pid = String(p?.id || '').trim().toLowerCase();
    return Boolean(profilePair(p)) && (pid === mappedId || pid === `agent_profile_${key}` || String(p?.name || '').trim().toLowerCase().startsWith(key));
  }) || null;
}

const wsCreateArgs = (realDir, { title = null, background = true } = {}) => [
  'workspace', 'create', '--isolation', 'local', '--path', realDir,
  ...(title ? ['--title', String(title).slice(0, 80)] : []),
  ...(background === true ? ['--background'] : background === false ? ['--no-background'] : []),
  '--json',
];
const parseWsCreate = (r, realDir) => (!r.ok || !r.data?.workspaceId
  ? { ok: false, error: `paseo workspace create failed: ${r.detail}` }
  : { ok: true, reused: false, workspaceId: r.data.workspaceId, cwd: realDir, workspace: r.data });

export function ensureLocalWorkspace(dir, { title = null, background = true, timeout = 15_000 } = {}) {
  const realDir = realOrResolved(dir);
  const existing = listPaseoWorkspaces({ timeout: Math.min(timeout, 10_000) }).workspaces?.find((ws) => ws?.cwd && realOrResolved(ws.cwd) === realDir);
  return existing?.workspaceId
    ? { ok: true, reused: true, workspaceId: existing.workspaceId, cwd: realDir, workspace: existing }
    : parseWsCreate(runPaseoJson(wsCreateArgs(realDir, { title, background }), timeout), realDir);
}

export async function ensureLocalWorkspaceAsync(dir, { title = null, background = true, timeout = 15_000 } = {}) {
  const realDir = realOrResolved(dir);
  const existing = (await listPaseoWorkspacesAsync({ timeout: Math.min(timeout, 10_000) })).workspaces?.find((ws) => ws?.cwd && realOrResolved(ws.cwd) === realDir);
  return existing?.workspaceId
    ? { ok: true, reused: true, workspaceId: existing.workspaceId, cwd: realDir, workspace: existing }
    : parseWsCreate(await runPaseoJsonAsync(wsCreateArgs(realDir, { title, background }), timeout), realDir);
}

function buildDispatchRequest({ role = null, provider = null, model = null, thinkingOptionId = null, modeId = null, title, prompt, workspaceId = null, cwd = null, labels = null, wait = false, configPath = null } = {}) {
  const prof = !provider && role ? resolveProfileForRole(role, { configPath }) : null;
  const p = provider || prof?.provider;
  if (!p || !prompt) return { error: 'provider (or resolvable role) and prompt are required' };
  const args = ['run', ...(wait ? [] : ['--no-wait'])];
  for (const [flag, val] of [
    ['--title', title ? String(title).slice(0, 60) : null], ['--provider', p],
    ['--model', model || prof?.model], ['--thinking', thinkingOptionId || prof?.thinkingOptionId],
    ['--mode', modeId || prof?.modeId], ['--workspace', workspaceId],
    ['--cwd', !workspaceId && cwd ? path.resolve(cwd) : null],
  ]) if (val) args.push(flag, val);
  for (const [k, v] of Object.entries(labels || {})) if (v !== undefined && v !== null) args.push('--label', `${k}=${v}`);
  args.push('--json', String(prompt));
  return { args };
}

const parseDispatch = (r) => (!r.ok || !r.data?.agentId ? { ok: false, error: `paseo run failed: ${r.detail}` } : { ok: true, agentId: r.data.agentId, status: r.data.status, data: r.data });
export const dispatchPaseoAgent = (opts = {}) => { const req = buildDispatchRequest(opts); return req.error ? { ok: false, error: req.error } : parseDispatch(runPaseoJson(req.args, opts.timeout ?? 30_000)); };
export const dispatchPaseoAgentAsync = async (opts = {}) => { const req = buildDispatchRequest(opts); return req.error ? { ok: false, error: req.error } : parseDispatch(await runPaseoJsonAsync(req.args, opts.timeout ?? 30_000)); };

const parseWait = (id, r) => (r.res.error || (!r.ok && !r.data)
  ? { ok: false, agentId: id, status: 'error', error: (r.res.stderr || r.res.error?.message || 'paseo wait failed').trim() }
  : { ok: r.data?.status === 'idle', agentId: r.data?.agentId || id, status: r.data?.status || 'error', message: r.data?.message || '', data: r.data });
export const waitPaseoAgent = (id, { timeoutSeconds = 600 } = {}) => { const s = Math.max(1, Math.round(timeoutSeconds)); return parseWait(id, runPaseoJson(['wait', id, '--timeout', `${s}s`, '--json'], (s + 15) * 1000)); };
export const waitPaseoAgentAsync = async (id, { timeoutSeconds = 600 } = {}) => { const s = Math.max(1, Math.round(timeoutSeconds)); return parseWait(id, await runPaseoJsonAsync(['wait', id, '--timeout', `${s}s`, '--json'], (s + 15) * 1000)); };

const TERMINAL_AGENT_STATUSES = new Set(['idle', 'closed', 'error', 'permission']);
const PROVIDER_FAULT_RE = /(?:unexpected status\s+(?:429|50[234])|503\s+Service\s+Unavailable|429\s+Too\s+Many\s+Requests|Individual\s+quota\s+reached|quota\s+(?:reached|exceeded)|rate[_\s-]?limit(?:ed)?|overloaded_error|ECONNRESET|service\s+unavailable)/i;
const QUOTA_FAULT_RE = /(?:Individual\s+quota\s+reached|quota\s+(?:reached|exceeded))/i;

export const isProviderFaultText = (text) => PROVIDER_FAULT_RE.test(String(text || ''));

export function providerHealthPath(home = null) {
  if (process.env.PIPELINE_PROVIDER_HEALTH_FILE) return process.env.PIPELINE_PROVIDER_HEALTH_FILE;
  return path.join(home || paseoHome(), 'provider-health.json');
}

export function readProviderHealth({ home = null } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(providerHealthPath(home), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

export function isProviderCoolingDown(pair, { home = null, now = Date.now() } = {}) {
  if (!pair) return false;
  const rec = readProviderHealth({ home })[pair];
  return Boolean(rec && typeof rec.cooldownUntil === 'number' && rec.cooldownUntil > now);
}

export function markProviderUnhealthy(pair, { reason = 'provider_fault', cooldownMs = null, home = null, now = Date.now() } = {}) {
  if (!pair) return null;
  const file = providerHealthPath(home);
  const current = readProviderHealth({ home });
  const ms = typeof cooldownMs === 'number' && cooldownMs > 0
    ? cooldownMs
    : (QUOTA_FAULT_RE.test(String(reason)) ? 30 * 60_000 : 5 * 60_000);
  const entry = { cooldownUntil: now + ms, reason: String(reason || 'provider_fault').slice(0, 180), updatedAt: new Date(now).toISOString() };
  current[pair] = entry;
  // Prune stale expired entries
  for (const [k, v] of Object.entries(current)) {
    if (!v || typeof v.cooldownUntil !== 'number' || v.cooldownUntil <= now - 60_000) delete current[k];
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${now}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
  } catch {}
  return entry;
}

export function resolveHealthyProfileForRole(roleQuery, { configPath = null, home = null, now = Date.now(), excludePairs = [] } = {}) {
  const excluded = new Set(excludePairs || []);
  const chain = roleFallbackChain(roleQuery);
  const skipped = [];
  let primary = null;
  for (const candidateRole of chain) {
    const prof = resolveProfileForRole(candidateRole, { configPath, home });
    if (!prof) continue;
    const pair = profilePair(prof);
    if (!primary) primary = { profile: prof, roleUsed: candidateRole, pair };
    if (pair && (excluded.has(pair) || isProviderCoolingDown(pair, { home, now }))) {
      skipped.push({ role: candidateRole, pair });
      continue;
    }
    return { profile: prof, roleUsed: candidateRole, pair, failedOver: candidateRole !== chain[0], skipped };
  }
  return primary
    ? { ...primary, failedOver: false, allCoolingDown: true, skipped }
    : { profile: null, roleUsed: chain[0] || null, pair: null, failedOver: false, skipped };
}

/** Activity-driven terminal waiter (ADR-0014): never mistakes a live running agent for finished. */
export async function waitPaseoAgentUntilTerminalAsync(id, {
  sliceSec = 120, stallSec = 360, maxWallSec = 2400,
  waitFn = waitPaseoAgentAsync, inspectFn = inspectAgentAsync, nowFn = Date.now,
} = {}) {
  const startedAt = nowFn();
  let lastProgressAt = startedAt;
  let lastActivityKey = null;
  const maxMs = Math.max(sliceSec, maxWallSec) * 1000;
  const stallMs = Math.max(sliceSec, stallSec) * 1000;

  for (;;) {
    const elapsedMs = nowFn() - startedAt;
    const remSec = Math.max(1, Math.min(sliceSec, Math.ceil((maxMs - elapsedMs) / 1000)));
    const waited = await waitFn(id, { timeoutSeconds: remSec });
    const st = String(waited?.status || '').toLowerCase();
    if (st === 'idle' || st === 'closed') return { ...waited, ok: true, status: st, terminal: true };
    if (st === 'permission') return { ...waited, ok: false, status: 'permission', terminal: true };
    if (st === 'error' && waited?.error && !/timed?\s*out/i.test(String(waited.error))) {
      return { ...waited, ok: false, status: 'error', terminal: true };
    }

    const inspected = await inspectFn(id).catch(() => null);
    const inspSt = String(inspected?.status || inspected?.lastStatus || '').toLowerCase();
    if (inspSt === 'idle' || inspSt === 'closed') {
      return { ok: true, agentId: id, status: inspSt, terminal: true, message: inspected?.lastMessage || waited?.message || '', data: inspected };
    }
    if (inspSt === 'error' || inspSt === 'permission') {
      return { ok: false, agentId: id, status: inspSt, terminal: true, error: inspected?.error || waited?.error || waited?.message || inspSt, data: inspected };
    }

    const now = nowFn();
    if (inspected) {
      const key = JSON.stringify([inspected.updatedAt || null, inspected.lastActivityAt || null, inspected.updateCount ?? null, inspected.turnCount ?? null]);
      if (lastActivityKey === null || key !== lastActivityKey) {
        lastActivityKey = key;
        lastProgressAt = now;
      }
    }
    if (now - startedAt >= maxMs) {
      return { ok: false, agentId: id, status: 'timeout', terminal: false, error: `agent ${id} exceeded max wall time (${maxWallSec}s) while still ${inspSt || 'running'}` };
    }
    if (now - lastProgressAt >= stallMs) {
      return { ok: false, agentId: id, status: 'stalled', terminal: false, error: `agent ${id} stalled with no activity progress for ${stallSec}s` };
    }
    if (!inspected && !TERMINAL_AGENT_STATUSES.has(st)) {
      return { ok: false, agentId: id, status: st || 'timeout', terminal: false, error: waited?.error || waited?.message || `wait timed out and inspect failed for ${id}` };
    }
  }
}

const parseLogs = (r) => {
  if (!r.ok) return { ok: false, entries: [], lastText: '', error: (r.res.stderr || r.res.error?.message || 'paseo logs failed').trim() };
  const entries = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.entries) ? r.data.entries : String(r.res.stdout || '').split('\n').map(tryJson).filter(Boolean));
  const parts = entries.map((e) => (typeof e === 'string' ? e : (e?.text ?? e?.message ?? e?.content ?? ''))).filter((t) => typeof t === 'string' && t.trim());
  return { ok: true, entries, lastText: parts.at(-1) || parts.join('\n') };
};
export const getPaseoAgentLogs = (id, { tail = 20, filter = 'text', timeout = 10_000 } = {}) => parseLogs(runPaseoJson(['logs', id, '--tail', String(tail), '--filter', filter, '--json'], timeout));
export const getPaseoAgentLogsAsync = async (id, { tail = 20, filter = 'text', timeout = 10_000 } = {}) => parseLogs(await runPaseoJsonAsync(['logs', id, '--tail', String(tail), '--filter', filter, '--json'], timeout));

const parseSend = (id, r) => (!r.ok || !r.data ? { ok: false, agentId: id, error: r.detail || 'paseo send failed' } : { ok: true, agentId: r.data.agentId || id, status: r.data.status, message: r.data.message || '', data: r.data });
const writeTmpPrompt = (prompt) => {
  const f = path.join(os.tmpdir(), `paseo-send-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  fs.writeFileSync(f, String(prompt || ''), 'utf8');
  return f;
};
export function sendPaseoPrompt(id, prompt, { behavior = null, wait = false, timeout = 30_000 } = {}) {
  const f = writeTmpPrompt(prompt);
  try { return parseSend(id, runPaseoJson(['send', id, '--prompt-file', f, ...(behavior ? ['--behavior', behavior] : []), ...(wait ? [] : ['--no-wait']), '--json'], timeout)); }
  finally { try { fs.rmSync(f, { force: true }); } catch {} }
}
export async function sendPaseoPromptAsync(id, prompt, { behavior = null, wait = false, timeout = 30_000 } = {}) {
  const f = writeTmpPrompt(prompt);
  try { return parseSend(id, await runPaseoJsonAsync(['send', id, '--prompt-file', f, ...(behavior ? ['--behavior', behavior] : []), ...(wait ? [] : ['--no-wait']), '--json'], timeout)); }
  finally { try { fs.rmSync(f, { force: true }); } catch {} }
}

export function parseReviewVerdict(text) {
  const raw = String(text || '').trim();
  if (!raw) return { verdict: null, reason: 'empty reviewer output' };
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = /^(?:[-*#>]+\s*)?(?:\*{0,2})(?:VERDICT|RESULT|Decision)?\s*:?\s*\*{0,2}\b(PASS|BLOCKED|INCOMPLETE)\b\*{0,2}(?:\s*[-—:]\s*(.+))?$/i.exec(lines[i]);
    if (m) return { verdict: m[1].toUpperCase(), reason: (m[2] || '').trim() };
  }
  const matches = [...raw.matchAll(/\b(BLOCKED|INCOMPLETE|PASS)\b/g)];
  if (matches.length) return { verdict: matches.at(-1)[1].toUpperCase(), reason: lines.at(-1) || '' };
  return { verdict: null, reason: lines.slice(-3).join(' ').slice(0, 200) };
}

export function parseAutoReviewOutput(rawText, defaultReviewer = 'anchasi-auto') {
  let reviewerId = defaultReviewer;
  let parsed = parseReviewVerdict(rawText);
  try {
    const j = JSON.parse(rawText);
    if (j && typeof j.verdict === 'string') {
      parsed = { verdict: j.verdict.toUpperCase(), reason: String(j.reason || '') };
      if (j.reviewer) reviewerId = String(j.reviewer);
    }
  } catch {}
  return { ...parsed, reviewerId };
}
