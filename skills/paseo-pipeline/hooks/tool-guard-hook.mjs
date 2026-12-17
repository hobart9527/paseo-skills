#!/usr/bin/env node
// Slim PreToolUse orchestrator (ADR-0008 / ADR-0011 / ADR-0012 / ADR-0013).
// Delegates Bash confinement & busy-wait checks to lib/bash-guard.mjs and 1+1 review budget to lib/review-budget.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  inspectWorktreeAt,
  primaryRootFromGitDir,
  findPaseoAgentMeta,
  isSpawnedWorkerMeta,
  findActiveWorktreeAgents,
} from '../lib/hook-core.mjs';
import {
  assessBashWriteEscape,
  assessBashFileRead,
  isBusyWaitPolling,
  primaryCheckoutWarning,
  shouldEmitCdPrimaryWarning,
} from '../lib/bash-guard.mjs';

const MAX_TAIL_BYTES = 64 * 1024;
const cacheDir = () => process.env.PIPELINE_TIER_GATE_STATE || path.join(os.tmpdir(), 'paseo-tier-gate');
const BRANCH_OFF_EXTRAS = ['branch', 'prNumber', 'forge'];
const PLACEHOLDER_SERVER_ID = /^srv[_-]?(?:invalid|unknown|placeholder|none|null|test|dummy|example|fake|todo|x+)?$/i;
const isPlaceholderServerId = (value) => {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  return text === '' || !/^srv_[A-Za-z0-9]+$/.test(text) || PLACEHOLDER_SERVER_ID.test(text);
};
function localServerId(paseoHome) {
  try { return fs.readFileSync(path.join(paseoHome(), 'server-id'), 'utf8').trim(); } catch { return ''; }
}
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}
const isTypoOfLocal = (value, local) => typeof value === 'string' && !!local
  && value.trim() !== local && editDistance(value.trim(), local) <= 2;
const PLACEHOLDER_WORKSPACE_ID = /^(?:|default|local|current|self|this|none|null|x+)$/i;
const TITLE_MAX = 60;
const clip = (text) => Array.from(text).slice(0, TITLE_MAX).join('').slice(0, TITLE_MAX);

const isPlainObject = (value) => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const canonical = (value) => JSON.stringify(value, (_, v) => (isPlainObject(v)
  ? Object.fromEntries(Object.keys(v).sort().map((key) => [key, v[key]])) : v));
const sameValue = (left, right) => canonical(left) === canonical(right);
const isUnset = (field, value) => value === undefined || value === null
  || (field === 'features' && isPlainObject(value) && Object.keys(value).length === 0);
const profileFeaturesOf = (profile) => (!isUnset('features', profile?.featureValues)
  ? profile.featureValues
  : (!isUnset('features', profile?.features) ? profile.features : undefined));
const profileFieldValue = (profile, field) => (field === 'features' ? profileFeaturesOf(profile) : profile?.[field]);
const SETTINGS = ['modeId', 'thinkingOptionId', 'features'];

function sanitizedCreateAgent(input) {
  const next = { ...input };
  let changed = false;
  if ('run_in_background' in next && next.run_in_background !== false) {
    delete next.run_in_background;
    changed = true;
  }
  if (typeof next.workspaceId === 'string' && PLACEHOLDER_WORKSPACE_ID.test(next.workspaceId.trim())) {
    delete next.workspaceId;
    changed = true;
  }
  const title = typeof next.title === 'string' ? next.title.trim() : '';
  if (!title && typeof next.initialPrompt === 'string') {
    const line = next.initialPrompt.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/\s+/g, ' ').trim()).find(Boolean);
    if (line) next.title = clip(line);
    if (line) changed = true;
  } else if (title && (title.length > TITLE_MAX || title !== next.title)) {
    next.title = clip(title);
    changed = true;
  }
  return changed ? next : null;
}

