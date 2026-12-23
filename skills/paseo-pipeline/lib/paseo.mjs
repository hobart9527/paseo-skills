// Single Paseo CLI, profile resolver, and provider circuit-breaker adapter.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realOrResolved } from './paths.mjs';
import { ROLES, profileIdOf, roleFallbackChain } from './roles.mjs';
import { findActiveWorktreeAgents } from './hook-core.mjs';

const GENERIC_ROLE_PREFIXES = /^(?:兼容入口|测试|开发|审查|调研|架构|协调|攻坚|界面)$/;
const profileCache = new Map();
const PROVIDER_FAULT_RE = /(?:unexpected status\s+(?:429|50[234])|503\s+Service\s+Unavailable|429\s+Too\s+Many\s+Requests|Individual\s+quota\s+reached|quota\s+(?:reached|exceeded)|rate[_\s-]?limit(?:ed)?|overloaded_error|ECONNRESET|service\s+unavailable)/i;
const QUOTA_FAULT_RE = /(?:Individual\s+quota\s+reached|quota\s+(?:reached|exceeded))/i;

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

export function listPaseoWorkspaces({ timeout = 10_000 } = {}) {
  const r = runPaseoJson(['workspace', 'ls', '--background', '--json'], timeout);
  if (!r.ok) return { error: `cannot read Paseo workspaces${r.detail ? `: ${r.detail}` : ''}` };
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
  const args = ['workspace', 'create', '--isolation', 'local', '--path', realDir, ...(title ? ['--title', String(title).slice(0, 80)] : []), ...(background === true ? ['--background'] : background === false ? ['--no-background'] : []), '--json'];
  const r = runPaseoJson(args, timeout);
  return !r.ok || !r.data?.workspaceId
    ? { ok: false, error: `paseo workspace create failed: ${r.detail}` }
    : { ok: true, reused: false, workspaceId: r.data.workspaceId, cwd: realDir, workspace: r.data };
}

export function archiveLocalWorkspaceForPath(dir, { home = null, excludeAgentId = null, timeout = 10_000, runner = runPaseoJson } = {}) {
  const flag = String(process.env.PIPELINE_ARCHIVE_WORKSPACES ?? '').trim().toLowerCase();
  if (flag === '0' || flag === 'off' || flag === 'false') return { ok: true, skipped: true, reason: 'disabled' };
  if (!dir) return { ok: true, skipped: true, reason: 'no-dir' };
  const baseHome = home || paseoHome();
  const realDir = realOrResolved(dir);
  let workspaces;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(baseHome, 'projects', 'workspaces.json'), 'utf8'));
    workspaces = Array.isArray(parsed) ? parsed : [];
  } catch {
    return { ok: true, skipped: true, reason: 'no-registry' };
  }
  const match = workspaces
    .filter((ws) => ws && !ws.archivedAt && typeof ws.workspaceId === 'string' && ws.workspaceId.trim()
      && [ws.cwd, ws.worktreeRoot].some((p) => typeof p === 'string' && p && realOrResolved(p) === realDir))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
  if (!match) return { ok: true, skipped: true, reason: 'not-found' };
  const workspaceId = match.workspaceId.trim();
  try {
    if (findActiveWorktreeAgents(realDir, { paseoHome: baseHome, ...(excludeAgentId ? { excludeAgentId: String(excludeAgentId).trim() } : {}) }).length > 0) {
      return { ok: false, skipped: true, reason: 'active-agent', workspaceId };
    }
  } catch {}
  const r = runner(['workspace', 'archive', workspaceId, '--json'], timeout);
  return r.ok
    ? { ok: true, archived: true, workspaceId }
    : { ok: false, archived: false, workspaceId, error: r.detail || 'paseo workspace archive failed' };
}

export function dispatchPaseoAgent({ role = null, provider = null, model = null, thinkingOptionId = null, modeId = null, title, prompt, workspaceId = null, cwd = null, labels = null, wait = false, configPath = null, timeout = 30_000 } = {}) {
  const prof = !provider && role ? resolveProfileForRole(role, { configPath }) : null;
  const p = provider || prof?.provider;
  if (!p || !prompt) return { ok: false, error: 'provider (or resolvable role) and prompt are required' };
  const args = ['run', ...(wait ? [] : ['--no-wait'])];
  for (const [flag, val] of [
    ['--title', title ? String(title).slice(0, 60) : null], ['--provider', p],
    ['--model', model || prof?.model], ['--thinking', thinkingOptionId || prof?.thinkingOptionId],
    ['--mode', modeId || prof?.modeId], ['--workspace', workspaceId],
    ['--cwd', !workspaceId && cwd ? path.resolve(cwd) : null],
  ]) if (val) args.push(flag, val);
  for (const [k, v] of Object.entries(labels || {})) if (v !== undefined && v !== null) args.push('--label', `${k}=${v}`);
  args.push('--json', String(prompt));
  const r = runPaseoJson(args, timeout);
  return !r.ok || !r.data?.agentId ? { ok: false, error: `paseo run failed: ${r.detail}` } : { ok: true, agentId: r.data.agentId, status: r.data.status, data: r.data };
}

