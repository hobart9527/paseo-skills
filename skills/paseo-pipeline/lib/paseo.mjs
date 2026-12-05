// Single Paseo CLI & profile config adapter shared by pipeline scripts and hooks.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realOrResolved } from './paths.mjs';
import { ROLES, profileIdOf } from './roles.mjs';

const GENERIC_ROLE_PREFIXES = /^(?:兼容入口|测试|开发|审查|调研|架构|协调|攻坚|界面)$/;

export const paseoHome = () => process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');

export function loadProfiles({ configPath = null, home = null, strict = false } = {}) {
  const file = configPath || path.join(home || paseoHome(), 'config.json');
  try {
    const profiles = JSON.parse(fs.readFileSync(file, 'utf8'))?.daemon?.agentProfiles;
    return Array.isArray(profiles) ? profiles : [];
  } catch (err) {
    if (strict) throw err;
    return [];
  }
}

export const profilePair = (profile) => (profile?.provider && profile?.model ? `${profile.provider}/${profile.model}` : null);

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
  const data = tryJson(res.stdout);
  const ok = !res.error && res.status === 0;
  const detail = (res.stderr || res.error?.message || res.stdout || '').trim();
  return { ok, status: res.status ?? 1, res, data, detail };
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

export const inspectPaseoAgent = inspectAgent;

export const providerOf = (a) => {
  const v = a?.provider ?? a?.Provider;
  return typeof v === 'string' && v.includes('/') ? v.toLowerCase() : null;
};

export const modelOf = (a) => providerOf(a) || (() => {
  const p = a?.provider ?? a?.Provider;
  const m = a?.model ?? a?.Model;
  return p && m ? `${p}/${m}`.toLowerCase() : null;
})();

export const nameOf = (a) => (typeof (a?.name ?? a?.Name) === 'string' ? (a?.name ?? a?.Name) : '');

export function findAgents(agentId, agents) {
  const wanted = String(agentId || '').toLowerCase();
  return wanted ? agents.filter((a) => [a.id, a.shortId].some((v) => typeof v === 'string' && v.toLowerCase().startsWith(wanted))) : [];
}

export function listPaseoAgents({ label = null, timeout = 10_000 } = {}) {
  const args = ['ls', '--global', '--background', ...(label ? ['--label', label] : []), '--json'];
  const r = runPaseoJson(args, timeout);
  if (!r.ok) return { error: `cannot read Paseo state (\`paseo ${args.join(' ')}\`)` };
  if (r.data === null) return { error: 'invalid JSON from `paseo ls --json`' };
  return Array.isArray(r.data) ? { agents: r.data } : { error: 'invalid Paseo agent list' };
}

export function listPaseoWorkspaces({ timeout = 10_000 } = {}) {
  const r = runPaseoJson(['workspace', 'ls', '--background', '--json'], timeout);
  if (!r.ok) return { error: `cannot read Paseo workspaces (\`paseo workspace ls --background --json\`${r.detail ? `: ${r.detail}` : ''})` };
  if (r.data === null) return { error: 'invalid JSON from `paseo workspace ls --background --json`' };
  return Array.isArray(r.data) ? { workspaces: r.data } : { error: 'invalid Paseo workspace list' };
}

export function resolveProfileForRole(roleQuery, { configPath = null, home = null } = {}) {
  const key = String(roleQuery || '').trim().toLowerCase();
  if (!key) return null;
  const mappedId = (ROLES[key]?.profileId || profileIdOf(key)).toLowerCase();
  return loadProfiles({ configPath, home }).find((p) => {
    const pid = String(p?.id || '').trim().toLowerCase();
    return Boolean(profilePair(p)) && (pid === mappedId || pid === `agent_profile_${key}` || String(p?.name || '').trim().toLowerCase().startsWith(key));
  }) || null;
}

export function ensureLocalWorkspace(dir, { title = null, background = true, timeout = 15_000 } = {}) {
  const realDir = realOrResolved(dir);
  const existing = listPaseoWorkspaces({ timeout: Math.min(timeout, 10_000) }).workspaces?.find((ws) => ws?.cwd && realOrResolved(ws.cwd) === realDir);
  if (existing?.workspaceId) return { ok: true, reused: true, workspaceId: existing.workspaceId, cwd: realDir, workspace: existing };
  const args = [
    'workspace', 'create', '--isolation', 'local', '--path', realDir,
    ...(title ? ['--title', String(title).slice(0, 80)] : []),
    ...(background === true ? ['--background'] : background === false ? ['--no-background'] : []),
    '--json',
  ];
  const r = runPaseoJson(args, timeout);
  return (!r.ok || !r.data?.workspaceId)
    ? { ok: false, error: `paseo workspace create failed: ${r.detail}` }
    : { ok: true, reused: false, workspaceId: r.data.workspaceId, cwd: realDir, workspace: r.data };
}