function agentOnlyCreateParamReason(input) {
  if (!isPlainObject(input)) return null;
  if (input.run_in_background === false) {
    return 'mcp__paseo__create_agent has no synchronous mode (`run_in_background: false` is an Agent-tool parameter). Omit `run_in_background` — Paseo agents always run asynchronously; end your turn to receive completion callbacks.';
  }
  const bad = ['subagent_type', 'isolation'].filter((k) => k in input);
  if (bad.length) {
    return `mcp__paseo__create_agent does not accept Agent-tool parameter(s): ${bad.join(', ')}. Use \`provider\` (role name or \`<provider>/<model>\`) and \`workspaceId\` instead.`;
  }
  return null;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const tokenMatchesText = (text, token) => Boolean(text && token) && (/^[a-z0-9-]+$/i.test(token)
  ? new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`, 'i').test(text)
  : text.toLowerCase().includes(token.toLowerCase()));

function selectProfileByText(candidates, input, profileMatchTokens) {
  if (!candidates.length) return null;
  const matchText = (text) => candidates.filter((p) => profileMatchTokens(p, { strict: true }).some((tok) => tokenMatchesText(text, tok)));
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (title) {
    const titleHits = matchText(title);
    if (titleHits.length === 1) return titleHits[0];
    if (titleHits.length > 1) return null;
  }
  const intro = (typeof input?.initialPrompt === 'string' ? input.initialPrompt : '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 2).join('\n');
  const introHits = intro ? matchText(intro) : [];
  return introHits.length === 1 ? introHits[0] : null;
}

function finalizeSettings(next, nextSettings) {
  if (Object.keys(nextSettings).length > 0) next.settings = nextSettings;
  else delete next.settings;
  return next;
}

function foldSettings(input, nested, stripTop = true) {
  const nextSettings = nested ? { ...nested } : {};
  const next = { ...input };
  if (!nested) {
    for (const field of SETTINGS) {
      if (field in input) {
        nextSettings[field] = input[field];
        if (stripTop) delete next[field];
      }
    }
  }
  return { next, nextSettings };
}

function resolvedRoleProvider(input, profiles, { profileIdOf, profilePair, profileMatchTokens }) {
  if (!isPlainObject(input)) return null;
  const raw = typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!raw || raw.includes('/')) return null;
  const key = raw.toLowerCase();
  const mappedId = profileIdOf(key).toLowerCase();
  const hits = profiles.filter((p) => {
    if (!profilePair(p)) return false;
    const pid = typeof p.id === 'string' ? p.id.trim().toLowerCase() : '';
    const pname = typeof p.name === 'string' ? p.name.trim().toLowerCase() : '';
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
  const hitFeatures = profileFeaturesOf(hit);
  if (hitFeatures && nextSettings.features === undefined) nextSettings.features = hitFeatures;
  return { updated: finalizeSettings(next, nextSettings), matchedProfile: hit };
}

function resolvedBareProvider(input, profiles, { profilePair, profileMatchTokens }) {
  if (!isPlainObject(input)) return null;
  const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!provider || provider.includes('/')) return null;
  const nested = isPlainObject(input.settings) ? input.settings : null;
  const [topModel, nestedModel] = [typeof input.model === 'string' ? input.model.trim() : '', typeof nested?.model === 'string' ? nested.model.trim() : ''];
  if (topModel && nestedModel && topModel.toLowerCase() !== nestedModel.toLowerCase()) return null;
  const explicitModel = topModel || nestedModel;
  if (explicitModel) {
    const targetPair = `${provider}/${explicitModel}`;
    const matched = profiles.find((p) => profilePair(p)?.toLowerCase() === targetPair.toLowerCase());
    if (profiles.length > 0 && !matched) return null;
    const next = { ...input, provider: matched ? profilePair(matched) : targetPair };
    delete next.model;
    if (nested && 'model' in nested) {
      const nextSettings = { ...nested };
      delete nextSettings.model;
      finalizeSettings(next, nextSettings);
    }
    return next;
  }
  const candidates = profiles.filter((p) => typeof p?.provider === 'string' && p.provider.trim().toLowerCase() === provider.toLowerCase() && profilePair(p));
  const hit = selectProfileByText(candidates, input, profileMatchTokens);
  return hit ? { ...input, provider: profilePair(hit) } : null;
}

// A bare provider such as "claude" names a harness, not a role. One reading of the call serves both the
// default-implementer fallback and the deny text.
function describeBareProvider(input, profiles, { profileMatchTokens, profilePair, roleOf, defaultRole }) {
  const provider = typeof input?.provider === 'string' ? input.provider.trim() : '';
  if (!isPlainObject(input) || !provider || provider.includes('/')) return null;
  const key = provider.toLowerCase();
  const withPair = profiles.filter((p) => profilePair(p));
  const isUnder = (p) => p.provider.trim().toLowerCase() === key;
  const same = withPair.filter(isUnder);
  const nested = isPlainObject(input.settings) ? input.settings : null;
  const [topModel, nestedModel] = [typeof input.model === 'string' ? input.model.trim() : '', typeof nested?.model === 'string' ? nested.model.trim() : ''];
  const named = selectProfileByText(withPair, input, profileMatchTokens);
  const title = typeof input.title === 'string' ? input.title : '';
  const implementer = same.find((p) => roleOf(p) === defaultRole);
  const stated = nested ?? input;
  return {
    provider,
    same,
    // Conflicting top-level and nested models settle nothing, so they read as "no model".
    model: topModel && nestedModel && topModel.toLowerCase() !== nestedModel.toLowerCase() ? '' : (topModel || nestedModel),
    named,
    other: named && !isUnder(named) ? named : null,
    implementer,
    // Settings the default implementer does not use point at some other profile.
    off: Boolean(implementer) && SETTINGS.some((field) => !isUnset(field, stated[field])
      && !isUnset(field, profileFieldValue(implementer, field)) && !sameValue(profileFieldValue(implementer, field), stated[field])),
    review: asksForReview(title),
    // Pipeline dispatches copy a role from the plan; a missing one is a copy error, not a default.
    pipeline: /^\[Pipeline\]/i.test(title) || hasChangeLabel(input),
  };
}

// A bare provider stands in for the default implementer only when nothing else in the call points at a role.
const standsForImplementer = (bare) => Boolean(bare?.implementer) && !bare.model && !bare.named && !bare.review && !bare.pipeline && !bare.off;

function bareProviderReason(bare, profiles, { roleOf, defaultRole, profilePair }) {
  if (!bare) return null;
  const { provider, same, model, other, review } = bare;
  const label = (p) => `${roleOf(p) ? `${roleOf(p)} ` : ''}${String(p.name ?? p.id).trim()}=${profilePair(p)}`;
  const listed = profiles.filter((p) => profilePair(p));
  if (!same.length) {
    return `create_agent provider must be a role name or "<profile.provider>/<profile.model>", not "${provider}".`
      + (listed.length ? ` Current profiles: ${listed.map(label).join(', ')}.` : '');
  }
  const byRole = (role) => listed.find((p) => roleOf(p) === role);
  const cause = other
    ? ` and its title/prompt names ${label(other)}, which is not a ${provider} profile`
    : `: ${model ? `"${provider}/${model}" matches no profile` : `matches ${same.length} profile${same.length === 1 ? '' : 's'}${review ? ' and the title reads as a review' : ''}`}`;
  const retry = (role, what) => (byRole(role) ? `provider: "${role}" for ${what} (${profilePair(byRole(role))})` : '');
  // The retry the title asks for comes first.
  const offers = [[defaultRole, 'implementation'], ['anchasi', 'an independent review']];
  if (review) offers.reverse();
  const namedRole = other && roleOf(other);
  const retries = namedRole ? [`provider: "${namedRole}" for that role`] : offers.map(([role, what]) => retry(role, what));
  const rest = same.filter((p) => p !== other && p !== byRole(defaultRole) && p !== byRole('anchasi'));
  return `create_agent provider "${provider}" names no role${cause}. Retry with ${retries.filter(Boolean).join(', ')}, or an exact "<provider>/<model>" pair.`
    + (rest.length ? ` Other ${provider} profiles: ${rest.map(label).join(', ')}.` : '');
}

function findLocalWorkspaceIdForDir(paseoHomeFn, targetDir, realOrResolved) {
  if (!targetDir) return null;
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(paseoHomeFn(), 'projects', 'workspaces.json'), 'utf8')); }
  catch { return null; }
  if (!Array.isArray(list)) return null;
  const want = realOrResolved(targetDir);
  const matches = list.filter((ws) => {
    if (!ws || ws.archivedAt || typeof ws.workspaceId !== 'string' || !ws.workspaceId.trim()) return false;
    return [ws.cwd, ws.worktreeRoot].some((p) => typeof p === 'string' && p && realOrResolved(p) === want);
  }).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return matches[0]?.workspaceId?.trim() || null;
}

function reconciledAgentSettings(input, profiles, pinnedProfile, { profilePair, profileMatchTokens }) {
  if (!isPlainObject(input)) return { updated: null, denyReason: null };
  const provider = typeof input.provider === 'string' ? input.provider.trim() : '';
  const slash = provider.indexOf('/');
  if (slash <= 0) return { updated: null, denyReason: null };
  const matches = profiles.filter((profile) => profilePair(profile) === provider);
  const nested = isPlainObject(input.settings) ? input.settings : null;
  if (!matches.length) {
    const rawMode = nested ? nested.modeId : input.modeId;
    if (!(isUnset('modeId', rawMode) || (typeof rawMode === 'string' && rawMode.trim() === ''))) return { updated: null, denyReason: null };
    const providerKey = provider.slice(0, slash).trim().toLowerCase();
    const sameProvider = profiles.filter((p) => typeof p?.provider === 'string' && p.provider.trim().toLowerCase() === providerKey);
    if (!sameProvider.length) return { updated: null, denyReason: null };
    const textHit = sameProvider.length > 1 ? selectProfileByText(sameProvider, input, profileMatchTokens) : null;
    const candidates = textHit ? [textHit] : sameProvider;
    const modes = [...new Set(candidates.map((p) => profileFieldValue(p, 'modeId')).filter((v) => typeof v === 'string' && v.trim() !== ''))];
    if (modes.length !== 1) return { updated: null, denyReason: null };
    const { next, nextSettings } = foldSettings(input, nested);
    nextSettings.modeId = modes[0];
    return { updated: finalizeSettings(next, nextSettings), denyReason: null };
  }

  const textHit = pinnedProfile || (matches.length > 1 ? selectProfileByText(matches, input, profileMatchTokens) : null);
  const targets = textHit ? [textHit] : matches;
  const valueOf = (field) => (nested ? nested[field] : input[field]);
  const agreesValue = (profile, field, val) => {
    const pVal = profileFieldValue(profile, field);
    return isUnset(field, pVal) ? isUnset(field, val) : sameValue(pVal, val);
  };
  const agrees = (profile, field) => agreesValue(profile, field, valueOf(field));
  const distinctDefs = (field) => [...new Map(targets.map((p) => {
    const pVal = profileFieldValue(p, field);
    return isUnset(field, pVal) ? ['__unset__', { set: false, value: undefined }] : [canonical(pVal), { set: true, value: pVal }];
  })).values()];

  const definedModes = distinctDefs('modeId').filter((d) => d.set);
  const needsModeFill = isUnset('modeId', valueOf('modeId')) && definedModes.length === 1;
  const stated = SETTINGS.filter((field) => valueOf(field) !== undefined);
  if (!needsModeFill && (!stated.length || targets.some((profile) => stated.every((field) => agrees(profile, field))))) return { updated: null, denyReason: null };

  const { next, nextSettings } = foldSettings(input, nested, false);
  let changed = false;
  const role = (p) => String(p.name ?? p.id ?? provider).split(/\s/)[0];
  const formatSetting = (v) => (v === undefined ? 'none' : JSON.stringify(v));
  const setField = (field, hasVal, val) => {
    if (hasVal) nextSettings[field] = val;
    else delete nextSettings[field];
    if (!nested) delete next[field];
    changed = true;
  };

  for (const field of SETTINGS) {
    const defs = distinctDefs(field);
    const val = valueOf(field);
    if (field === 'modeId' && definedModes.length === 1 && (isUnset(field, val) || !sameValue(val, definedModes[0].value))) {
      setField(field, true, definedModes[0].value);
      continue;
    }
    if (defs.length === 1) {
      const def = defs[0];
      if (!def.set && (nested ? field in nested : field in input) && !isUnset(field, val)) setField(field, false);
      else if (def.set && val !== undefined && !sameValue(val, def.value)) setField(field, true, def.value);
      continue;
    }
    if (val === undefined || targets.some((profile) => agrees(profile, field))) continue;
    const candidates = targets.map((p) => `${role(p)} (${provider}) sets ${field} ${formatSetting(profileFieldValue(p, field))}`).join('; ');
    return { updated: null, denyReason: `create_agent ${field} ${JSON.stringify(val)} matches no profile for ${provider}. Candidates: ${candidates}.` };
  }

  if (targets.length > 1 && stated.length > 1 && !targets.some((profile) => stated.every((field) => agreesValue(profile, field, nextSettings[field])))) {
    const candidates = targets.map((p) => `${role(p)} (${provider}): ${SETTINGS.map((f) => `${f}=${formatSetting(profileFieldValue(p, f))}`).join(', ')}`).join('; ');
    return { updated: null, denyReason: `create_agent settings combine values from incompatible profiles for ${provider}. Candidates: ${candidates}.` };
  }
  return changed ? { updated: finalizeSettings(next, nextSettings), denyReason: null } : { updated: null, denyReason: null };
}

const hasChangeLabel = (input) => {
  const change = input?.labels?.['pipeline.change'];
  return typeof change === 'string' && !!change.trim();
};
function liveChanges(cwd, repoContext) {
  const ctx = typeof cwd === 'string' && cwd ? repoContext(cwd) : null;
  if (!ctx) return [];
  try {
    return fs.readdirSync(path.join(ctx.root, 'openspec', 'changes'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'archive').map((entry) => entry.name);
  } catch { return []; }
}
function inferredChange(input, cwd, repoContext) {
  const live = liveChanges(cwd, repoContext);
  if (!live.length) return null;
  const tokens = new Set(String(input.title).trim().split(/\s+/));
  let hits = live.filter((name) => tokens.has(name));
  if (!hits.length && typeof input.initialPrompt === 'string') {
    hits = live.filter((name) => input.initialPrompt.includes(`openspec/changes/${name}/`) || input.initialPrompt.includes(`pipeline.change=${name}`));
  }
  return hits.length === 1 ? hits[0] : null;
}
function withPipelineLabel(input, cwd, repoContext) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (!title.startsWith('[Pipeline]') || hasChangeLabel(input)) return null;
  const change = inferredChange({ ...input, title }, cwd, repoContext);
  if (!change) return null;
  const labels = input.labels && typeof input.labels === 'object' && !Array.isArray(input.labels) ? input.labels : {};
  return { ...input, labels: { ...labels, 'pipeline.change': change } };
}
function pipelineLabelReason(input) {
  const title = typeof input?.title === 'string' ? input.title.trim() : '';
  if (!title.startsWith('[Pipeline]') || hasChangeLabel(input)) return null;
  return 'A "[Pipeline]" agent needs labels: { "pipeline.change": "<change>" } (the openspec change name); without it `pipeline-run.mjs plan` cannot see the agent and dispatches the task again. The hook could not infer one unambiguously. Copy title and labels from the plan\'s DISPATCH line.';
}

const STRICT_READ_ONLY_MODES = new Set(['plan', 'read-only']);
const WRITE_MODES = new Set(['auto', 'accept-edits', 'acceptedits', 'bypasspermissions', 'full-access']);
const READ_ONLY_TITLE_RE = /(?:^|\b)(?:review|tier2-review|r0|final|recon|audit)(?:\b|$)|审查|按察司|中书/i;
const WRITE_TITLE_RE = /(?:^|\b)(?:handoff|implement|fix|refactor|migrate|feat|patch)(?:\b|$)|修复|工部|高工|将作|翰林/i;
const REVIEW_TITLE_RE = /(?:review|audit|tier2|r0|final|审查|评审|复审|复核|签注|按察)/i;
const asksForReview = (title) => (REVIEW_TITLE_RE.test(title) || READ_ONLY_TITLE_RE.test(title)) && !WRITE_TITLE_RE.test(title);

function resolveTargetProfile(input, pinnedProfile, profiles, { profilePair, profileMatchTokens }) {
  if (pinnedProfile) return pinnedProfile;
  if (typeof input?.provider !== 'string' || !Array.isArray(profiles)) return null;
  const matches = profiles.filter((p) => profilePair(p) === input.provider);
  if (matches.length === 1) return matches[0];
  return matches.length > 1 ? selectProfileByText(matches, input, profileMatchTokens) : null;
}

function isReadOnlyAgentCall(input, pinnedProfile, profiles, { ROLES, profileIdOf, profilePair, profileMatchTokens }) {
  const prof = resolveTargetProfile(input, pinnedProfile, profiles, { profilePair, profileMatchTokens });
  if (prof) {
    const pid = typeof prof.id === 'string' ? prof.id.trim().toLowerCase() : '';
    const wrIds = new Set(Object.entries(ROLES).filter(([, m]) => m.isWriter).map(([k]) => profileIdOf(k).toLowerCase()));
    const roIds = new Set(Object.entries(ROLES).filter(([, m]) => !m.isWriter).map(([k]) => profileIdOf(k).toLowerCase()));
    if (pid && wrIds.has(pid)) return false;
    if (pid && roIds.has(pid)) return true;
  }
  const modeId = String(input?.settings?.modeId ?? input?.modeId ?? prof?.modeId ?? '').trim().toLowerCase();
  if (STRICT_READ_ONLY_MODES.has(modeId)) return true;
  if (WRITE_MODES.has(modeId)) return false;
  const title = typeof input?.title === 'string' ? input.title : '';
  return READ_ONLY_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title);
}

function isSpawnedWorker(cwd, paseoHome) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  const wtInfo = inspectWorktreeAt(cwd);
  const roots = [cwd, wtInfo?.wtRoot, wtInfo?.isLinked ? primaryRootFromGitDir(wtInfo.gitDir) : null].filter(Boolean);
  const meta = findPaseoAgentMeta(roots, { paseoHome: paseoHome() });
  return isSpawnedWorkerMeta(meta);
}

function assessWorktreeConcurrency(targetDir, { isWriter, isReviewer, paseoHomeFn }) {
  const lockFlag = String(process.env.PIPELINE_WORKTREE_LOCK ?? '').trim().toLowerCase();
  if (lockFlag === 'off' || lockFlag === '0' || lockFlag === 'false') return null;
  if (!targetDir) return null;
  const wtInfo = inspectWorktreeAt(targetDir);
  if (!wtInfo) return null;
  const active = findActiveWorktreeAgents(wtInfo.wtRoot, { paseoHome: paseoHomeFn() })
    .filter((a) => !a.isOrchestrator && (wtInfo.isLinked || Boolean(a.labels?.['paseo.parent-agent-id']) || a.access === 'reviewer'));
  if (!active.length) return null;
  const runningReviewer = active.find((a) => a.access === 'reviewer');
  const runningWriter = active.find((a) => a.access === 'writer');
  const describe = (a) => `${a.id.slice(0, 8)}${a.title ? ` "${a.title.slice(0, 48)}"` : ''}`;
  if (isWriter && runningReviewer) {
    return {
      reasonCode: 'worktree_review_active',
      reason: `[tool-guard] Review agent ${describe(runningReviewer)} is currently running in ${wtInfo.wtRoot}. Do not dispatch a writer into a worktree under active review; wait for the review to complete.`,
    };
  }
  if (isWriter && runningWriter) {
    return {
      reasonCode: 'worktree_writer_conflict',
      reason: `[tool-guard] Writer agent ${describe(runningWriter)} is already running in ${wtInfo.wtRoot}. Single-writer invariant: wait for it to finish and commit, or isolate parallel slices in separate worktrees via \`pipeline-run.mjs dispatch-slice\`.`,
    };
  }
  if (isReviewer && runningWriter) {
    return {
      reasonCode: 'worktree_writer_conflict',
      reason: `[tool-guard] Writer agent ${describe(runningWriter)} is still running in ${wtInfo.wtRoot}. Wait for it to finish and commit a clean checkpoint before dispatching an independent reviewer.`,
    };
  }
  return null;
}

