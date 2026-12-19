#!/usr/bin/env node
// Slim PreToolUse orchestrator (ADR-0008 / ADR-0011 / ADR-0012 / ADR-0013).
import fs from 'node:fs';
import path from 'node:path';
import {
  realOr, readStdinJson, readTranscriptTail, tierGateStateDir, inspectWorktreeAt,
  primaryRootFromGitDir, findPaseoAgentMeta, isSpawnedWorkerMeta, findActiveWorktreeAgents,
  readJsonObject, sessionStateFile,
  TASK_BRANCH_RE, REVIEW_TITLE_RE, READ_ONLY_AGENT_TITLE_RE, WRITE_AGENT_TITLE_RE,
} from '../lib/hook-core.mjs';
import {
  assessBashWriteEscape, assessBashFileRead, isBusyWaitPolling,
  primaryCheckoutWarning, shouldEmitCdPrimaryWarning,
} from '../lib/bash-guard.mjs';

const MAX_TAIL_BYTES = 64 * 1024;
const BRANCH_OFF_EXTRAS = ['branch', 'prNumber', 'forge'];
const PLACEHOLDER_SERVER_ID = /^srv[_-]?(?:invalid|unknown|placeholder|none|null|test|dummy|example|fake|todo|x+)?$/i;
const PLACEHOLDER_WORKSPACE_ID = /^(?:|default|local|current|self|this|none|null|x+)$/i;
const STRICT_READ_ONLY_MODES = new Set(['plan', 'read-only']);
const WRITE_MODES = new Set(['auto', 'accept-edits', 'acceptedits', 'bypasspermissions', 'full-access']);
const SETTINGS = ['modeId', 'thinkingOptionId', 'features'];
const TITLE_MAX = 60;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const clip = (text) => Array.from(text).slice(0, TITLE_MAX).join('').slice(0, TITLE_MAX);
const canonical = (val) => JSON.stringify(val, (_, v) => (isPlainObject(v)
  ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const sameValue = (a, b) => canonical(a) === canonical(b);
const isUnset = (field, v) => v === undefined || v === null || (field === 'features' && isPlainObject(v) && Object.keys(v).length === 0);
const profileFeaturesOf = (p) => (!isUnset('features', p?.featureValues) ? p.featureValues : (!isUnset('features', p?.features) ? p.features : undefined));
const profileFieldValue = (p, f) => (f === 'features' ? profileFeaturesOf(p) : p?.[f]);
const hasChangeLabel = (input) => typeof input?.labels?.['pipeline.change'] === 'string' && Boolean(input.labels['pipeline.change'].trim());
const asksForReview = (title) => (REVIEW_TITLE_RE.test(title) || READ_ONLY_AGENT_TITLE_RE.test(title)) && !WRITE_AGENT_TITLE_RE.test(title);
const isPlaceholderServerId = (v) => typeof v === 'string' && (v.trim() === '' || !/^srv_[A-Za-z0-9]+$/.test(v.trim()) || PLACEHOLDER_SERVER_ID.test(v.trim()));
const localServerId = (paseoHome) => { try { return fs.readFileSync(path.join(paseoHome(), 'server-id'), 'utf8').trim(); } catch { return ''; } };

function isTypoOfLocal(value, local) {
  if (typeof value !== 'string' || !local) return false;
  const a = value.trim();
  if (!a || a === local || Math.abs(a.length - local.length) > 2) return false;
  let prev = Array.from({ length: local.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= local.length; j += 1) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === local[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[local.length] <= 2;
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenMatchesText = (text, tok) => Boolean(text && tok) && (/^[a-z0-9-]+$/i.test(tok)
  ? new RegExp(`(?<![A-Za-z0-9_])${escapeRe(tok)}(?![A-Za-z0-9_])`, 'i').test(text)
  : text.toLowerCase().includes(tok.toLowerCase()));

function selectProfileByText(candidates, input, profileMatchTokens) {
  if (!candidates.length) return null;
  const matchText = (t) => candidates.filter((p) => profileMatchTokens(p, { strict: true }).some((tok) => tokenMatchesText(t, tok)));
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (title) {
    const hits = matchText(title);
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null;
  }
  const intro = (typeof input?.initialPrompt === 'string' ? input.initialPrompt : '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join('\n');
  const hits = intro ? matchText(intro) : [];
  return hits.length === 1 ? hits[0] : null;
}

function foldSettings(input, nested, stripTop = true) {
  const nextSettings = nested ? { ...nested } : {};
  const next = { ...input };
  if (!nested) for (const f of SETTINGS) if (f in input) { nextSettings[f] = input[f]; if (stripTop) delete next[f]; }
  return { next, nextSettings };
}
const finalizeSettings = (next, ns) => { if (Object.keys(ns).length) next.settings = ns; else delete next.settings; return next; };

function resolvedRoleProvider(input, profiles, { profileIdOf, profilePair, profileMatchTokens }) {
  const raw = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!raw || raw.includes('/')) return null;
  const key = raw.toLowerCase();
  const mappedId = profileIdOf(key).toLowerCase();
  const hits = profiles.filter((p) => {
    if (!profilePair(p)) return false;
    const pid = String(p.id || '').trim().toLowerCase();
    const pname = String(p.name || '').trim().toLowerCase();
    const lead = pname ? pname.split(/[\s（(]/)[0].trim() : '';
    return (pid && (pid === key || pid === mappedId)) || (pname && (pname === key || lead === key))
      || profileMatchTokens(p, { strict: true }).some((tok) => tok.toLowerCase() === key);
  });
  if (hits.length !== 1) return null;
  const hit = hits[0];
  const { next, nextSettings } = foldSettings(input, isPlainObject(input.settings) ? input.settings : null);
  next.provider = profilePair(hit);
  delete next.model;
  delete nextSettings.model;
  if (typeof hit.modeId === 'string' && hit.modeId && isUnset('modeId', nextSettings.modeId)) nextSettings.modeId = hit.modeId;
  if (typeof hit.thinkingOptionId === 'string' && hit.thinkingOptionId && nextSettings.thinkingOptionId === undefined) nextSettings.thinkingOptionId = hit.thinkingOptionId;
  const hf = profileFeaturesOf(hit);
  if (hf && nextSettings.features === undefined) nextSettings.features = hf;
  return { updated: finalizeSettings(next, nextSettings), matchedProfile: hit };
}

function resolvedBareProvider(input, profiles, { profilePair, profileMatchTokens }) {
  const provider = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!provider || provider.includes('/')) return null;
  const nested = isPlainObject(input.settings) ? input.settings : null;
  const [topM, nestedM] = [typeof input.model === 'string' ? input.model.trim() : '', typeof nested?.model === 'string' ? nested.model.trim() : ''];
  if (topM && nestedM && topM.toLowerCase() !== nestedM.toLowerCase()) return null;
  const explicitModel = topM || nestedM;
  if (explicitModel) {
    const targetPair = `${provider}/${explicitModel}`;
    const matched = profiles.find((p) => profilePair(p)?.toLowerCase() === targetPair.toLowerCase());
    if (profiles.length > 0 && !matched) return null;
    const next = { ...input, provider: matched ? profilePair(matched) : targetPair };
    delete next.model;
    if (nested && 'model' in nested) { const ns = { ...nested }; delete ns.model; finalizeSettings(next, ns); }
    return next;
  }
  const candidates = profiles.filter((p) => typeof p?.provider === 'string' && p.provider.trim().toLowerCase() === provider.toLowerCase() && profilePair(p));
  const hit = selectProfileByText(candidates, input, profileMatchTokens);
  return hit ? { ...input, provider: profilePair(hit) } : null;
}

function describeBareProvider(input, profiles, { profileMatchTokens, profilePair, roleOf, defaultRole }) {
  const provider = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!provider || provider.includes('/')) return null;
  const key = provider.toLowerCase();
  const withPair = profiles.filter((p) => profilePair(p));
  const isUnder = (p) => p.provider.trim().toLowerCase() === key;
  const same = withPair.filter(isUnder);
  const nested = isPlainObject(input.settings) ? input.settings : null;
  const [topM, nestedM] = [typeof input.model === 'string' ? input.model.trim() : '', typeof nested?.model === 'string' ? nested.model.trim() : ''];
  const named = selectProfileByText(withPair, input, profileMatchTokens);
  const title = typeof input.title === 'string' ? input.title : '';
  const implementer = same.find((p) => roleOf(p) === defaultRole);
  const stated = nested ?? input;
  return {
    provider, same,
    model: topM && nestedM && topM.toLowerCase() !== nestedM.toLowerCase() ? '' : (topM || nestedM),
    named, other: named && !isUnder(named) ? named : null, implementer,
    off: Boolean(implementer) && SETTINGS.some((f) => !isUnset(f, stated[f]) && !isUnset(f, profileFieldValue(implementer, f)) && !sameValue(profileFieldValue(implementer, f), stated[f])),
    review: asksForReview(title),
    pipeline: /^\[Pipeline\]/i.test(title) || hasChangeLabel(input),
  };
}

const standsForImplementer = (bare) => Boolean(bare?.implementer) && !bare.model && !bare.named && !bare.review && !bare.pipeline && !bare.off;

function bareProviderReason(bare, profiles, { roleOf, defaultRole, profilePair }) {
  if (!bare) return null;
  const { provider, same, model, other, review } = bare;
  const label = (p) => `${roleOf(p) ? `${roleOf(p)} ` : ''}${String(p.name ?? p.id).trim()}=${profilePair(p)}`;
  const listed = profiles.filter((p) => profilePair(p));
  if (!same.length) {
    return `create_agent provider must be a role name or "<profile.provider>/<profile.model>", not "${provider}".${listed.length ? ` Current profiles: ${listed.map(label).join(', ')}.` : ''}`;
  }
  const byRole = (role) => listed.find((p) => roleOf(p) === role);
  const cause = other
    ? ` and its title/prompt names ${label(other)}, which is not a ${provider} profile`
    : `: ${model ? `"${provider}/${model}" matches no profile` : `matches ${same.length} profile${same.length === 1 ? '' : 's'}${review ? ' and the title reads as a review' : ''}`}`;
  const offers = [[defaultRole, 'implementation'], ['anchasi', 'an independent review']];
  if (review) offers.reverse();
  const namedRole = other && roleOf(other);
  const retries = namedRole
    ? [`provider: "${namedRole}" for that role`]
    : offers.map(([r, what]) => (byRole(r) ? `provider: "${r}" for ${what} (${profilePair(byRole(r))})` : ''));
  const rest = same.filter((p) => p !== other && p !== byRole(defaultRole) && p !== byRole('anchasi'));
  return `create_agent provider "${provider}" names no role${cause}. Retry with ${retries.filter(Boolean).join(', ')}, or an exact "<provider>/<model>" pair.${rest.length ? ` Other ${provider} profiles: ${rest.map(label).join(', ')}.` : ''}`;
}

function reconciledAgentSettings(input, profiles, pinnedProfile, { profilePair, profileMatchTokens }) {
  const provider = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  const slash = provider.indexOf('/');
  if (slash <= 0) return { updated: null, denyReason: null };
  const matches = profiles.filter((p) => profilePair(p) === provider);
  const nested = isPlainObject(input.settings) ? input.settings : null;
  if (!matches.length) {
    const rawMode = nested ? nested.modeId : input.modeId;
    if (!(isUnset('modeId', rawMode) || (typeof rawMode === 'string' && rawMode.trim() === ''))) return { updated: null, denyReason: null };
    const providerKey = provider.slice(0, slash).trim().toLowerCase();
    const sameProv = profiles.filter((p) => typeof p?.provider === 'string' && p.provider.trim().toLowerCase() === providerKey);
    if (!sameProv.length) return { updated: null, denyReason: null };
    const textHit = sameProv.length > 1 ? selectProfileByText(sameProv, input, profileMatchTokens) : null;
    const modes = [...new Set((textHit ? [textHit] : sameProv).map((p) => profileFieldValue(p, 'modeId')).filter((v) => typeof v === 'string' && v.trim() !== ''))];
    if (modes.length !== 1) return { updated: null, denyReason: null };
    const { next, nextSettings } = foldSettings(input, nested);
    nextSettings.modeId = modes[0];
    return { updated: finalizeSettings(next, nextSettings), denyReason: null };
  }

  const targets = pinnedProfile ? [pinnedProfile] : (matches.length > 1 ? (selectProfileByText(matches, input, profileMatchTokens) ? [selectProfileByText(matches, input, profileMatchTokens)] : matches) : matches);
  const valueOf = (f) => (nested ? nested[f] : input[f]);
  const agreesValue = (p, f, val) => { const pv = profileFieldValue(p, f); return isUnset(f, pv) ? isUnset(f, val) : sameValue(pv, val); };
  const distinctDefs = (f) => [...new Map(targets.map((p) => {
    const pv = profileFieldValue(p, f);
    return isUnset(f, pv) ? ['__unset__', { set: false, value: undefined }] : [canonical(pv), { set: true, value: pv }];
  })).values()];
  const definedModes = distinctDefs('modeId').filter((d) => d.set);
  const needsModeFill = isUnset('modeId', valueOf('modeId')) && definedModes.length === 1;
  const stated = SETTINGS.filter((f) => valueOf(f) !== undefined);
  if (!needsModeFill && (!stated.length || targets.some((p) => stated.every((f) => agreesValue(p, f, valueOf(f)))))) return { updated: null, denyReason: null };

  const { next, nextSettings } = foldSettings(input, nested, false);
  let changed = false;
  const role = (p) => String(p.name ?? p.id ?? provider).split(/\s/)[0];
  const fmt = (v) => (v === undefined ? 'none' : JSON.stringify(v));
  const setField = (f, hasVal, val) => { if (hasVal) nextSettings[f] = val; else delete nextSettings[f]; if (!nested) delete next[f]; changed = true; };

  for (const f of SETTINGS) {
    const defs = distinctDefs(f);
    const val = valueOf(f);
    if (f === 'modeId' && definedModes.length === 1 && (isUnset(f, val) || !sameValue(val, definedModes[0].value))) { setField(f, true, definedModes[0].value); continue; }
    if (defs.length === 1) {
      if (!defs[0].set && (nested ? f in nested : f in input) && !isUnset(f, val)) setField(f, false);
      else if (defs[0].set && val !== undefined && !sameValue(val, defs[0].value)) setField(f, true, defs[0].value);
      continue;
    }
    if (val === undefined || targets.some((p) => agreesValue(p, f, val))) continue;
    return { updated: null, denyReason: `create_agent ${f} ${JSON.stringify(val)} matches no profile for ${provider}. Candidates: ${targets.map((p) => `${role(p)} (${provider}) sets ${f} ${fmt(profileFieldValue(p, f))}`).join('; ')}.` };
  }
  if (targets.length > 1 && stated.length > 1 && !targets.some((p) => stated.every((f) => agreesValue(p, f, nextSettings[f])))) {
    return { updated: null, denyReason: `create_agent settings combine values from incompatible profiles for ${provider}. Candidates: ${targets.map((p) => `${role(p)} (${provider}): ${SETTINGS.map((f) => `${f}=${fmt(profileFieldValue(p, f))}`).join(', ')}`).join('; ')}.` };
  }
  return changed ? { updated: finalizeSettings(next, nextSettings), denyReason: null } : { updated: null, denyReason: null };
}

function sanitizedCreateAgent(input) {
  const next = { ...input };
  let changed = false;
  if ('run_in_background' in next && next.run_in_background !== false) { delete next.run_in_background; changed = true; }
  if (typeof next.workspaceId === 'string' && PLACEHOLDER_WORKSPACE_ID.test(next.workspaceId.trim())) { delete next.workspaceId; changed = true; }
  const title = typeof next.title === 'string' ? next.title.trim() : '';
  if (!title && typeof next.initialPrompt === 'string') {
    const line = next.initialPrompt.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/\s+/g, ' ').trim()).find(Boolean);
    if (line) { next.title = clip(line); changed = true; }
  } else if (title && (title.length > TITLE_MAX || title !== next.title)) { next.title = clip(title); changed = true; }
  return changed ? next : null;
}

function agentOnlyCreateParamReason(input) {
  if (!isPlainObject(input)) return null;
  if (input.run_in_background === false) return 'mcp__paseo__create_agent has no synchronous mode (`run_in_background: false` is an Agent-tool parameter). Omit `run_in_background` — Paseo agents always run asynchronously; end your turn to receive completion callbacks.';
  const bad = ['subagent_type', 'isolation'].filter((k) => k in input);
  return bad.length ? `mcp__paseo__create_agent does not accept Agent-tool parameter(s): ${bad.join(', ')}. Use \`provider\` (role name or \`<provider>/<model>\`) and \`workspaceId\` instead.` : null;
}

function withPipelineLabel(input, cwdCtx) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (!title.startsWith('[Pipeline]') || hasChangeLabel(input) || !cwdCtx) return null;
  let live = [];
  try { live = fs.readdirSync(path.join(cwdCtx.root, 'openspec', 'changes'), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'archive').map((e) => e.name); } catch { return null; }
  if (!live.length) return null;
  const tokens = new Set(title.split(/\s+/));
  let hits = live.filter((n) => tokens.has(n));
  if (!hits.length && typeof input.initialPrompt === 'string') hits = live.filter((n) => input.initialPrompt.includes(`openspec/changes/${n}/`) || input.initialPrompt.includes(`pipeline.change=${n}`));
  if (hits.length !== 1) return null;
  return { ...input, labels: { ...(isPlainObject(input.labels) ? input.labels : {}), 'pipeline.change': hits[0] } };
}

function loadWorkspaces(paseoHomeFn) {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(paseoHomeFn(), 'projects', 'workspaces.json'), 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch { return []; }
}

function resolveTargetProfile(input, pinnedProfile, profiles, { profilePair, profileMatchTokens }) {
  if (pinnedProfile) return pinnedProfile;
  if (typeof input?.provider !== 'string' || !Array.isArray(profiles)) return null;
  const matches = profiles.filter((p) => profilePair(p) === input.provider);
  return matches.length === 1 ? matches[0] : (matches.length > 1 ? selectProfileByText(matches, input, profileMatchTokens) : null);
}

function isReadOnlyAgentCall(input, prof, { ROLES, profileIdOf }) {
  if (prof) {
    const pid = String(prof.id || '').trim().toLowerCase();
    if (pid) {
      const wrIds = new Set(Object.entries(ROLES).filter(([, m]) => m.isWriter).map(([k]) => profileIdOf(k).toLowerCase()));
      const roIds = new Set(Object.entries(ROLES).filter(([, m]) => !m.isWriter).map(([k]) => profileIdOf(k).toLowerCase()));
      if (wrIds.has(pid)) return false;
      if (roIds.has(pid)) return true;
    }
  }
  const modeId = String(input?.settings?.modeId ?? input?.modeId ?? prof?.modeId ?? '').trim().toLowerCase();
  if (STRICT_READ_ONLY_MODES.has(modeId)) return true;
  if (WRITE_MODES.has(modeId)) return false;
  const title = typeof input?.title === 'string' ? input.title : '';
  return READ_ONLY_AGENT_TITLE_RE.test(title) && !WRITE_AGENT_TITLE_RE.test(title);
}

function isReviewerDispatch(input, rawProvider, prof) {
  const rawKey = typeof rawProvider === 'string' ? rawProvider.trim() : '';
  if (prof?.id === 'agent_profile_anchasi' || /^(?:anchasi|agent_profile_anchasi|按察司|审查)$/i.test(rawKey)) return true;
  return String(input?.provider || '').trim().toLowerCase() === 'codex/gpt' && REVIEW_TITLE_RE.test(String(input?.title || ''));
}

function tier3PerTaskReviewReason(input, rawProvider, prof) {
  const title = typeof input?.title === 'string' ? input.title : '';
  if (!isPlainObject(input) || /\b(?:R0|FINAL|tier2)\b/i.test(title) || (!hasChangeLabel(input) && !/^\[Pipeline\]/i.test(title))) return null;
  const rawKey = typeof rawProvider === 'string' ? rawProvider.trim() : '';
  const isRev = prof?.id === 'agent_profile_anchasi' || /^(?:anchasi|agent_profile_anchasi|按察司|审查)$/i.test(rawKey) || /\banchasi\b|按察司/i.test(title);
  if (!isRev || !/\b[A-Z][A-Z0-9]*-\d+\b/.test(title)) return null;
  const prompt = typeof input.initialPrompt === 'string' ? input.initialPrompt : '';
  if (!/\b(?:review|audit)\b|审查|复核/i.test(title) && !(/\btask\/[^/\s]+\/[A-Za-z][A-Za-z0-9]*-\d+\b/.test(prompt) && !/\b(?:R0|FINAL)\b/.test(prompt))) return null;
  return 'Tier 3 pipeline does not run per-task anchasi reviews: middle gates are mechanical (`worker-check` + `merge-task`) and `anchasi FINAL` owns integrated independent review.';
}

function assessWorktreeConcurrency(targetDir, { isWriter, isReviewer, paseoHomeFn }) {
  if (['off', '0', 'false'].includes(String(process.env.PIPELINE_WORKTREE_LOCK ?? '').trim().toLowerCase()) || !targetDir) return null;
  const wtInfo = inspectWorktreeAt(targetDir);
  if (!wtInfo) return null;
  const active = findActiveWorktreeAgents(wtInfo.wtRoot, { paseoHome: paseoHomeFn() })
    .filter((a) => !a.isOrchestrator && (wtInfo.isLinked || Boolean(a.labels?.['paseo.parent-agent-id']) || a.access === 'reviewer'));
  if (!active.length) return null;
  const runningReviewer = active.find((a) => a.access === 'reviewer');
  const runningWriter = active.find((a) => a.access === 'writer');
  const desc = (a) => `${a.id.slice(0, 8)}${a.title ? ` "${a.title.slice(0, 48)}"` : ''}`;
  if (isWriter && runningReviewer) return { reasonCode: 'worktree_review_active', reason: `[tool-guard] Review agent ${desc(runningReviewer)} is currently running in ${wtInfo.wtRoot}. Do not dispatch a writer into a worktree under active review; wait for the review to complete.` };
  if (isWriter && runningWriter) return { reasonCode: 'worktree_writer_conflict', reason: `[tool-guard] Writer agent ${desc(runningWriter)} is already running in ${wtInfo.wtRoot}. Single-writer invariant: wait for it to finish and commit, or isolate parallel slices in separate worktrees via \`pipeline-run.mjs dispatch-slice\`.` };
  if (isReviewer && runningWriter) return { reasonCode: 'worktree_writer_conflict', reason: `[tool-guard] Writer agent ${desc(runningWriter)} is still running in ${wtInfo.wtRoot}. Wait for it to finish and commit a clean checkpoint before dispatching an independent reviewer.` };
  return null;
}

function loadTranscriptCalls(file, targetToolName) {
  const text = readTranscriptTail(file, MAX_TAIL_BYTES);
  if (!text) return [];
  const calls = [];
  const byId = new Map();
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const entryTs = Date.parse(entry?.timestamp || 0) || null;
    const content = entry?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const item of content) {
      if (item.type === 'tool_use') {
        const rec = {
          id: item.id || null, name: item.name,
          input: item.name === targetToolName ? canonical(item.input) : '',
          rawTitle: item.name === 'mcp__paseo__create_agent' && typeof item.input?.title === 'string' ? item.input.title.trim() : '',
          rawProvider: item.name === 'mcp__paseo__create_agent' && typeof item.input?.provider === 'string' ? item.input.provider.trim() : '',
          ts: entryTs, result: undefined, resultText: '',
        };
        calls.push(rec);
        if (rec.id) byId.set(rec.id, rec);
      } else if (item.type === 'tool_result' && item.tool_use_id) {
        const hit = byId.get(item.tool_use_id);
        if (hit) {
          hit.result = item.is_error === true;
          if (entryTs) hit.resultTs = entryTs;
          if (hit.name === 'mcp__paseo__create_agent') {
            hit.resultText = typeof item.content === 'string'
              ? item.content.slice(0, 1024)
              : (Array.isArray(item.content) ? item.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').slice(0, 1024) : '');
          }
        }
      }
    }
  }
  return calls.slice(-32);
}

