#!/usr/bin/env node
// Unified PreToolUse hard-safety guard:
// 1) Write/Edit scope & read-only role lock
// 2) Bash write-escape, slice merge bypass, and busy-wait block
// 3) Agent built-in independent review block
// 4) Paseo MCP single-writer lock, worker nested-spawn block, role binding & 429/503 failover
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  realOr, readStdinJson, readTranscriptTail, readJsonObject, inspectWorktreeAt, readWorktreeBranch,
  primaryRootFromGitDir, findPaseoAgentMeta, isSpawnedWorkerMeta, findActiveWorktreeAgents, readTaskGuard, readEffectiveTaskGuard,
  parseLeaseScope, pathsOverlap, recordSessionActiveWorktree,
  evaluateWriteBoundary, emitTelemetry, resolveReadOnlyModeForProvider, TASK_BRANCH_RE, REVIEW_TITLE_RE, READ_ONLY_AGENT_TITLE_RE, WRITE_AGENT_TITLE_RE,
} from '../lib/hook-core.mjs';
import { assessBashWriteEscape, assessSliceMergeBypass, assessDirtyFeatureBranchOff, assessAiHumanAccept, assessSelfSignedReviewPass, isBusyWaitPolling } from '../lib/bash-guard.mjs';
import { isEphemeralScratch } from '../lib/paths.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const BRANCH_OFF_EXTRAS = ['branch', 'prNumber', 'forge'];
const PLACEHOLDER_SERVER_ID = /^srv[_-]?(?:invalid|unknown|placeholder|none|null|test|dummy|example|fake|todo|x+)?$/i;
const PLACEHOLDER_WORKSPACE_ID = /^(?:|default|local|current|self|this|none|null|x+)$/i;
const STRICT_READ_ONLY_MODES = new Set(['plan', 'read-only']);
const WRITE_MODES = new Set(['auto', 'accept-edits', 'acceptedits', 'bypasspermissions', 'full-access']);
const SETTINGS = ['modeId', 'thinkingOptionId', 'features'];
const TITLE_MAX = 60;

const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const clip = (text) => Array.from(text).slice(0, TITLE_MAX).join('').slice(0, TITLE_MAX);
const canonical = (val) => JSON.stringify(val, (_, v) => (isPlainObject(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v));
const isUnset = (f, v) => v === undefined || v === null || (f === 'features' && isPlainObject(v) && Object.keys(v).length === 0);
const profileFeaturesOf = (p) => (!isUnset('features', p?.featureValues) ? p.featureValues : (!isUnset('features', p?.features) ? p.features : undefined));
const isPlaceholderServerId = (v) => typeof v === 'string' && (v.trim() === '' || !/^srv_[A-Za-z0-9]+$/.test(v.trim()) || PLACEHOLDER_SERVER_ID.test(v.trim()));
const output = (fields) => console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...fields } }));
const deny = (reason, reasonCode = 'denied', cwd = null) => {
  emitTelemetry({ event: 'tool_guard', action: 'deny', reasonCode, ...(cwd ? { cwd } : {}) });
  output({ permissionDecision: 'deny', permissionDecisionReason: reason });
};

function foldSettings(input, nested, stripTop = true) {
  const [nextSettings, next] = [nested ? { ...nested } : {}, { ...input }];
  if (!nested) for (const f of SETTINGS) if (f in input) { nextSettings[f] = input[f]; if (stripTop) delete next[f]; }
  return { next, nextSettings };
}
const finalizeSettings = (next, ns) => { if (Object.keys(ns).length) next.settings = ns; else delete next.settings; return next; };

function resolvedRoleProvider(input, profiles, { profileIdOf, profilePair, profileMatchTokens }) {
  const raw = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!raw || raw.includes('/')) return null;
  const [key, mappedId] = [raw.toLowerCase(), profileIdOf(raw.toLowerCase()).toLowerCase()];
  const hits = profiles.filter((p) => {
    if (!profilePair(p)) return false;
    const [pid, pname] = [String(p.id || '').trim().toLowerCase(), String(p.name || '').trim().toLowerCase()];
    const lead = pname ? pname.split(/[\s（(]/)[0].trim() : '';
    return (pid && (pid === key || pid === mappedId)) || (pname && (pname === key || lead === key)) || profileMatchTokens(p, { strict: true }).some((tok) => tok.toLowerCase() === key);
  });
  if (hits.length !== 1) return null;
  const hit = hits[0];
  const { next, nextSettings } = foldSettings(input, isPlainObject(input.settings) ? input.settings : null);
  next.provider = profilePair(hit);
  delete next.model; delete nextSettings.model;
  if (typeof hit.modeId === 'string' && hit.modeId) nextSettings.modeId = hit.modeId;
  if (typeof hit.thinkingOptionId === 'string' && hit.thinkingOptionId) nextSettings.thinkingOptionId = hit.thinkingOptionId;
  else delete nextSettings.thinkingOptionId;
  const hf = profileFeaturesOf(hit);
  if (hf) nextSettings.features = hf;
  else delete nextSettings.features;
  return { updated: finalizeSettings(next, nextSettings), matchedProfile: hit };
}