function tier3PerTaskReviewReason(input, rawProvider, pinnedProfile, profiles, deps) {
  if (!isPlainObject(input)) return null;
  const title = typeof input.title === 'string' ? input.title : '';
  if (/\b(?:R0|FINAL|tier2)\b/i.test(title) || (!hasChangeLabel(input) && !/^\[Pipeline\]/i.test(title))) return null;
  const prof = resolveTargetProfile(input, pinnedProfile, profiles, deps);
  const rawKey = typeof rawProvider === 'string' ? rawProvider.trim() : '';
  const isReviewer = prof?.id === 'agent_profile_anchasi'
    || /^(?:anchasi|agent_profile_anchasi|按察司|审查)$/i.test(rawKey)
    || /\banchasi\b|按察司/i.test(title);
  if (!isReviewer || !/\b[A-Z][A-Z0-9]*-\d+\b/.test(title)) return null;
  const prompt = typeof input.initialPrompt === 'string' ? input.initialPrompt : '';
  const hasReviewTitle = /\b(?:review|audit)\b|审查|复核/i.test(title);
  const targetsTaskBranch = /\btask\/[^/\s]+\/[A-Za-z][A-Za-z0-9]*-\d+\b/.test(prompt) && !/\b(?:R0|FINAL)\b/.test(prompt);
  if (!hasReviewTitle && !targetsTaskBranch) return null;
  return 'Tier 3 pipeline does not run per-task anchasi reviews: middle gates are mechanical (`worker-check` + `merge-task`) and `anchasi FINAL` owns integrated independent review.';
}