export function waitPaseoAgent(id, { timeoutSeconds = 600 } = {}) {
  const s = Math.max(1, Math.round(timeoutSeconds));
  const r = runPaseoJson(['wait', id, '--timeout', `${s}s`, '--json'], (s + 15) * 1000);
  if (r.res.error || (!r.ok && !r.data)) return { ok: false, agentId: id, status: 'error', error: (r.res.stderr || r.res.error?.message || 'paseo wait failed').trim() };
  return { ok: r.data?.status === 'idle', agentId: r.data?.agentId || id, status: r.data?.status || 'error', message: r.data?.message || '', data: r.data };
}

export function getPaseoAgentLogs(id, { tail = 20, filter = 'text', timeout = 10_000 } = {}) {
  const r = runPaseoJson(['logs', id, '--tail', String(tail), '--filter', filter, '--json'], timeout);
  if (!r.ok) return { ok: false, entries: [], lastText: '', error: (r.res.stderr || r.res.error?.message || 'paseo logs failed').trim() };
  const entries = Array.isArray(r.data) ? r.data : (Array.isArray(r.data?.entries) ? r.data.entries : String(r.res.stdout || '').split('\n').map(tryJson).filter(Boolean));
  const parts = entries.map((e) => (typeof e === 'string' ? e : (e?.text ?? e?.message ?? e?.content ?? ''))).filter((t) => typeof t === 'string' && t.trim());
  return { ok: true, entries, lastText: parts.at(-1) || parts.join('\n') };
}

export const isProviderFaultText = (text) => PROVIDER_FAULT_RE.test(String(text || ''));
export const providerHealthPath = (home = null) => process.env.PIPELINE_PROVIDER_HEALTH_FILE || path.join(home || paseoHome(), 'provider-health.json');