function applyProviderCircuitBreaker(updated, targetProf, {
  roleOf, paseoHomeFn, isProviderCoolingDown, resolveHealthyProfileForRole,
  resolveProfileForRole, readProviderHealth, markProviderUnhealthy, isProviderFaultText, profilePair, transcriptCalls,
}) {
  const home = paseoHomeFn();
  const now = Date.now();
  const currentHealth = readProviderHealth({ home });
  for (const c of transcriptCalls || []) {
    if (c.name !== 'mcp__paseo__create_agent' || c.result !== true || !c.rawProvider || !isProviderFaultText(c.resultText)) continue;
    const faultTs = c.resultTs || c.ts;
    if (!faultTs || !Number.isFinite(faultTs)) continue;
    const faultCooldownMs = /(?:Individual\s+quota\s+reached|quota\s+(?:reached|exceeded))/i.test(c.resultText) ? 30 * 60_000 : 5 * 60_000;
    const targetUntil = faultTs + faultCooldownMs;
    if (targetUntil <= now) continue;
    const failedPair = c.rawProvider.includes('/') ? c.rawProvider : profilePair(resolveProfileForRole(c.rawProvider, { home }));
    if (!failedPair || (currentHealth[failedPair]?.cooldownUntil || 0) >= targetUntil) continue;
    const entry = markProviderUnhealthy(failedPair, { reason: c.resultText.slice(0, 140), cooldownMs: targetUntil - now, home, now });
    if (entry) currentHealth[failedPair] = entry;
  }
  const currentPair = typeof updated?.provider === 'string' && updated.provider.includes('/') ? updated.provider.trim() : '';
  if (!currentPair || !isProviderCoolingDown(currentPair, { home })) return null;
  const labelRole = typeof updated?.labels?.['pipeline.role'] === 'string' ? updated.labels['pipeline.role'].trim().toLowerCase() : '';
  const roleName = (targetProf ? roleOf(targetProf) : null) || labelRole;
  if (!roleName) return null;
  const healthy = resolveHealthyProfileForRole(roleName, { home, excludePairs: [currentPair] });
  if (!healthy?.profile || !healthy.failedOver || healthy.allCoolingDown || !healthy.pair) return null;
  const { next, nextSettings } = foldSettings(updated, isPlainObject(updated.settings) ? updated.settings : null);
  next.provider = healthy.pair;
  if (typeof healthy.profile.modeId === 'string' && healthy.profile.modeId) nextSettings.modeId = healthy.profile.modeId;
  if (typeof healthy.profile.thinkingOptionId === 'string' && healthy.profile.thinkingOptionId) nextSettings.thinkingOptionId = healthy.profile.thinkingOptionId;
  else delete nextSettings.thinkingOptionId;
  const hf = profileFeaturesOf(healthy.profile);
  if (hf) nextSettings.features = hf;
  else delete nextSettings.features;
  return {
    updated: finalizeSettings(next, nextSettings),
    fromRole: roleName,
    toRole: healthy.roleUsed,
    fromPair: currentPair,
    toPair: healthy.pair,
  };
}