function isReviewerDispatch(input, rawProvider, pinnedProfile, profiles, deps) {
  const prof = resolveTargetProfile(input, pinnedProfile, profiles, deps);
  const rawKey = typeof rawProvider === 'string' ? rawProvider.trim() : '';
  const title = typeof input?.title === 'string' ? input.title : '';
  if (prof?.id === 'agent_profile_anchasi' || /^(?:anchasi|agent_profile_anchasi|按察司|审查)$/i.test(rawKey)) return true;
  const prov = typeof input?.provider === 'string' ? input.provider.trim().toLowerCase() : '';
  return prov === 'codex/gpt' && REVIEW_TITLE_RE.test(title);
}

function resolveTargetDirForAgent(input, hookCwd, paseoHomeFn, realOrResolved) {
  const wsId = typeof input?.workspaceId === 'string' ? input.workspaceId.trim() : '';
  if (wsId) {
    try {
      const list = JSON.parse(fs.readFileSync(path.join(paseoHomeFn(), 'projects', 'workspaces.json'), 'utf8'));
      const hit = Array.isArray(list) ? list.find((w) => w?.workspaceId === wsId) : null;
      const dir = hit?.worktreeRoot || hit?.cwd;
      if (typeof dir === 'string' && dir) return realOrResolved(dir);
    } catch {}
  }
  return typeof hookCwd === 'string' && hookCwd ? realOrResolved(hookCwd) : null;
}