export function readProviderHealth({ home = null } = {}) {
  try {
    const raw = JSON.parse(fs.readFileSync(providerHealthPath(home), 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch { return {}; }
}

export function isProviderCoolingDown(pair, { home = null, now = Date.now() } = {}) {
  const key = String(pair || '').trim();
  if (!key) return false;
  const health = readProviderHealth({ home });
  const keys = [key];
  const slashIdx = key.indexOf('/');
  if (slashIdx > 0) keys.push(key.slice(0, slashIdx));
  return keys.some((k) => {
    const rec = health[k];
    return Boolean(rec && typeof rec.cooldownUntil === 'number' && rec.cooldownUntil > now);
  });
}

import { withDirLock } from './hook-core.mjs';

export function markProviderUnhealthy(pair, { reason = 'provider_fault', cooldownMs = null, home = null, now = Date.now() } = {}) {
  if (!pair) return null;
  const file = providerHealthPath(home);
  const ms = typeof cooldownMs === 'number' && cooldownMs > 0 ? cooldownMs : (QUOTA_FAULT_RE.test(String(reason)) ? 30 * 60_000 : 5 * 60_000);
  return withDirLock(`${file}.lock`, () => {
    const current = readProviderHealth({ home });
    const entry = { cooldownUntil: Math.max(current[pair]?.cooldownUntil ?? 0, now + ms), reason: String(reason || 'provider_fault').slice(0, 180), updatedAt: now };
    current[pair] = entry;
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
  });
}

export function resolveHealthyProfileForRole(roleQuery, { configPath = null, home = null, now = Date.now(), excludePairs = [] } = {}) {
  const excluded = new Set(excludePairs || []);
  const chain = roleFallbackChain(roleQuery);
  const skipped = [];
  let primary = null;
  for (const candidateRole of chain) {
    let prof;
    if (candidateRole.includes('/')) {
      const [provider, ...rest] = candidateRole.split('/');
      const model = rest.join('/');
      if (!provider || !model) continue;
      const pair = `${provider}/${model}`;
      prof = loadProfiles({ configPath, home }).find((p) => profilePair(p) === pair)
        || { id: null, name: null, provider, model };
    } else {
      prof = resolveProfileForRole(candidateRole, { configPath, home });
    }
    if (!prof) continue;
    const pair = profilePair(prof);
    if (!primary) primary = { profile: prof, roleUsed: candidateRole, pair };
    if (pair && (excluded.has(pair) || isProviderCoolingDown(pair, { home, now }))) {
      skipped.push({ role: candidateRole, pair });
      continue;
    }
    return { profile: prof, roleUsed: candidateRole, pair, failedOver: candidateRole !== chain[0], skipped };
  }
  return primary ? { ...primary, failedOver: false, allCoolingDown: true, skipped } : { profile: null, roleUsed: chain[0] || null, pair: null, failedOver: false, skipped };
}

const REVIEW_COUNTS_RE = /\bP0\s*=\s*(\d+)\b[\s,;]+P1\s*=\s*(\d+)\b(?:[\s,;]+P2\s*=\s*(\d+)\b)?/i;

function stripFencedCodeBlocks(raw) {
  const out = [];
  let fenceChar = null;
  let fenceLen = 0;
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const close = fenceChar === '`' ? /^`+\s*$/ : /^~+\s*$/;
      if (close.test(trimmed) && trimmed.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join('\n');
}

export function parseReviewCounts(text) {
  const m = REVIEW_COUNTS_RE.exec(String(text || ''));
  if (!m) return null;
  return { p0: Number(m[1]), p1: Number(m[2]), p2: m[3] !== undefined ? Number(m[3]) : 0 };
}

function finalizeReviewVerdict(verdict, reason, counts) {
  return verdict === 'PASS' && counts && (counts.p0 > 0 || counts.p1 > 0)
    ? { verdict: 'BLOCKED', reason: reason || `escalated from PASS due to P0=${counts.p0} P1=${counts.p1}`, counts }
    : { verdict, reason, counts };
}

export function parseReviewVerdict(text) {
  const raw = String(text || '').trim();
  if (!raw) return { verdict: null, reason: 'empty reviewer output', counts: null };
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.verdict === 'string') {
      const v = j.verdict.trim().toUpperCase();
      if (v === 'PASS' || v === 'BLOCKED' || v === 'INCOMPLETE') {
        const c = j.counts && typeof j.counts === 'object'
          ? { p0: Number(j.counts.p0) || 0, p1: Number(j.counts.p1) || 0, p2: Number(j.counts.p2) || 0 }
          : null;
        return finalizeReviewVerdict(v, typeof j.reason === 'string' ? j.reason.trim() : '', c);
      }
    }
  } catch {}
  const stripped = stripFencedCodeBlocks(raw);
  const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { verdict: null, reason: raw.slice(0, 200), counts: null };
  const counts = parseReviewCounts(stripped);
  const first = /^[*#>`\s-]*(BLOCKED|INCOMPLETE|PASS)\b[*`]*[\s—:-]*(.*)$/.exec(lines[0]);
  if (first) return finalizeReviewVerdict(first[1], (first[2] || '').trim(), counts);
  const explicit = [];
  for (const line of lines) {
    const m = /^(?:[-*#>]+\s*)?\*{0,2}(?:VERDICT|RESULT|Decision)\s*:\s*\*{0,2}(BLOCKED|INCOMPLETE|PASS)\b\*{0,2}(?:\s*[-—:]\s*(.+))?$/i.exec(line);
    if (m) explicit.push({ verdict: m[1].toUpperCase(), reason: (m[2] || '').trim() });
  }
  if (explicit.length) {
    for (const v of ['BLOCKED', 'INCOMPLETE', 'PASS']) {
      const hit = explicit.find((e) => e.verdict === v);
      if (hit) return finalizeReviewVerdict(hit.verdict, hit.reason, counts);
    }
  }
  return { verdict: null, reason: lines.slice(-3).join(' ').slice(0, 200), counts };
}

export function parseAutoReviewOutput(rawText, defaultReviewer = 'anchasi-auto') {
  let reviewerId = defaultReviewer;
  const parsed = parseReviewVerdict(rawText);
  try {
    const j = JSON.parse(String(rawText || '').trim());
    if (j && j.reviewer) reviewerId = String(j.reviewer);
  } catch {}
  return { ...parsed, reviewerId };
}