function primaryCompactHeavyReason(payload, updated, { cwdCtx, spawnedWorker, callIsReviewer }) {
  if (!cwdCtx?.isPrimary || spawnedWorker || callIsReviewer || !payload?.session_id) return null;
  const title = typeof updated?.title === 'string' ? updated.title.trim() : '';
  const isOrchestratedDispatch = /^\[(?:Pipeline|Slice)\]/i.test(title) || hasChangeLabel(updated) || Boolean(updated?.labels?.['pipeline.slice']);
  if (!isOrchestratedDispatch) return null;
  const state = readJsonObject(sessionStateFile(payload.session_id));
  const count = Number.isInteger(state?.__meta?.compactCount) ? state.__meta.compactCount : 0;
  if (count < 3) return null;
  return {
    count,
    reason: `[tool-guard] 当前主会话已累计压缩 ${count} 次（≥3 次强新鲜度红线），仍在派发新的编排任务 "${title || 'agent'}"。建议先将状态写入 \`handoff-progress.md\` 并新开干净主会话接力（避免长会话退化与多波人肉轮询），或明确批准本次继续派发。`,
  };
}

const output = (fields) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } }));
const deny = (reason, reasonCode = 'denied', logEvent = () => {}) => {
  logEvent('tool_guard', { action: 'deny', reasonCode });
  output({ permissionDecision: 'deny', permissionDecisionReason: reason });
};