const output = (fields) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } }));
const deny = (reason, reasonCode = 'denied', recordEvent = () => {}) => {
  recordEvent('tool_guard', { action: 'deny', reasonCode });
  output({ permissionDecision: 'deny', permissionDecisionReason: reason });
};

function extractToolResultText(content) {
  if (typeof content === 'string') return content.slice(0, 1024);
  if (Array.isArray(content)) {
    return content.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').slice(0, 1024);
  }
  return '';
}

function loadTranscriptCalls(file) {
  if (typeof file !== 'string' || !file) return [];
  let fd;
  try { fd = fs.openSync(file, 'r'); } catch { return []; }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return [];
    const readFrom = Math.max(0, size - MAX_TAIL_BYTES);
    const buffer = Buffer.alloc(size - readFrom);
    const bytes = fs.readSync(fd, buffer, 0, buffer.length, readFrom);
    let text = buffer.subarray(0, bytes).toString('utf8');
    if (readFrom > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    const calls = [];
    const byId = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const entryTs = Date.parse(entry?.timestamp || 0) || null;
      const content = entry?.message?.content;
      if (!Array.isArray(content)) continue;
      for (const item of content) {
        if (item.type === 'tool_use') {
          const rec = {
            id: item.id || null,
            name: item.name,
            input: canonical(item.input),
            rawTitle: item.name === 'mcp__paseo__create_agent' && typeof item.input?.title === 'string' ? item.input.title.trim() : '',
            ts: entryTs,
            result: undefined,
            resultText: '',
          };
          calls.push(rec);
          if (rec.id) byId.set(rec.id, rec);
        } else if (item.type === 'tool_result' && item.tool_use_id) {
          const hit = byId.get(item.tool_use_id);
          if (hit) {
            hit.result = item.is_error === true;
            if (hit.name === 'mcp__paseo__create_agent') hit.resultText = extractToolResultText(item.content);
          }
        }
      }
    }
    return calls.slice(-32);
  } finally {
    fs.closeSync(fd);
  }
}

