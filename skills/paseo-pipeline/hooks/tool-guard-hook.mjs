#!/usr/bin/env node
// Unified PreToolUse local edge guard (Claude Code):
// 1) Write/Edit scope & read-only role lock
// 2) Bash write-escape, busy-wait, and large file dump block
// 3) Agent built-in independent review block
// 4) Paseo MCP edge sanitization, role late-binding, nested-worker pre-check & retry loop guard
// Cross-provider concurrency, 1+1 review budget & circuit-breaker failover live in plugin `paseo-pipeline-control`.
import fs from 'node:fs';
import path from 'node:path';
import {
  realOr, readStdinJson, readTranscriptTail, inspectWorktreeAt, readWorktreeBranch,
  primaryRootFromGitDir, findPaseoAgentMeta, isSpawnedWorkerMeta,
  evaluateWriteBoundary, emitTelemetry, TASK_BRANCH_RE, READ_ONLY_AGENT_TITLE_RE, WRITE_AGENT_TITLE_RE,
} from '../lib/hook-core.mjs';
import { assessBashWriteEscape, assessBashFileRead, isBusyWaitPolling } from '../lib/bash-guard.mjs';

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
  const next = { ...input, provider: matched ? profilePair(matched) : targetPair };
  delete next.model;
  if (nested && 'model' in nested) { const ns = { ...nested }; delete ns.model; finalizeSettings(next, ns); }
  return next;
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

function loadTranscriptCalls(file, targetToolName) {
  const text = readTranscriptTail(file, 64 * 1024);
  if (!text) return [];
  const [calls, byId] = [[], new Map()];
  for (const line of text.split('\n')) {
    if (!line.includes('"tool_use"') && !line.includes('"tool_result"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    for (const item of Array.isArray(entry?.message?.content) ? entry.message.content : []) {
      if (item.type === 'tool_use') {
        const rec = { id: item.id || null, name: item.name, input: item.name === targetToolName ? canonical(item.input) : '', result: undefined };
        calls.push(rec);
        if (rec.id) byId.set(rec.id, rec);
      } else if (item.type === 'tool_result' && item.tool_use_id) {
        const hit = byId.get(item.tool_use_id);
        if (hit) hit.result = item.is_error === true;
      }
    }
  }
  return calls.slice(-32);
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
    if (violation) deny(violation.reason, violation.reasonCode, hookCwd);
    return;
  }
  if (name === 'Agent') { const r = builtinAgentReviewReason(input); if (r) deny(r, 'builtin_agent_review', hookCwd); return; }
  if (name === 'Bash' && typeof input?.command === 'string') {
    if (isBusyWaitPolling(input.command)) return deny('Do not busy-wait with shell sleep/pgrep loops: Paseo delivers child completion callbacks when you end your turn.', 'busy_wait_polling', hookCwd);
    const bashEscape = assessBashWriteEscape(input.command, hookCwd);
    if (bashEscape) return deny(bashEscape.reason, bashEscape.reasonCode, hookCwd);
    const bashRead = assessBashFileRead(input.command, hookCwd);
    if (bashRead) return deny(bashRead.reason, bashRead.reasonCode, hookCwd);
    return;
  }
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return;

  let [updated, changed, rewriteCode, extraContext, transcriptCalls] = [input, false, null, null, null];
  const getTranscriptCalls = () => (transcriptCalls ??= loadTranscriptCalls(payload.transcript_path, name));
  const apply = (next, code = null) => { if (next) { updated = next; changed = true; if (code && !rewriteCode) rewriteCode = code; } };

  if (name.startsWith('mcp__paseo__')) {
    const [paseoMod, rolesMod] = await Promise.all([import('../lib/paseo.mjs'), import('../lib/roles.mjs')]);
    const { paseoHome, loadProfiles, profilePair, profileMatchTokens } = paseoMod;
    const { ROLES, profileIdOf } = rolesMod;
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
      const spawnedWorker = Boolean(cwdWtInfo && isSpawnedWorkerMeta(findPaseoAgentMeta([hookCwd, cwdWtInfo.wtRoot, cwdWtInfo.isLinked ? primaryRootFromGitDir(cwdWtInfo.gitDir) : null], { paseoHome: paseoHome() })))
        || Boolean(hookCwd && !cwdWtInfo && isSpawnedWorkerMeta(findPaseoAgentMeta([hookCwd], { paseoHome: paseoHome() })));
      if ((cwdWtInfo?.isLinked && TASK_BRANCH_RE.test(cwdBranch || '')) || spawnedWorker) {
        return deny('Slice/task workers must never spawn nested child agents. Commit verified work and end turn to return control to parent.', 'worker_nested_dispatch', hookCwd);
      }

      const targetProf = pinnedProfile || profiles.find((p) => profilePair(p) === updated.provider) || null;
      if ((/^\[(?:Pipeline|Slice)\]/i.test(String(updated.title || '').trim()) || updated.labels?.['pipeline.slice']) && updated.notifyOnFinish === false) {
        apply({ ...updated, notifyOnFinish: true }, 'notify_enforced');
        extraContext = [extraContext, '[tool-guard] Enforced notifyOnFinish: true for tracked Slice dispatch.'].filter(Boolean).join('\n');
      }

      const workspaces = loadWorkspaces(paseoHome);
      const callIsReadOnly = isReadOnlyAgentCall(updated, targetProf, { ROLES, profileIdOf });
      if (cwdWtInfo?.isLinked && !(typeof updated.workspaceId === 'string' && updated.workspaceId.trim())) {
        const want = realOr(cwdWtInfo.wtRoot);
        const matchWs = workspaces.filter((ws) => ws && !ws.archivedAt && typeof ws.workspaceId === 'string' && ws.workspaceId.trim() && [ws.cwd, ws.worktreeRoot].some((p) => typeof p === 'string' && p && realOr(p) === want))
          .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')))[0];
        if (matchWs) apply({ ...updated, workspaceId: matchWs.workspaceId.trim() }, 'workspace_id_injected');
        else if (!callIsReadOnly) return deny(`Running inside linked worktree (${cwdWtInfo.wtRoot}), but create_agent omitted workspaceId. Call create_workspace({ path: "${cwdWtInfo.wtRoot}", isolation: "local" }) first.`, 'worktree_missing_workspace_id', hookCwd);
      }
    }
  }

  const calls = getTranscriptCalls();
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