function builtinAgentReviewReason(input) {
  if (!isPlainObject(input)) return null;
  const subHit = /^(?:code-review(?:er)?|contract-review(?:er)?|reviewer|review)$/i.test(String(input.subagent_type || '').trim());
  const descHit = /(?:independent\s+(?:tier\s*2\s*|code\s+|contract\s+)?review(?:er)?|tier\s*2\s*(?:independent\s*)?review|code\s+review(?:er)?|contract\s+review(?:er)?|独立评审|独立审查|异构审查|契约审查|代码审查)/i.test(String(input.description || ''));
  const prompt = String(input.prompt || '');
  const promptHit = /(?:independent\s+(?:tier\s*2\s*|code\s+|contract\s+)?review(?:er)?|独立评审|独立审查|异构审查|tier\s*2\s*reviewer\s*brief)/i.test(prompt)
    && /(?:\bPASS\b|\bBLOCKED\b|\bverdict\b|只评审|不改代码|read-only)/i.test(prompt);
  if (!subHit && !descHit && !promptHit) return null;
  return 'Do NOT use the built-in Agent tool for independent code/contract review: it inherits the calling model family and blocks the main context. Dispatch an external heterogeneous reviewer via mcp__paseo__create_agent (call list_profiles to pick anchasi / 审查（按察司）, assemble brief via `pipeline-run.mjs brief tier2-review`), OR return the `tier2-verify` / `risk-scan` evidence directly to the user for human decision.';
}