function repeatedFailures(callsOrFile, name, input, rewritten = null) {
  const calls = Array.isArray(callsOrFile) ? callsOrFile : loadTranscriptCalls(callsOrFile);
  const candidates = new Set([canonical(input)]);
  if (rewritten !== null) candidates.add(canonical(rewritten));
  return calls.length >= 3 && calls.slice(-3).every((call) => call.name === name && candidates.has(call.input) && call.result === true);
}

function repeatedFailureReason(name) {
  if (name === 'mcp__paseo__create_workspace') {
    return 'This exact create_workspace call failed 3 times. Read the error, then change the fields: for mode "branch-off" (the default) remove branch、prNumber、forge and keep only branchName+baseBranch (plus optional worktreeSlug/path).';
  }
  return 'This exact call failed 3 times. Read the error text and change the specific field it names before retrying; if the error does not name a field, report to the user instead of repeating the call.';
}

function sanitizedPaseoInput(name, input) {
  if (name !== 'mcp__paseo__create_workspace' || !isPlainObject(input)) return null;
  const mode = typeof input.mode === 'string' ? input.mode.trim().toLowerCase() : 'branch-off';
  if (mode !== 'branch-off' || !BRANCH_OFF_EXTRAS.some((field) => field in input)) return null;
  const next = { ...input };
  for (const field of BRANCH_OFF_EXTRAS) delete next[field];
  return next;
}