function resolvedBareProvider(input, profiles, { profilePair }) {
  const provider = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!provider || provider.includes('/')) return null;
  const nested = isPlainObject(input.settings) ? input.settings : null;
  const explicitModel = (typeof input.model === 'string' && input.model.trim()) || (typeof nested?.model === 'string' && nested.model.trim()) || '';
  if (!explicitModel) return null;
  const targetPair = `${provider}/${explicitModel}`;
  const matched = profiles.find((p) => profilePair(p)?.toLowerCase() === targetPair.toLowerCase());
  if (profiles.length > 0 && !matched) return null;
  const { next, nextSettings } = foldSettings(input, nested);
  next.provider = matched ? profilePair(matched) : targetPair;
  delete next.model;
  delete nextSettings.model;
  return finalizeSettings(next, nextSettings);
}

function reconcileProfileMode(input, profiles, pinnedProfile, { profilePair }) {
  const provider = isPlainObject(input) && typeof input.provider === 'string' ? input.provider.trim() : '';
  if (!provider.includes('/')) return null;
  const nested = isPlainObject(input.settings) ? input.settings : null;
  const rawMode = nested ? nested.modeId : input.modeId;
  if (!isUnset('modeId', rawMode) && !(typeof rawMode === 'string' && !rawMode.trim())) return null;
  const matches = pinnedProfile ? [pinnedProfile] : profiles.filter((p) => profilePair(p) === provider);
  const modes = [...new Set(matches.map((p) => p?.modeId).filter((v) => typeof v === 'string' && v.trim()))];
  if (modes.length !== 1) return null;
  const { next, nextSettings } = foldSettings(input, nested);
  nextSettings.modeId = modes[0];
  return finalizeSettings(next, nextSettings);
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

function loadWorkspaces(paseoHomeFn) {
  try { const list = JSON.parse(fs.readFileSync(path.join(paseoHomeFn(), 'projects', 'workspaces.json'), 'utf8')); return Array.isArray(list) ? list : []; } catch { return []; }
}

function isReadOnlyAgentCall(input, prof, { ROLES, profileIdOf }) {
  if (prof?.id) {
    const pid = String(prof.id).trim().toLowerCase();
    if (Object.entries(ROLES).some(([k, m]) => m.isWriter && profileIdOf(k).toLowerCase() === pid)) return false;
    if (Object.entries(ROLES).some(([k, m]) => !m.isWriter && profileIdOf(k).toLowerCase() === pid)) return true;
  }
  const modeId = String(input?.settings?.modeId ?? input?.modeId ?? prof?.modeId ?? '').trim().toLowerCase();
  if (STRICT_READ_ONLY_MODES.has(modeId)) return true;
  if (WRITE_MODES.has(modeId)) return false;
  const title = typeof input?.title === 'string' ? input.title : '';
  return READ_ONLY_AGENT_TITLE_RE.test(title) && !WRITE_AGENT_TITLE_RE.test(title);
}

function isReviewerDispatch(input, rawProvider, prof) {
  const rawKey = typeof rawProvider === 'string' ? rawProvider.trim() : '';
  return prof?.id === 'agent_profile_anchasi' || /^(?:anchasi|agent_profile_anchasi|按察司|审查)$/i.test(rawKey)
    || (String(input?.provider || '').trim().toLowerCase() === 'codex/gpt' && REVIEW_TITLE_RE.test(String(input?.title || '')));
}

function assessWorktreeConcurrency(targetDir, { isWriter, isReviewer, paseoHomeFn, incomingWriteScope = [] }) {
  if (['off', '0', 'false'].includes(String(process.env.PIPELINE_WORKTREE_LOCK ?? '').trim().toLowerCase()) || !targetDir) return null;
  const wtInfo = inspectWorktreeAt(targetDir);
  if (!wtInfo) return null;
  const selfId = String(process.env.PASEO_AGENT_ID || '').trim();
  const active = findActiveWorktreeAgents(wtInfo.wtRoot, { paseoHome: paseoHomeFn() })
    .filter((a) => !a.isOrchestrator && (wtInfo.isLinked || Boolean(a.labels?.['paseo.parent-agent-id']) || a.access === 'reviewer'));
  if (!active.length) return null;
  const [runningReviewer, runningWriters] = [active.find((a) => a.access === 'reviewer'), active.filter((a) => a.access === 'writer')];
  const runningWriter = runningWriters[0] || null;
  const desc = (a) => `${a.id.slice(0, 8)}${a.title ? ` "${a.title.slice(0, 48)}"` : ''}`;
  if (isWriter && runningReviewer) return `[tool-guard] Review agent ${desc(runningReviewer)} is running in ${wtInfo.wtRoot}. Wait for review completion before dispatching a writer.`;
  if (isWriter && runningWriters.length > 0) {
    // ADR-0019: Allow same-worktree concurrency when incoming and ALL non-parent active writers declare disjoint file leases.
    const nonParentWriters = runningWriters.filter((a) => !(selfId && a.id === selfId) && !(selfId && a.labels?.['paseo.parent-agent-id'] === selfId && incomingWriteScope.length === 0));
    if (nonParentWriters.length === 0) return null;
    const allLeased = incomingWriteScope.length > 0 && nonParentWriters.every((a) => Array.isArray(a.writeScope) && a.writeScope.length > 0);
    if (allLeased) {
      const overlap = nonParentWriters.find((a) => a.writeScope.some((s) => incomingWriteScope.some((inc) => pathsOverlap(s, inc))));
      if (!overlap) return null;
      return `[tool-guard] File-lease overlap with active writer ${desc(overlap)} in ${wtInfo.wtRoot}. Choose a disjoint pipeline.lease/writeScope or wait for completion.`;
    }
    const first = nonParentWriters[0];
    return `[tool-guard] Writer agent ${desc(first)} is already running in ${wtInfo.wtRoot}. Declare disjoint labels["pipeline.lease"] (or use \`wave_dispatch\`) for same-worktree concurrency, or wait for completion.`;
  }
  if (isReviewer && runningWriter) return `[tool-guard] Writer agent ${desc(runningWriter)} is still running in ${wtInfo.wtRoot}. Wait for a clean commit before dispatching an independent reviewer.`;
  return null;
}

function loadTranscriptCalls(file, targetToolName) {
  const text = readTranscriptTail(file, 64 * 1024);
  if (!text) return [];
  const [calls, byId] = [[], new Map()];
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const entryTs = Date.parse(entry?.timestamp || 0) || null;
    for (const item of Array.isArray(entry?.message?.content) ? entry.message.content : []) {
      if (item.type === 'tool_use') {
        const rec = { id: item.id || null, name: item.name, input: item.name === targetToolName ? canonical(item.input) : '', rawProvider: item.name === 'mcp__paseo__create_agent' && typeof item.input?.provider === 'string' ? item.input.provider.trim() : '', ts: entryTs, result: undefined, resultText: '' };
        calls.push(rec);
        if (rec.id) byId.set(rec.id, rec);
      } else if (item.type === 'tool_result' && item.tool_use_id) {
        const hit = byId.get(item.tool_use_id);
        if (hit) {
          hit.result = item.is_error === true;
          if (entryTs) hit.resultTs = entryTs;
          if (hit.name === 'mcp__paseo__create_agent') hit.resultText = typeof item.content === 'string' ? item.content.slice(0, 1024) : (Array.isArray(item.content) ? item.content.map((p) => (typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('\n').slice(0, 1024) : '');
        }
      }
    }
  }
  return calls.slice(-32);
}

function applyProviderCircuitBreaker(updated, targetProf, deps) {
  const { ROLES, roleOf, paseoHomeFn, isProviderCoolingDown, resolveHealthyProfileForRole, resolveProfileForRole, readProviderHealth, markProviderUnhealthy, isProviderFaultText, profilePair, transcriptCalls } = deps;
  const [home, now] = [paseoHomeFn(), Date.now()];
  const currentHealth = readProviderHealth({ home });
  for (const c of transcriptCalls || []) {
    if (c.name !== 'mcp__paseo__create_agent' || c.result !== true || !c.rawProvider || !isProviderFaultText(c.resultText)) continue;
    const faultTs = c.resultTs || c.ts;
    if (!faultTs || !Number.isFinite(faultTs)) continue;
    const targetUntil = faultTs + (/(?:Individual\s+quota\s+reached|quota\s+(?:reached|exceeded))/i.test(c.resultText) ? 30 * 60_000 : 5 * 60_000);
    if (targetUntil <= now) continue;
    const failedPair = c.rawProvider.includes('/') ? c.rawProvider : profilePair(resolveProfileForRole(c.rawProvider, { home }));
    if (!failedPair || (currentHealth[failedPair]?.cooldownUntil || 0) >= targetUntil) continue;
    const entry = markProviderUnhealthy(failedPair, { reason: c.resultText.slice(0, 140), cooldownMs: targetUntil - now, home, now });
    if (entry) currentHealth[failedPair] = entry;
  }
  const currentPair = typeof updated?.provider === 'string' && updated.provider.includes('/') ? updated.provider.trim() : '';
  if (!currentPair || !isProviderCoolingDown(currentPair, { home })) return null;
  const roleName = (targetProf ? roleOf(targetProf) : null) || String(updated?.labels?.['pipeline.role'] || '').trim().toLowerCase();
  if (!roleName) return null;
  const healthy = resolveHealthyProfileForRole(roleName, { home, excludePairs: [currentPair] });
  if (!healthy?.profile || !healthy.failedOver || healthy.allCoolingDown || !healthy.pair) return null;
  const { next, nextSettings } = foldSettings(updated, isPlainObject(updated.settings) ? updated.settings : null);
  next.provider = healthy.pair;
  const originalMode = String(nextSettings.modeId ?? next.modeId ?? '').trim().toLowerCase();
  const readOnlyFailover = !ROLES?.[roleName]?.isWriter || STRICT_READ_ONLY_MODES.has(originalMode);
  if (readOnlyFailover) {
    nextSettings.modeId = resolveReadOnlyModeForProvider(healthy.pair, originalMode);
  } else if (typeof healthy.profile.modeId === 'string' && healthy.profile.modeId) {
    nextSettings.modeId = healthy.profile.modeId;
  }
  if (typeof healthy.profile.thinkingOptionId === 'string' && healthy.profile.thinkingOptionId) nextSettings.thinkingOptionId = healthy.profile.thinkingOptionId;
  else delete nextSettings.thinkingOptionId;
  const hf = profileFeaturesOf(healthy.profile);
  if (hf) nextSettings.features = hf; else delete nextSettings.features;
  return { updated: finalizeSettings(next, nextSettings), fromRole: roleName, toRole: healthy.roleUsed, fromPair: currentPair, toPair: healthy.pair };
}

function builtinAgentReviewReason(input) {
  if (!isPlainObject(input)) return null;
  const subHit = /^(?:code-review(?:er)?|contract-review(?:er)?|reviewer|review)$/i.test(String(input.subagent_type || '').trim());
  const descHit = /(?:independent\s+(?:tier\s*2\s*|code\s+|contract\s+)?review(?:er)?|tier\s*2\s*(?:independent\s*)?review|code\s+review(?:er)?|contract\s+review(?:er)?|独立评审|独立审查|异构审查|契约审查|代码审查)/i.test(String(input.description || ''));
  const prompt = String(input.prompt || '');
  const promptHit = /(?:independent\s+(?:tier\s*2\s*|code\s+|contract\s+)?review(?:er)?|独立评审|独立审查|异构审查|tier\s*2\s*reviewer\s*brief)/i.test(prompt) && /(?:\bPASS\b|\bBLOCKED\b|\bverdict\b|只评审|不改代码|read-only)/i.test(prompt);
  if (!subHit && !descHit && !promptHit) return null;
  return 'Do NOT use the built-in Agent tool for independent code/contract review: dispatch external heterogeneous anchasi via mcp__paseo__create_agent (`pipeline-run.mjs brief tier2-review`), or return risk-scan/tier2-verify evidence to the user.';
}

function findRunningReviewForWorktree(wtRoot, stateFile = null) {
  if (!wtRoot) return null;
  const pHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');
  const file = stateFile || process.env.PIPELINE_CONTROL_STATE_FILE || path.join(pHome, 'pipeline-control-state.json');
  const state = readJsonObject(file);
  if (!state?.reviews || typeof state.reviews !== 'object') return null;
  const want = realOr(wtRoot);
  const now = Date.now();
  for (const r of Object.values(state.reviews)) {
    if (!r || r.status !== 'running' || !r.sourceWorktree) continue;
    const age = now - (Number(r.updatedAt || r.createdAt) || 0);
    if (age > 30 * 60_000) continue;
    if (realOr(r.sourceWorktree) === want) return r;
  }
  return null;
}

function findRunningForeignLeasesForWorktree(wtRoot, stateFile = null) {
  if (!wtRoot) return null;
  const pHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');
  const file = stateFile || process.env.PIPELINE_CONTROL_STATE_FILE || path.join(pHome, 'pipeline-control-state.json');
  const state = readJsonObject(file);
  if (!state?.leases || typeof state.leases !== 'object') return null;
  const want = realOr(wtRoot);
  const now = Date.now();
  const running = [];
  for (const l of Object.values(state.leases)) {
    if (!l || l.status !== 'running' || !l.worktree) continue;
    const age = now - (Number(l.updatedAt || l.createdAt) || 0);
    if (age > 60 * 60_000) continue;
    if (realOr(l.worktree) === want) running.push(l);
  }
  if (!running.length) return null;
  const selfId = String(process.env.PASEO_AGENT_ID || '').trim();
  if (selfId && running.some((l) => String(l.agentId || '').trim() === selfId)) return null;
  return running;
}

async function main() {
  const payload = await readStdinJson();
  if (!payload) return;
  const [name, input, hookCwd] = [payload.tool_name, payload.tool_input, typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : null];

  if (WRITE_TOOLS.has(name)) {
    const rawTarget = input?.file_path || input?.notebook_path || '';
    if (!rawTarget) return;
    const wt = inspectWorktreeAt(path.isAbsolute(rawTarget) ? rawTarget : path.resolve(hookCwd || process.cwd(), rawTarget));
    if (!wt) return;
    const violation = evaluateWriteBoundary({ root: wt.wtRoot, rel: wt.rel, gitDir: wt.isLinked ? wt.gitDir : null, callerCwd: hookCwd || '' });
    if (violation) { deny(violation.reason, violation.reasonCode, hookCwd); return; }
    const activeRev = findRunningReviewForWorktree(wt.wtRoot);
    if (activeRev) {
      deny(`[tool-guard] Active slice_review (${String(activeRev.agentId || '').slice(0, 8)} @ ${String(activeRev.sha || '').slice(0, 7)}) is running on ${wt.wtRoot}. Wait for the async verdict callback (or cancel_agent first) before editing on this branch.`, 'review_in_progress_write', hookCwd);
      return;
    }
    if (!isEphemeralScratch(wt.rel)) {
      const foreignLeases = findRunningForeignLeasesForWorktree(wt.wtRoot);
      if (foreignLeases) {
        const desc = foreignLeases.map((l) => `${String(l.slug || 'lease')}(${String(l.agentId || '').slice(0, 8)})`).join(', ');
        deny(`[tool-guard] Active child file-lease(s) [${desc}] are running in ${wt.wtRoot}. Wait for wave completion or dispatch a disjoint \`wave_dispatch\` worker instead of editing the same worktree concurrently.`, 'active_child_lease_parent_write', hookCwd);
        return;
      }
    }
    if (wt.isLinked && payload.session_id) recordSessionActiveWorktree(payload.session_id, wt.wtRoot);
    if (!wt.isLinked && process.env.PIPELINE_ALLOW_PRIMARY_MAIN_EDIT !== '1') {
      const br = readWorktreeBranch(wt.gitDir), relN = String(wt.rel || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const managed = fs.existsSync(path.join(wt.wtRoot, '.paseo', 'harness.json')) || fs.existsSync(path.join(wt.wtRoot, 'openspec', 'config.yaml'));
      if (managed && (br === 'main' || br === 'master') && relN && !/\.(?:md|mdx|txt)$/i.test(relN) && !relN.startsWith('openspec/') && !relN.startsWith('.paseo/') && relN !== 'handoff-progress.md') output({ additionalContext: `[tool-guard] Warning: editing behavioral source on primary \`main\`/\`master\` (${relN}). Prefer \`change_start\` on an isolated \`feat/*\` worktree so outer-gate verification & review are not bypassed.` });
    }
    return;
  }
  if (name === 'Agent') { const r = builtinAgentReviewReason(input); if (r) deny(r, 'builtin_agent_review', hookCwd); return; }
  if (name === 'Bash' && typeof input?.command === 'string') {
    if (isBusyWaitPolling(input.command)) return deny('Do not busy-wait with shell sleep/pgrep loops: Paseo delivers child completion callbacks when you end your turn.', 'busy_wait_polling', hookCwd);
    const humanAcceptBlock = assessAiHumanAccept(input.command);
    if (humanAcceptBlock) return deny(humanAcceptBlock.reason, humanAcceptBlock.reasonCode, hookCwd);
    const selfPassBlock = assessSelfSignedReviewPass(input.command, hookCwd);
    if (selfPassBlock) return deny(selfPassBlock.reason, selfPassBlock.reasonCode, hookCwd);
    const bashEscape = assessBashWriteEscape(input.command, hookCwd);
    if (bashEscape) return deny(bashEscape.reason, bashEscape.reasonCode, hookCwd);
    const mergeBypass = assessSliceMergeBypass(input.command, hookCwd);
    if (mergeBypass) return deny(mergeBypass.reason, mergeBypass.reasonCode, hookCwd);
    const dirtyBase = assessDirtyFeatureBranchOff(input.command, hookCwd);
    if (dirtyBase) return deny(dirtyBase.reason, dirtyBase.reasonCode, hookCwd);
    if (/\bgit\b[^\n;&|]*\bcommit\b/.test(input.command)) {
      let curDir = hookCwd || process.cwd();
      for (const seg of input.command.split(/(?:&&|\|\||[;\n])/)) {
        const cdSeg = seg.match(/^\s*cd\s+("[^"]+"|'[^']+'|\S+)/);
        if (cdSeg) {
          const nextDir = cdSeg[1].replace(/^['"]|['"]$/g, '');
          curDir = path.isAbsolute(nextDir) ? nextDir : path.resolve(curDir, nextDir);
        }
        if (!/\bgit\b[^\n;&|]*\bcommit\b/.test(seg)) continue;
        const gitCMatch = seg.match(/\bgit\s+(?:[^\n;&|]*?\s)?-C\s+("[^"]+"|'[^']+'|\S+)(?=[^\n;&|]*\bcommit\b)/);
        const targetDir = gitCMatch ? path.resolve(curDir, gitCMatch[1].replace(/^['"]|['"]$/g, '')) : curDir;
        const commitWt = targetDir ? inspectWorktreeAt(targetDir) : null;
        const activeRev = commitWt ? findRunningReviewForWorktree(commitWt.wtRoot) : null;
        if (activeRev) {
          return deny(`[tool-guard] Active slice_review (${String(activeRev.agentId || '').slice(0, 8)} @ ${String(activeRev.sha || '').slice(0, 7)}) is running on ${commitWt.wtRoot}. Wait for the async verdict callback (or cancel_agent first) before committing on this branch.`, 'review_in_progress_commit', hookCwd);
        }
      }
    }
    return;
  }
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return;

  let [updated, changed, rewriteCode, extraContext, transcriptCalls] = [input, false, null, null, null];
  const getTranscriptCalls = () => (transcriptCalls ??= loadTranscriptCalls(payload.transcript_path, name));
  const apply = (next, code = null) => { if (next) { updated = next; changed = true; if (code && !rewriteCode) rewriteCode = code; } };

  if (name.startsWith('mcp__paseo__')) {
    const [paseoMod, rolesMod] = await Promise.all([import('../lib/paseo.mjs'), import('../lib/roles.mjs')]);
    const { paseoHome, loadProfiles, profilePair, profileMatchTokens, isProviderCoolingDown, resolveHealthyProfileForRole, resolveProfileForRole, readProviderHealth, markProviderUnhealthy, isProviderFaultText } = paseoMod;
    const { ROLES, ROLE_NAMES, profileIdOf } = rolesMod;
    if (isPlainObject(updated)) {
      if (isPlaceholderServerId(updated.serverId)) { const n = { ...updated }; delete n.serverId; apply(n, 'placeholder_server_id'); }
      if (name === 'mcp__paseo__create_workspace' && (typeof updated.mode !== 'string' || updated.mode.trim().toLowerCase() === 'branch-off') && BRANCH_OFF_EXTRAS.some((f) => f in updated)) {
        const n = { ...updated }; for (const f of BRANCH_OFF_EXTRAS) delete n[f]; apply(n, 'sanitize_paseo');
      }
    }
    if (isPlainObject(updated) && name === 'mcp__paseo__create_agent') {
      if (updated.run_in_background === false) return deny('mcp__paseo__create_agent has no synchronous mode (`run_in_background: false`). Omit it; Paseo agents always run asynchronously.', 'agent_only_create_param', hookCwd);
      const badParams = ['subagent_type', 'isolation'].filter((k) => k in updated);
      if (badParams.length) return deny(`mcp__paseo__create_agent does not accept Agent-tool parameter(s): ${badParams.join(', ')}.`, 'agent_only_create_param', hookCwd);
      const profiles = loadProfiles();
      const roleOf = (p) => ROLE_NAMES.find((r) => profileIdOf(r).toLowerCase() === String(p?.id ?? '').trim().toLowerCase());
      let pinnedProfile = null;
      const roleMatch = resolvedRoleProvider(updated, profiles, { profileIdOf, profilePair, profileMatchTokens });
      if (roleMatch) { updated = roleMatch.updated; pinnedProfile = roleMatch.matchedProfile; changed = true; rewriteCode ??= 'role_late_bind'; }
      apply(resolvedBareProvider(updated, profiles, { profilePair }), 'bare_provider_resolved');
      if (typeof updated.provider === 'string' && updated.provider.trim() && !updated.provider.includes('/')) {
        return deny(`create_agent provider must be a role name or "<provider>/<model>", not "${updated.provider}".`, 'bare_provider', hookCwd);
      }
      apply(reconcileProfileMode(updated, profiles, pinnedProfile, { profilePair }), 'settings_reconciled');
      apply(sanitizedCreateAgent(updated), 'sanitize_paseo');

      const cwdWtInfo = hookCwd ? inspectWorktreeAt(hookCwd) : null;
      const cwdBranch = cwdWtInfo ? readWorktreeBranch(cwdWtInfo.gitDir) : null;
      const cwdGuard = cwdWtInfo?.isLinked ? readEffectiveTaskGuard(cwdWtInfo.gitDir) : null;
      const spawnedWorker = Boolean(cwdWtInfo && isSpawnedWorkerMeta(findPaseoAgentMeta([hookCwd, cwdWtInfo.wtRoot, cwdWtInfo.isLinked ? primaryRootFromGitDir(cwdWtInfo.gitDir) : null], { paseoHome: paseoHome() })))
        || Boolean(hookCwd && !cwdWtInfo && isSpawnedWorkerMeta(findPaseoAgentMeta([hookCwd], { paseoHome: paseoHome() })));
      if ((cwdWtInfo?.isLinked && TASK_BRANCH_RE.test(cwdBranch || '')) || cwdGuard?.sharedWorktree === true || spawnedWorker) {
        return deny('Slice/task/lease workers must never spawn nested child agents. Commit verified work (or finish leased edits) and end turn to return control to parent.', 'worker_nested_dispatch', hookCwd);
      }

      const targetProf = pinnedProfile || profiles.find((p) => profilePair(p) === updated.provider) || null;
      const cb = applyProviderCircuitBreaker(updated, targetProf, { ROLES, roleOf, paseoHomeFn: paseoHome, isProviderCoolingDown, resolveHealthyProfileForRole, resolveProfileForRole, readProviderHealth, markProviderUnhealthy, isProviderFaultText, profilePair, transcriptCalls: getTranscriptCalls() });
      if (cb) { apply(cb.updated, 'provider_failover'); extraContext = `[tool-guard] Provider ${cb.fromPair} is in cooldown; failed over ${cb.fromRole} -> ${cb.toRole} (${cb.toPair}).`; }
      if ((/^\[(?:Pipeline|Slice)\]/i.test(String(updated.title || '').trim()) || updated.labels?.['pipeline.slice']) && updated.notifyOnFinish === false) {
        apply({ ...updated, notifyOnFinish: true }, 'notify_enforced');
        extraContext = [extraContext, '[tool-guard] Enforced notifyOnFinish: true for tracked Slice dispatch.'].filter(Boolean).join('\n');
      }

      const workspaces = loadWorkspaces(paseoHome);
      const callIsReadOnly = isReadOnlyAgentCall(updated, targetProf, { ROLES, profileIdOf });
      const callIsReviewer = isReviewerDispatch(updated, input?.provider, targetProf);
      if (cwdWtInfo?.isLinked && !(typeof updated.workspaceId === 'string' && updated.workspaceId.trim())) {
        const want = realOr(cwdWtInfo.wtRoot);
        const matchWs = workspaces.filter((ws) => ws && !ws.archivedAt && typeof ws.workspaceId === 'string' && ws.workspaceId.trim() && [ws.cwd, ws.worktreeRoot].some((p) => typeof p === 'string' && p && realOr(p) === want))
          .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
        if (matchWs) apply({ ...updated, workspaceId: matchWs.workspaceId.trim() }, 'workspace_id_injected');
        else if (!callIsReadOnly) return deny(`Running inside linked worktree (${cwdWtInfo.wtRoot}), but create_agent omitted workspaceId. Call create_workspace({ path: "${cwdWtInfo.wtRoot}", isolation: "local" }) first.`, 'worktree_missing_workspace_id', hookCwd);
      }
      const wsId = typeof updated.workspaceId === 'string' ? updated.workspaceId.trim() : '';
      const wsHit = wsId ? workspaces.find((w) => w?.workspaceId === wsId) : null;
      const targetDir = wsHit && (wsHit.worktreeRoot || wsHit.cwd) ? realOr(wsHit.worktreeRoot || wsHit.cwd) : (hookCwd ? realOr(hookCwd) : null);
      const incomingWriteScope = parseLeaseScope(updated.labels?.['pipeline.lease']);
      const conflict = assessWorktreeConcurrency(targetDir, { isWriter: !callIsReadOnly, isReviewer: callIsReviewer, paseoHomeFn: paseoHome, incomingWriteScope });
      if (conflict) return deny(conflict, 'worktree_concurrency_conflict', hookCwd);
      if (callIsReviewer && targetDir) {
        const revWt = inspectWorktreeAt(targetDir);
        if (revWt) {
          const { activeBlockedStateInfo, canAllowNextReviewRound, REVIEW_BUDGET_CONVERGED_HARD_CAP } = await import('../lib/review-record.mjs');
          const revGuard = revWt.isLinked ? readTaskGuard(revWt.gitDir) : null;
          const isSnapshot = Boolean(revGuard?.taskId?.startsWith('review:') && revGuard.reviewBranch);
          const revBranch = isSnapshot ? revGuard.reviewBranch : readWorktreeBranch(revWt.gitDir);
          const gitDirs = [revWt.commonDir, revWt.gitDir];
          const blockedState = activeBlockedStateInfo({ cwd: revWt.wtRoot, mode: 'tier2', branch: revBranch, gitDirs });
          const roundCheck = canAllowNextReviewRound(blockedState, {
            sha: isSnapshot ? revGuard?.reviewSha : null,
            extraRound: isSnapshot && revGuard?.extraRound === true,
          });
          if (!roundCheck.allowed) {
            return deny(
              blockedState.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP
                ? `[tool-guard] Tier 2 review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached on ${revBranch || 'detached'} (${blockedState.count} recorded BLOCKED verdicts). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason), or (B) Abort/re-scope.`
                : `[tool-guard] Tier 2 review budget exhausted on ${revBranch || 'detached'} (${blockedState.count} recorded BLOCKED verdicts; not strictly converging to 0 P0 and <=1 P1). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason), (B) +1 extra review round on a new repair SHA (--extra-round), or (C) Abort.`,
              'review_budget_exceeded',
              hookCwd,
            );
          }
        }
      }
    }
  }

  const calls = getTranscriptCalls();
  if (name === 'mcp__paseo__get_agent_status' && isPlainObject(input) && typeof input.agentId === 'string' && input.agentId.trim()) {
    const targetCanon = canonical(input);
    const tail4 = calls.slice(-4);
    if (tail4.length >= 4 && tail4.every((c) => c.name === 'mcp__paseo__get_agent_status' && c.input === targetCanon && c.result !== true)) {
      return deny(`Avoid polling get_agent_status in a loop (${tail4.length}+ consecutive calls for ${input.agentId.slice(0, 8)}). End your turn so Paseo delivers the completion callback, or use plugin \`slice_review\` for 1-hop async reviews.`, 'status_poll_throttle', hookCwd);
    }
  }
  const candidates = new Set([canonical(input), ...(changed ? [canonical(updated)] : [])]);
  if (calls.length >= 3 && calls.slice(-3).every((c) => c.name === name && candidates.has(c.input) && c.result === true)) {
    return deny('This exact tool call failed 3 times. Read the error text and change the failing field before retrying.', 'repeated_mcp_error', hookCwd);
  }
  if (changed) {
    emitTelemetry({ event: 'tool_guard', action: 'rewrite', reasonCode: rewriteCode || 'sanitize_paseo', ...(hookCwd ? { cwd: hookCwd } : {}) });
    output({ permissionDecision: 'allow', updatedInput: updated, ...(extraContext ? { additionalContext: extraContext } : {}) });
  } else if (extraContext) output({ additionalContext: extraContext });
}

try { await main(); } catch {}