async function main() {
  const payload = await readStdinJson();
  if (!payload) return;
  const name = payload.tool_name;
  const input = payload.tool_input;
  const hookCwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : null;

  if (name === 'Agent') {
    const reviewReason = builtinAgentReviewReason(input);
    if (reviewReason) {
      const { recordEvent } = await import('../lib/telemetry.mjs');
      deny(reviewReason, 'builtin_agent_review', (ev, f) => recordEvent(ev, f, { cwd: hookCwd }));
    }
    return;
  }

  if (name === 'Bash' && typeof input?.command === 'string') {
    const command = input.command;
    const denyBash = async (reason, code) => {
      const { recordEvent } = await import('../lib/telemetry.mjs');
      deny(reason, code, (ev, f) => recordEvent(ev, f, { cwd: hookCwd }));
    };
    if (isBusyWaitPolling(command)) {
      return denyBash('Do not busy-wait with shell sleep/pgrep loops: Paseo delivers child completion callbacks automatically when you end your turn. Ensure at most one */15 create_heartbeat backstop is active, then end your turn.', 'busy_wait_polling');
    }
    const bashEscape = assessBashWriteEscape(command, hookCwd);
    if (bashEscape) return denyBash(bashEscape.reason, bashEscape.reasonCode);
    const bashRead = assessBashFileRead(command, hookCwd);
    if (bashRead) return denyBash(bashRead.reason, bashRead.reasonCode);

    const needsPaseoWait = (
      /\bpaseo\s+(?:run|send)\b/.test(command) && !/(?:^|\s)--wait(?:\s|=|$)/.test(command)
      || (/\bpipeline-run\.mjs\s+dispatch-slice\b/.test(command) && /(?:^|\s)--cli(?:\s|=|$)/.test(command))
    ) && !/\bpaseo\s+wait\b/.test(command);
    const cdWarn = primaryCheckoutWarning(payload.cwd, command);
    const emitCd = Boolean(cdWarn && shouldEmitCdPrimaryWarning(payload.session_id, cdWarn.wtRoot, cdWarn.isMutating, tierGateStateDir()));
    if (!needsPaseoWait && !emitCd) return;

    const { recordEvent } = await import('../lib/telemetry.mjs');
    const contexts = [];
    if (needsPaseoWait) {
      recordEvent('tool_guard', { action: 'advise', reasonCode: 'paseo_cli_wait' }, { cwd: hookCwd });
      contexts.push('CLI dispatch registers no completion callback; ending this turn will not wake the parent. Use MCP create_agent (or dispatch-slice without --cli), or immediately start paseo wait <id> --timeout 540 in the background.');
    }
    if (emitCd) {
      recordEvent('tool_guard', { action: 'advise', reasonCode: 'worktree_cd_primary' }, { cwd: hookCwd });
      contexts.push(cdWarn.text);
    }
    output({ additionalContext: contexts.join('\n') });
    return;
  }

  if (typeof name !== 'string' || !name.startsWith('mcp__')) return;
  const { recordEvent } = await import('../lib/telemetry.mjs');
  const logEvent = (ev, f) => recordEvent(ev, f, { cwd: hookCwd });
  let updated = input;
  let changed = false;
  let roleLateBound = false;
  let assumedRole = false;
  let sanitizedError = false;
  let extraContext = null;
  let pendingReviewCheck = null;
  let pendingHeavyPrimary = null;
  let transcriptCalls = null;
  const getTranscriptCalls = () => (transcriptCalls ??= loadTranscriptCalls(payload.transcript_path, name));
  const sanitizeSubCodes = [];
  const applySanitize = (next, subCode) => {
    if (!next) return;
    updated = next; changed = true; sanitizedError = true;
    if (subCode) sanitizeSubCodes.push(subCode);
  };

  if (name.startsWith('mcp__paseo__')) {
    const [
      { paseoHome, loadProfiles, profilePair, profileMatchTokens, isProviderCoolingDown, resolveHealthyProfileForRole, resolveProfileForRole, readProviderHealth, markProviderUnhealthy, isProviderFaultText },
      { ROLES, ROLE_NAMES, profileIdOf, recommendedWorkerRole },
      { repoContext },
    ] = await Promise.all([
      import('../lib/paseo.mjs'), import('../lib/roles.mjs'), import('../lib/tier-gate.mjs'),
    ]);
    if (isPlainObject(updated)) {
      const placeholder = isPlaceholderServerId(updated.serverId);
      if (placeholder || isTypoOfLocal(updated.serverId, localServerId(paseoHome))) {
        const next = { ...updated };
        delete next.serverId;
        applySanitize(next, placeholder ? 'placeholder_server_id' : 'typo_server_id');
      }
      if (name === 'mcp__paseo__create_workspace') {
        const mode = typeof updated.mode === 'string' ? updated.mode.trim().toLowerCase() : 'branch-off';
        if (mode === 'branch-off' && BRANCH_OFF_EXTRAS.some((f) => f in updated)) {
          const next = { ...updated };
          for (const f of BRANCH_OFF_EXTRAS) delete next[f];
          applySanitize(next, 'branch_off_extras');
        }
      }
    }
    if (isPlainObject(updated) && name === 'mcp__paseo__create_agent') {
      const profiles = loadProfiles();
      const roleOf = (p) => ROLE_NAMES.find((r) => profileIdOf(r).toLowerCase() === String(p?.id ?? '').trim().toLowerCase());
      const defaultRole = recommendedWorkerRole({});
      const profileDeps = { profilePair, profileMatchTokens, roleOf, defaultRole };
      let pinnedProfile = null;
      const bare = describeBareProvider(updated, profiles, profileDeps);
      let roleMatch = resolvedRoleProvider(updated, profiles, { profileIdOf, ...profileDeps });
      if (!roleMatch && standsForImplementer(bare)) {
        roleMatch = resolvedRoleProvider({ ...updated, provider: defaultRole }, profiles, { profileIdOf, ...profileDeps });
        assumedRole = true;
      }
      if (roleMatch) { updated = roleMatch.updated; pinnedProfile = roleMatch.matchedProfile; changed = roleLateBound = true; }
      applySanitize(resolvedBareProvider(updated, profiles, profileDeps), 'bare_provider_resolved');
      const bareReason = bareProviderReason(describeBareProvider(updated, profiles, profileDeps), profiles, profileDeps);
      if (bareReason) return deny(bareReason, 'bare_provider', logEvent);
      const { updated: reconciled, denyReason } = reconciledAgentSettings(updated, profiles, pinnedProfile, profileDeps);
      if (denyReason) return deny(denyReason, 'settings_mismatch', logEvent);
      applySanitize(reconciled, 'settings_reconciled');
      const cwdCtx = hookCwd ? repoContext(hookCwd) : null;
      applySanitize(withPipelineLabel(updated, cwdCtx), 'pipeline_label_added');
      if (typeof updated.title === 'string' && updated.title.trim().startsWith('[Pipeline]') && !hasChangeLabel(updated)) {
        return deny('A "[Pipeline]" agent needs labels: { "pipeline.change": "<change>" } (the openspec change name); without it `pipeline-run.mjs plan` cannot see the agent and dispatches the task again. The hook could not infer one unambiguously. Copy title and labels from the plan\'s DISPATCH line.', 'missing_pipeline_label', logEvent);
      }
      const agentOnly = agentOnlyCreateParamReason(updated);
      if (agentOnly) return deny(agentOnly, 'agent_only_create_param', logEvent);
      const beforeWs = 'workspaceId' in updated;
      const hadRunInBg = 'run_in_background' in updated;
      const agent = sanitizedCreateAgent(updated);
      if (agent) applySanitize(agent, beforeWs && !('workspaceId' in agent) ? 'placeholder_workspace_id' : (hadRunInBg && !('run_in_background' in agent) ? 'strip_run_in_background' : 'agent_title'));

      const cwdWtInfo = hookCwd ? inspectWorktreeAt(hookCwd) : null;
      const spawnedWorker = Boolean(cwdWtInfo && isSpawnedWorkerMeta(findPaseoAgentMeta([hookCwd, cwdWtInfo.wtRoot, cwdWtInfo.isLinked ? primaryRootFromGitDir(cwdWtInfo.gitDir) : null], { paseoHome: paseoHome() })))
        || Boolean(hookCwd && !cwdWtInfo && isSpawnedWorkerMeta(findPaseoAgentMeta([hookCwd], { paseoHome: paseoHome() })));
      if ((cwdCtx && !cwdCtx.isPrimary && TASK_BRANCH_RE.test(cwdCtx.branch || '')) || spawnedWorker) {
        return deny('Task workers must never call create_agent or spawn nested subagents/clean-slices. Commit your verified increment (or write handoff-progress.md with PARTIAL/BLOCKED) and end your turn to return control to your parent orchestrator.', 'worker_nested_dispatch', logEvent);
      }

      const targetProf = resolveTargetProfile(updated, pinnedProfile, profiles, profileDeps);
      const perTaskReview = tier3PerTaskReviewReason(updated, input?.provider, targetProf);
      if (perTaskReview) return deny(perTaskReview, 'tier3_per_task_review', logEvent);

      const cb = applyProviderCircuitBreaker(updated, targetProf, {
        roleOf, paseoHomeFn: paseoHome, isProviderCoolingDown, resolveHealthyProfileForRole,
        resolveProfileForRole, readProviderHealth, markProviderUnhealthy, isProviderFaultText, profilePair, transcriptCalls: getTranscriptCalls(),
      });
      if (cb) {
        applySanitize(cb.updated, 'provider_failover');
        extraContext = [extraContext, `[tool-guard] Provider ${cb.fromPair} is in cooldown; failed over ${cb.fromRole} -> ${cb.toRole} (${cb.toPair}).`].filter(Boolean).join('\n');
      }

      const isTrackedDispatch = /^\[(?:Pipeline|Slice)\]/i.test(String(updated.title || '').trim()) || hasChangeLabel(updated) || Boolean(updated.labels?.['pipeline.slice']);
      if (isTrackedDispatch && updated.notifyOnFinish === false) {
        applySanitize({ ...updated, notifyOnFinish: true }, 'notify_on_finish_enforced');
        extraContext = [extraContext, '[tool-guard] Enforced notifyOnFinish: true for tracked Pipeline/Slice dispatch so completion callbacks wake the parent without Monitor polling.'].filter(Boolean).join('\n');
      }

      const workspaces = loadWorkspaces(paseoHome);
      const callIsReadOnly = isReadOnlyAgentCall(updated, targetProf, { ROLES, profileIdOf });
      const callIsReviewer = isReviewerDispatch(updated, input?.provider, targetProf);
      pendingHeavyPrimary = primaryCompactHeavyReason(payload, updated, { cwdCtx, spawnedWorker, callIsReviewer });
      if (cwdCtx && !cwdCtx.isPrimary && !(typeof updated.workspaceId === 'string' && updated.workspaceId.trim())) {
        const want = realOr(cwdCtx.root);
        const matchWs = workspaces
          .filter((ws) => ws && !ws.archivedAt && typeof ws.workspaceId === 'string' && ws.workspaceId.trim() && [ws.cwd, ws.worktreeRoot].some((p) => typeof p === 'string' && p && realOr(p) === want))
          .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
        if (matchWs) applySanitize({ ...updated, workspaceId: matchWs.workspaceId.trim() }, 'workspace_id_injected');
        else if (!callIsReadOnly) {
          return deny(`You are running inside linked worktree (${cwdCtx.root}), but create_agent omitted a valid workspaceId. Without workspaceId, Paseo spawns the child agent in the caller primary checkout instead of this worktree. Call mcp__paseo__create_workspace({ path: "${cwdCtx.root}", isolation: "local" }) (or find it via mcp__paseo__list_workspaces) first, then pass its workspaceId to create_agent.`, 'worktree_missing_workspace_id', logEvent);
        }
      }

      const wsId = typeof updated.workspaceId === 'string' ? updated.workspaceId.trim() : '';
      const wsHit = wsId ? workspaces.find((w) => w?.workspaceId === wsId) : null;
      const targetDir = wsHit && (wsHit.worktreeRoot || wsHit.cwd) ? realOr(wsHit.worktreeRoot || wsHit.cwd) : (hookCwd ? realOr(hookCwd) : null);

      const conflict = assessWorktreeConcurrency(targetDir, { isWriter: !callIsReadOnly, isReviewer: callIsReviewer, paseoHomeFn: paseoHome });
      if (conflict) return deny(conflict.reason, conflict.reasonCode, logEvent);

      if (callIsReviewer) {
        const revProvider = updated.provider;
        const revTitle = typeof updated.title === 'string' ? updated.title : '';
        const revToolUseId = typeof payload.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : null;
        if (targetDir) {
          const { runGit } = await import('../lib/git.mjs');
          const st = runGit(targetDir, ['status', '--porcelain']);
          if (st.status === 0 && st.stdout.trim()) {
            extraContext = '[tool-guard] Target worktree has uncommitted changes; prefer committing a clean checkpoint first so independent review anchors to an immutable SHA and tier2-verify can run.';
          }
        }
        pendingReviewCheck = async () => {
          const [{ checkAndTrackReviewBudget, reviewPhaseOf }, { defaultBranchOf, runGit }] = await Promise.all([
            import('../lib/review-budget.mjs'), import('../lib/git.mjs'),
          ]);
          const revCtx = targetDir ? repoContext(targetDir) : cwdCtx;
          const wtDir = revCtx?.root || targetDir;
          const wtInfo = wtDir ? inspectWorktreeAt(wtDir) : null;
          const primaryDir = wtInfo?.isLinked ? primaryRootFromGitDir(wtInfo.gitDir) : null;
          const gitDirs = wtInfo ? [...new Set([wtInfo.gitDir, primaryDir ? path.join(primaryDir, '.git') : null].filter(Boolean))] : [];
          let baseSha = '';
          if (wtDir) {
            const defBranch = defaultBranchOf(wtDir);
            if (defBranch) { const mb = runGit(wtDir, ['merge-base', defBranch, 'HEAD']); if (mb.status === 0) baseSha = mb.stdout.trim(); }
          }
          return checkAndTrackReviewBudget({
            targetDir: wtDir, branch: revCtx?.branch || '', phase: reviewPhaseOf(updated), provider: revProvider,
            title: revTitle, toolUseId: revToolUseId, baseSha, transcriptCalls: getTranscriptCalls(),
            gitDirs, primaryDir, realOrResolved: realOr, paseoHomeFn: paseoHome, cacheDirPath: tierGateStateDir(),
          });
        };
      }
    }
  }

  const calls = getTranscriptCalls();
  const candidates = new Set([canonical(input), ...(changed ? [canonical(updated)] : [])]);
  if (calls.length >= 3 && calls.slice(-3).every((c) => c.name === name && candidates.has(c.input) && c.result === true)) {
    return deny(
      name === 'mcp__paseo__create_workspace'
        ? 'This exact create_workspace call failed 3 times. Read the error, then change the fields: for mode "branch-off" (the default) remove branch、prNumber、forge and keep only branchName+baseBranch (plus optional worktreeSlug/path).'
        : 'This exact call failed 3 times. Read the error text and change the specific field it names before retrying; if the error does not name a field, report to the user instead of repeating the call.',
      'repeated_failure',
      logEvent,
    );
  }
  if (pendingReviewCheck) {
    const budget = await pendingReviewCheck();
    if (budget.denied) return deny(budget.denied, 'review_budget_exceeded', logEvent);
    if (budget.failoverHint) {
      logEvent('tool_guard', { action: 'advise', reasonCode: 'anchasi_failover' });
      extraContext = [extraContext, budget.failoverHint].filter(Boolean).join('\n');
    }
  }
  if (pendingHeavyPrimary) {
    logEvent('tool_guard', { action: 'ask', reasonCode: 'primary_compact_heavy', count: pendingHeavyPrimary.count });
    output({
      permissionDecision: 'ask',
      permissionDecisionReason: pendingHeavyPrimary.reason,
      ...(changed ? { updatedInput: updated } : {}),
      ...(extraContext ? { additionalContext: extraContext } : {}),
    });
    return;
  }
  if (changed) {
    const reasonCode = name === 'mcp__paseo__create_workspace' ? 'sanitize_workspace' : (roleLateBound && !sanitizedError ? 'role_late_bind' : 'sanitize_paseo');
    const subCode = sanitizeSubCodes.length ? [...new Set(sanitizeSubCodes)].slice(0, 2).join('+') : (roleLateBound ? (assumedRole ? 'role_assumed_default' : 'role_late_bind') : undefined);
    logEvent('tool_guard', { action: 'rewrite', reasonCode, ...(subCode ? { subCode } : {}) });
    output({ permissionDecision: 'allow', updatedInput: updated, ...(extraContext ? { additionalContext: extraContext } : {}) });
  } else if (extraContext) {
    output({ additionalContext: extraContext });
  }
}

try { await main(); } catch (err) {
  const { logHookError } = await import('../lib/tier-gate.mjs');
  logHookError('tool-guard-hook', err);
}