function builtinAgentReviewReason(input) {
  if (!isPlainObject(input)) return null;
  const subType = typeof input.subagent_type === 'string' ? input.subagent_type.trim() : '';
  const desc = typeof input.description === 'string' ? input.description : '';
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  const subHit = /^(?:code-review(?:er)?|contract-review(?:er)?|reviewer|review)$/i.test(subType);
  const descHit = /(?:independent\s+(?:tier\s*2\s*|code\s+|contract\s+)?review(?:er)?|tier\s*2\s*(?:independent\s*)?review|code\s+review(?:er)?|contract\s+review(?:er)?|独立评审|独立审查|异构审查|契约审查|代码审查)/i.test(desc);
  const promptIntent = /(?:independent\s+(?:tier\s*2\s*|code\s+|contract\s+)?review(?:er)?|独立评审|独立审查|异构审查|tier\s*2\s*reviewer\s*brief)/i.test(prompt);
  const promptVerdict = /(?:\bPASS\b|\bBLOCKED\b|\bverdict\b|只评审|不改代码|read-only)/i.test(prompt);
  if (!subHit && !descHit && !(promptIntent && promptVerdict)) return null;
  return [
    'Do NOT use the built-in Agent tool for independent code/contract review: it inherits the calling model family and blocks the main context.',
    'Dispatch an external heterogeneous reviewer via mcp__paseo__create_agent (call list_profiles to pick anchasi / 审查（按察司）, assemble brief via `pipeline-run.mjs brief tier2-review`), OR return the `tier2-verify` / `risk-scan` evidence directly to the user for human decision.',
  ].join(' ');
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString()); } catch { return; }
  const name = payload?.tool_name;
  const input = payload?.tool_input;
  const hookCwd = typeof payload?.cwd === 'string' && payload.cwd ? payload.cwd : null;

  if (name === 'Agent') {
    const reviewReason = builtinAgentReviewReason(input);
    if (reviewReason) {
      const { recordEvent } = await import('../lib/telemetry.mjs');
      deny(reviewReason, 'builtin_agent_review', (ev, fields) => recordEvent(ev, fields, { cwd: hookCwd }));
    }
    return;
  }

  if (name === 'Bash' && typeof input?.command === 'string') {
    const command = input.command;
    if (isBusyWaitPolling(command)) {
      const { recordEvent } = await import('../lib/telemetry.mjs');
      return deny(
        'Do not busy-wait with shell sleep/pgrep loops: Paseo delivers child completion callbacks automatically when you end your turn. Ensure at most one */15 create_heartbeat backstop is active, then end your turn.',
        'busy_wait_polling',
        (ev, fields) => recordEvent(ev, fields, { cwd: hookCwd }),
      );
    }
    const bashEscape = assessBashWriteEscape(command, hookCwd);
    if (bashEscape) {
      const { recordEvent } = await import('../lib/telemetry.mjs');
      return deny(bashEscape.reason, bashEscape.reasonCode, (ev, fields) => recordEvent(ev, fields, { cwd: hookCwd }));
    }
    const bashRead = assessBashFileRead(command);
    if (bashRead) {
      const { recordEvent } = await import('../lib/telemetry.mjs');
      return deny(bashRead.reason, bashRead.reasonCode, (ev, fields) => recordEvent(ev, fields, { cwd: hookCwd }));
    }
    const needsPaseoWait = /\bpaseo\s+(?:run|send)\b/.test(command) && !/(?:^|\s)--wait(?:\s|=|$)/.test(command) && !/\bpaseo\s+wait\b/.test(command);
    const hasCdOrGitC = /\bcd\b/.test(command) || /\bgit\b[^;&|\n]*\s-C\s/.test(command);
    if (!needsPaseoWait && !hasCdOrGitC) return;

    const contexts = [];
    let recordEventFn = null;
    if (needsPaseoWait) {
      ({ recordEvent: recordEventFn } = await import('../lib/telemetry.mjs'));
      recordEventFn('tool_guard', { action: 'advise', reasonCode: 'paseo_cli_wait' }, { cwd: hookCwd });
      contexts.push('CLI dispatch registers no completion callback; ending this turn will not wake the parent. Use MCP create_agent, or immediately start paseo wait <id> --timeout 540 in the background.');
    }
    if (hasCdOrGitC) {
      const [{ repoContext }, { commonGitDir }, { realOrResolved, isInsideDir }] = await Promise.all([
        import('../lib/tier-gate.mjs'), import('../lib/git.mjs'), import('../lib/paths.mjs'),
      ]);
      const cdWarn = primaryCheckoutWarning(payload?.cwd, command, { repoContext, commonGitDir, realOrResolved, isInsideDir });
      if (cdWarn && shouldEmitCdPrimaryWarning(payload?.session_id, cdWarn.wtRoot, cdWarn.isMutating, cacheDir())) {
        if (!recordEventFn) ({ recordEvent: recordEventFn } = await import('../lib/telemetry.mjs'));
        recordEventFn('tool_guard', { action: 'advise', reasonCode: 'worktree_cd_primary' }, { cwd: hookCwd });
        contexts.push(cdWarn.text);
      }
    }
    if (contexts.length) output({ additionalContext: contexts.join('\n') });
    return;
  }

  if (typeof name !== 'string' || !name.startsWith('mcp__')) return;
  const { recordEvent } = await import('../lib/telemetry.mjs');
  const logEvent = (ev, fields) => recordEvent(ev, fields, { cwd: hookCwd });
  let updated = input;
  let changed = false;
  let roleLateBound = false;
  let assumedRole = false;
  let sanitizedError = false;
  let extraContext = null;
  let pendingReviewCheck = null;
  let transcriptCalls = null;
  const getTranscriptCalls = () => {
    if (transcriptCalls === null) transcriptCalls = loadTranscriptCalls(payload.transcript_path);
    return transcriptCalls;
  };
  const sanitizeSubCodes = [];
  const applySanitize = (next, subCode) => {
    if (!next) return;
    updated = next;
    changed = true;
    sanitizedError = true;
    if (subCode) sanitizeSubCodes.push(subCode);
  };

  if (name.startsWith('mcp__paseo__')) {
    const [{ paseoHome, loadProfiles, profilePair, profileMatchTokens }, { ROLES, ROLE_NAMES, profileIdOf, recommendedWorkerRole }, { repoContext }, { realOrResolved }] = await Promise.all([
      import('../lib/paseo.mjs'), import('../lib/roles.mjs'), import('../lib/tier-gate.mjs'), import('../lib/paths.mjs'),
    ]);
    const isObject = isPlainObject(updated);
    if (isObject && (isPlaceholderServerId(updated.serverId) || isTypoOfLocal(updated.serverId, localServerId(paseoHome)))) {
      const next = { ...updated };
      delete next.serverId;
      applySanitize(next, isPlaceholderServerId(updated.serverId) ? 'placeholder_server_id' : 'typo_server_id');
    }
    applySanitize(sanitizedPaseoInput(name, updated), 'branch_off_extras');
    if (isObject && name === 'mcp__paseo__create_agent') {
      const profiles = loadProfiles();
      const roleOf = (p) => ROLE_NAMES.find((role) => profileIdOf(role).toLowerCase() === String(p?.id ?? '').trim().toLowerCase());
      const defaultRole = recommendedWorkerRole({});
      const profileDeps = { profilePair, profileMatchTokens, roleOf, defaultRole };
      let pinnedProfile = null;
      const bare = describeBareProvider(updated, profiles, profileDeps);
      let roleMatch = resolvedRoleProvider(updated, profiles, { profileIdOf, ...profileDeps });
      if (!roleMatch && standsForImplementer(bare)) {
        // The caller named no role: bind the default implementer as if it had.
        roleMatch = resolvedRoleProvider({ ...updated, provider: defaultRole }, profiles, { profileIdOf, ...profileDeps });
        assumedRole = true;
      }
      if (roleMatch) {
        updated = roleMatch.updated;
        pinnedProfile = roleMatch.matchedProfile;
        changed = true;
        roleLateBound = true;
      }
      applySanitize(resolvedBareProvider(updated, profiles, profileDeps), 'bare_provider_resolved');
      const bareReason = bareProviderReason(describeBareProvider(updated, profiles, profileDeps), profiles, profileDeps);
      if (bareReason) return deny(bareReason, 'bare_provider', logEvent);
      const { updated: reconciled, denyReason } = reconciledAgentSettings(updated, profiles, pinnedProfile, profileDeps);
      if (denyReason) return deny(denyReason, 'settings_mismatch', logEvent);
      applySanitize(reconciled, 'settings_reconciled');
      applySanitize(withPipelineLabel(updated, payload?.cwd, repoContext), 'pipeline_label_added');
      const unlabelled = pipelineLabelReason(updated);
      if (unlabelled) return deny(unlabelled, 'missing_pipeline_label', logEvent);
      const agentOnlyReason = agentOnlyCreateParamReason(updated);
      if (agentOnlyReason) return deny(agentOnlyReason, 'agent_only_create_param', logEvent);
      const beforeWs = 'workspaceId' in updated;
      const hadRunInBg = 'run_in_background' in updated;
      const agent = sanitizedCreateAgent(updated);
      if (agent) {
        const sub = beforeWs && !('workspaceId' in agent)
          ? 'placeholder_workspace_id'
          : (hadRunInBg && !('run_in_background' in agent) ? 'strip_run_in_background' : 'agent_title');
        applySanitize(agent, sub);
      }
      const cwdCtx = typeof payload?.cwd === 'string' && payload.cwd ? repoContext(payload.cwd) : null;
      if ((cwdCtx && !cwdCtx.isPrimary && /^task\/[^/]+\/[A-Za-z][A-Za-z0-9]*-\d+(?:-a\d+)?$/.test(cwdCtx.branch || ''))
        || isSpawnedWorker(cwdCtx?.root || payload?.cwd, paseoHome)) {
        return deny('Task workers must never call create_agent or spawn nested subagents/clean-slices. Commit your verified increment (or write handoff-progress.md with PARTIAL/BLOCKED) and end your turn to return control to your parent orchestrator.', 'worker_nested_dispatch', logEvent);
      }
      const perTaskReview = tier3PerTaskReviewReason(updated, input?.provider, pinnedProfile, profiles, profileDeps);
      if (perTaskReview) return deny(perTaskReview, 'tier3_per_task_review', logEvent);
      if (isReviewerDispatch(updated, input?.provider, pinnedProfile, profiles, profileDeps)) {
        const revProvider = updated.provider;
        const revTitle = typeof updated.title === 'string' ? updated.title : '';
        const revToolUseId = typeof payload?.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : null;
        pendingReviewCheck = async () => {
          const [{ checkAndTrackReviewBudget, reviewPhaseOf }, { defaultBranchOf, runGit }] = await Promise.all([
            import('../lib/review-budget.mjs'), import('../lib/git.mjs'),
          ]);
          const revPhase = reviewPhaseOf(updated);
          const revTargetDir = resolveTargetDirForAgent(updated, payload?.cwd, paseoHome, realOrResolved);
          const revCtx = revTargetDir ? repoContext(revTargetDir) : cwdCtx;
          const wtDir = revCtx?.root || revTargetDir;
          const wtInfo = wtDir ? inspectWorktreeAt(wtDir) : null;
          const primaryDir = wtInfo?.isLinked ? primaryRootFromGitDir(wtInfo.gitDir) : null;
          const gitDirs = wtInfo
            ? [...new Set([wtInfo.gitDir, primaryDir ? path.join(primaryDir, '.git') : null].filter(Boolean))]
            : [];
          let baseSha = '';
          if (wtDir) {
            const defBranch = defaultBranchOf(wtDir);
            if (defBranch) {
              const mb = runGit(wtDir, ['merge-base', defBranch, 'HEAD']);
              if (mb.status === 0) baseSha = mb.stdout.trim();
            }
          }
          return checkAndTrackReviewBudget({
            targetDir: wtDir,
            branch: revCtx?.branch || '',
            phase: revPhase,
            provider: revProvider,
            title: revTitle,
            toolUseId: revToolUseId,
            baseSha,
            transcriptCalls: getTranscriptCalls(),
            gitDirs,
            primaryDir,
            realOrResolved,
            paseoHomeFn: paseoHome,
            cacheDirPath: cacheDir(),
          });
        };
      }
      const hasWorkspaceId = typeof updated.workspaceId === 'string' && updated.workspaceId.trim().length > 0;
      const callIsReadOnly = isReadOnlyAgentCall(updated, pinnedProfile, profiles, { ROLES, profileIdOf, ...profileDeps });
      const callIsReviewer = isReviewerDispatch(updated, input?.provider, pinnedProfile, profiles, profileDeps);
      if (cwdCtx && !cwdCtx.isPrimary && !hasWorkspaceId) {
        const autoWsId = findLocalWorkspaceIdForDir(paseoHome, cwdCtx.root, realOrResolved);
        if (autoWsId) {
          applySanitize({ ...updated, workspaceId: autoWsId }, 'workspace_id_injected');
        } else if (!callIsReadOnly) {
          return deny([
            `You are running inside linked worktree (${cwdCtx.root}), but create_agent omitted a valid workspaceId.`,
            'Without workspaceId, Paseo spawns the child agent in the caller primary checkout instead of this worktree.',
            `Call mcp__paseo__create_workspace({ path: "${cwdCtx.root}", isolation: "local" }) (or find it via mcp__paseo__list_workspaces) first, then pass its workspaceId to create_agent.`,
          ].join(' '), 'worktree_missing_workspace_id', logEvent);
        }
      }
      const targetDir = resolveTargetDirForAgent(updated, payload?.cwd, paseoHome, realOrResolved);
      const conflict = assessWorktreeConcurrency(targetDir, {
        isWriter: !callIsReadOnly,
        isReviewer: callIsReviewer,
        paseoHomeFn: paseoHome,
      });
      if (conflict) return deny(conflict.reason, conflict.reasonCode, logEvent);
      if (callIsReviewer && targetDir) {
        const { runGit } = await import('../lib/git.mjs');
        const st = runGit(targetDir, ['status', '--porcelain']);
        if (st.status === 0 && st.stdout.trim()) {
          extraContext = [extraContext, '[tool-guard] Target worktree has uncommitted changes; prefer committing a clean checkpoint first so independent review anchors to an immutable SHA and tier2-verify can run.'].filter(Boolean).join('\n');
        }
      }
    }
  }

  if (repeatedFailures(getTranscriptCalls(), name, input, changed ? updated : null)) return deny(repeatedFailureReason(name), 'repeated_failure', logEvent);
  if (pendingReviewCheck) {
    const budget = await pendingReviewCheck();
    if (budget.denied) return deny(budget.denied, 'review_budget_exceeded', logEvent);
    if (budget.failoverHint) {
      logEvent('tool_guard', { action: 'advise', reasonCode: 'anchasi_failover' });
      extraContext = [extraContext, budget.failoverHint].filter(Boolean).join('\n');
    }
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