export function dispatchPaseoAgent({
  role = null, provider = null, model = null, thinkingOptionId = null, modeId = null,
  title, prompt, workspaceId = null, cwd = null, labels = null, wait = false, timeout = 30_000, configPath = null,
} = {}) {
  const prof = !provider && role ? resolveProfileForRole(role, { configPath }) : null;
  const p = provider || prof?.provider;
  if (!p || !prompt) return { ok: false, error: 'provider (or resolvable role) and prompt are required' };
  const args = ['run', ...(wait ? [] : ['--no-wait'])];
  const pairs = [
    ['--title', title ? String(title).slice(0, 60) : null],
    ['--provider', p],
    ['--model', model || prof?.model],
    ['--thinking', thinkingOptionId || prof?.thinkingOptionId],
    ['--mode', modeId || prof?.modeId],
    ['--workspace', workspaceId],
    ['--cwd', !workspaceId && cwd ? path.resolve(cwd) : null],
  ];
  for (const [flag, val] of pairs) if (val) args.push(flag, val);
  for (const [k, v] of Object.entries(labels || {})) if (v !== undefined && v !== null) args.push('--label', `${k}=${v}`);
  args.push('--json', String(prompt));
  const r = runPaseoJson(args, timeout);
  return (!r.ok || !r.data?.agentId)
    ? { ok: false, error: `paseo run failed: ${r.detail}` }
    : { ok: true, agentId: r.data.agentId, status: r.data.status, data: r.data };
}

export function waitPaseoAgent(agentId, { timeoutSeconds = 600 } = {}) {
  const secs = Math.max(1, Math.round(timeoutSeconds));
  const r = runPaseoJson(['wait', agentId, '--timeout', `${secs}s`, '--json'], (secs + 15) * 1000);
  if (r.res.error || (!r.ok && !r.data)) {
    return { ok: false, agentId, status: 'error', error: (r.res.stderr || r.res.error?.message || 'paseo wait failed').trim() };
  }
  return { ok: r.data?.status === 'idle', agentId: r.data?.agentId || agentId, status: r.data?.status || 'error', message: r.data?.message || '', data: r.data };
}

export function getPaseoAgentLogs(agentId, { tail = 20, filter = 'text', timeout = 10_000 } = {}) {
  const r = runPaseoJson(['logs', agentId, '--tail', String(tail), '--filter', filter, '--json'], timeout);
  if (!r.ok) return { ok: false, entries: [], lastText: '', error: (r.res.stderr || r.res.error?.message || 'paseo logs failed').trim() };
  const entries = Array.isArray(r.data) ? r.data
    : (Array.isArray(r.data?.entries) ? r.data.entries : String(r.res.stdout || '').split('\n').map(tryJson).filter(Boolean));
  const parts = entries.map((e) => (typeof e === 'string' ? e : (e?.text ?? e?.message ?? e?.content ?? ''))).filter((t) => typeof t === 'string' && t.trim());
  return { ok: true, entries, lastText: parts.at(-1) || parts.join('\n') };
}

export function sendPaseoPrompt(agentId, prompt, { behavior = null, wait = false, timeout = 30_000 } = {}) {
  const tmpFile = path.join(os.tmpdir(), `paseo-send-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, String(prompt || ''), 'utf8');
  try {
    const args = ['send', agentId, '--prompt-file', tmpFile, ...(behavior ? ['--behavior', behavior] : []), ...(wait ? [] : ['--no-wait']), '--json'];
    const r = runPaseoJson(args, timeout);
    if (!r.ok || !r.data) return { ok: false, agentId, error: r.detail || 'paseo send failed' };
    return { ok: true, agentId: r.data.agentId || agentId, status: r.data.status, message: r.data.message || '', data: r.data };
  } finally {
    try { fs.rmSync(tmpFile, { force: true }); } catch {}
  }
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
