#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  realOr,
  isPathWithinScopes as isPathWithinScopesInline,
  inspectWorktreeAt,
  primaryRootFromGitDir,
  encodePaseoDir,
  readJsonObject,
  findPaseoAgentMeta,
  detectPipelineAgentRole,
  withDirLock,
} from '../lib/hook-core.mjs';

function stripQuotedArgs(cmd) {
  let out = '';
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
        i += 1;
        continue;
      }
      if (ch === q) q = null;
      out += ' ';
    } else if (ch === "'" || ch === '"') {
      q = ch;
      out += ch;
    } else out += ch;
  }
  return out;
}

function findBashGuardState(hookCwd) {
  const info = hookCwd ? inspectWorktreeAt(hookCwd) : null;
  const guard = info?.isLinked && info.gitDir
    ? readJsonObject(path.join(info.gitDir, 'paseo-task-guard.json'))
    : null;
  const gitInfo = info ? { wtRoot: info.wtRoot, gitDir: info.gitDir, guard } : null;
  const agentRole = detectPipelineAgentRole([hookCwd, gitInfo?.wtRoot]);
  const roRole = agentRole === 'anchasi' || agentRole === 'chanpin' ? agentRole : null;
  return { gitInfo, guard, roRole, agentRole };
}

const DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b|checkout\s+--|restore\b)/;
const WORKER_DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b)))/;

function assessBashWriteEscape(command, hookCwd) {
  const unquoted = stripQuotedArgs(command);
  const hasRedir = /(?:^|[^0-9&])>{1,2}\s*(?!\/dev\/null\b|&\d)/.test(unquoted);
  const mutCmdRe = /(?:^|[;&|(\s])(?:sed\s+-[^\s]*i\b|perl\s+-[^\s]*i\b|tee\b|rm\b|mv\b|cp\b|truncate\b|patch\b|git\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|commit\b|add\b|apply\b|checkout\s+--|restore\b))/;
  if (!hasRedir && !mutCmdRe.test(unquoted)) return null;

  const { gitInfo, guard, roRole, agentRole } = findBashGuardState(hookCwd);
  if (!roRole && agentRole !== 'hanlin' && !guard) return null;

  const wtRoot = gitInfo?.wtRoot;
  const tmpBases = new Set([realOr(os.tmpdir()), '/tmp', '/private/tmp']);
  const isEphemeralTarget = (p) => {
    if (!p || p.startsWith('$') || p.startsWith('&') || p === '/dev/null') return true;
    if (!path.isAbsolute(p)) return false;
    const abs = realOr(p);
    if (wtRoot && (abs === wtRoot || abs.startsWith(`${wtRoot}${path.sep}`))) return false;
    return [...tmpBases].some((b) => abs === b || abs.startsWith(`${b}${path.sep}`));
  };

  if (guard?.readOnly === true || roRole) {
    const redirTargets = [...command.matchAll(/(?:^|[^0-9&])>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g)]
      .map((m) => (m[1] ?? m[2] ?? m[3] ?? '').trim());
    const hasMutCmd = mutCmdRe.test(unquoted);
    if (hasMutCmd || redirTargets.some((t) => !isEphemeralTarget(t))) {
      return {
        reasonCode: 'readonly_role_bash_write',
        reason: `[tool-guard] Read-only role (${roRole || guard?.role || 'observer'}) cannot run mutating shell commands or file redirections.`,
      };
    }
    return null;
  }

  if (agentRole === 'hanlin' && (DESTRUCTIVE_GIT_RE.test(unquoted)
    || /(?:^|[;&|(\s])(?:perl\s+-[^\s]*i\b|truncate\b|patch\b)/.test(unquoted))) {
    return {
      reasonCode: 'hanlin_outside_openspec',
      reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; mutating command blocked.',
    };
  }
  if (guard && WORKER_DESTRUCTIVE_GIT_RE.test(unquoted)) {
    return {
      reasonCode: 'task_destructive_git',
      reason: `[tool-guard] Guarded task worker (${guard.taskId || 'task'}) cannot run destructive git push/reset/clean.`,
    };
  }

  const writeTargets = [];
  const collect = (re, groupOffset = 1) => {
    for (const m of command.matchAll(re)) {
      const val = (m[groupOffset] ?? m[groupOffset + 1] ?? m[groupOffset + 2] ?? '').trim();
      if (val && !val.startsWith('-')) writeTargets.push(val);
    }
  };
  const tokenizePathArgs = (argText) => {
    const tokens = [];
    let afterDoubleDash = false;
    for (const m of String(argText || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      const tok = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (!tok) continue;
      if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && tok.startsWith('-')) continue;
      tokens.push(tok);
    }
    return tokens;
  };
  const collectSedTargets = (argText) => {
    const positionals = [];
    let hasScriptFlag = false;
    let expectFlagVal = false;
    let afterDoubleDash = false;
    for (const m of String(argText || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      const rawTok = m[1] ?? m[2] ?? m[3] ?? '';
      const tok = rawTok.trim();
      if (expectFlagVal) { expectFlagVal = false; continue; }
      if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && tok.startsWith('-')) {
        if (tok === '-e' || tok === '-f') { expectFlagVal = true; hasScriptFlag = true; }
        else if (/^-[^-]*[ef].+/.test(tok)) { hasScriptFlag = true; }
        continue;
      }
      if (!tok) continue;
      positionals.push(tok);
    }
    return hasScriptFlag ? positionals : positionals.slice(1);
  };
  const splitShellSegments = (cmd) => {
    const segs = [];
    let cur = '';
    let q = null;
    for (let i = 0; i < cmd.length; i += 1) {
      const ch = cmd[i];
      if (q) {
        cur += ch;
        if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
          i += 1;
          cur += cmd[i];
        } else if (ch === q) {
          q = null;
        }
        continue;
      }
      if (ch === '\\' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1];
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        cur += ch;
        continue;
      }
      if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') {
        if (cur.trim()) segs.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) segs.push(cur);
    return segs;
  };
  const failClosedUnparsed = () => {
    if (agentRole === 'hanlin') {
      return {
        reasonCode: 'hanlin_outside_openspec',
        reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; unparsed mutating command blocked.',
      };
    }
    if (guard && Array.isArray(guard.scopes) && guard.scopes.length > 0) {
      return {
        reasonCode: 'task_bash_scope_escape',
        reason: `[tool-guard] Unparsed mutating shell command blocked under ${guard.taskId || 'task'} Write scope guard.`,
      };
    }
    return null;
  };
  collect(/(?:^|[^0-9&])>{1,2}\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|()]+))/g);
  for (const seg of splitShellSegments(command)) {
    const unqSeg = stripQuotedArgs(seg);
    let segHasMutOp = false;
    let segTargetsCount = 0;
    const addSegTargets = (targets) => {
      for (const t of targets) {
        writeTargets.push(t);
        segTargetsCount += 1;
      }
    };
    const sedM = /\bsed\s+-[^\s]*i\b/.test(unqSeg) ? seg.match(/(?:^|\s)sed\s+(.+?)\s*$/) : null;
    if (sedM) {
      segHasMutOp = true;
      addSegTargets(collectSedTargets(sedM[1]));
    }
    const rmM = /(?:^|\s)rm\b/.test(unqSeg) ? seg.match(/(?:^|\s)rm\s+(.+?)\s*$/) : null;
    if (rmM) {
      segHasMutOp = true;
      addSegTargets(tokenizePathArgs(rmM[1]));
    }
    const teeM = /(?:^|\s)tee\b/.test(unqSeg) ? seg.match(/(?:^|\s)tee\s+(.+?)\s*$/) : null;
    if (teeM) {
      segHasMutOp = true;
      addSegTargets(tokenizePathArgs(teeM[1]));
    }
    const mvM = /(?:^|\s)mv\b/.test(unqSeg) ? seg.match(/(?:^|\s)mv\s+(.+?)\s*$/) : null;
    if (mvM) {
      segHasMutOp = true;
      addSegTargets(tokenizePathArgs(mvM[1]));
    }
    const cpM = /(?:^|\s)cp\b/.test(unqSeg) ? seg.match(/(?:^|\s)cp\s+(.+?)\s*$/) : null;
    if (cpM) {
      segHasMutOp = true;
      const cpArgs = tokenizePathArgs(cpM[1]);
      if (cpArgs.length) {
        const hasT = /(?:^|\s)-[a-zA-Z]*t\b/.test(cpM[1]);
        addSegTargets([hasT ? cpArgs[0] : cpArgs[cpArgs.length - 1]]);
      }
    }
    if (segHasMutOp && segTargetsCount === 0) {
      const blocked = failClosedUnparsed();
      if (blocked) return blocked;
    }
  }

  if (!wtRoot) return null;
  for (const raw of writeTargets) {
    if (isEphemeralTarget(raw)) continue;
    const abs = path.isAbsolute(raw) ? realOr(raw) : realOr(path.resolve(hookCwd || wtRoot, raw));
    const rel = path.relative(wtRoot, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      if (agentRole === 'hanlin') {
        return {
          reasonCode: 'hanlin_outside_openspec',
          reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; shell write outside worktree blocked: ${raw}`,
        };
      }
      if (guard && Array.isArray(guard.scopes) && guard.scopes.length > 0) {
        return {
          reasonCode: 'task_bash_scope_escape',
          reason: `[tool-guard] Shell write to ${raw} escapes ${guard.taskId || 'task'} worktree/Write scope`,
        };
      }
      continue;
    }
    if (agentRole === 'hanlin' && rel !== 'openspec' && !rel.startsWith('openspec/')) {
      return {
        reasonCode: 'hanlin_outside_openspec',
        reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; shell write blocked: ${rel}`,
      };
    }
    if (!guard) continue;
    if (Array.isArray(guard.immutablePaths) && guard.immutablePaths.includes(rel)) {
      return { reasonCode: 'ceshi_red_immutable', reason: `[tool-guard] Shell write blocked on immutable ceshi Red test path: ${rel}` };
    }
    if (guard.change && (rel === `openspec/changes/${guard.change}` || rel.startsWith(`openspec/changes/${guard.change}/`))) {
      return { reasonCode: 'frozen_contract_edit', reason: `[tool-guard] Shell write blocked on frozen OpenSpec contract: ${rel}` };
    }
    if (rel !== 'handoff-progress.md' && Array.isArray(guard.scopes) && guard.scopes.length > 0 && !isPathWithinScopesInline(rel, guard.scopes)) {
      return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to ${rel} escapes ${guard.taskId || 'task'} frozen Write scope (${guard.scopes.join(', ')})` };
    }
  }
  return null;
}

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

/** Pick a unique matching profile from title first, then the first two non-empty prompt lines. */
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

/** Resolve a role name, Chinese alias, or profile ID into its live provider/model and settings. */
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

/** Rewrite a bare provider only when model is explicit or one profile matches title/intro unambiguously. */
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

function bareProviderReason(input, profiles, profilePair) {
  const provider = typeof input?.provider === 'string' ? input.provider.trim() : '';
  if (!provider || provider.includes('/')) return null;
  const pairs = profiles.map((p) => profilePair(p) && `${String(p.name ?? p.id).split(/\s/)[0]}=${profilePair(p)}`).filter(Boolean);
  return `create_agent provider must be a role name or "<profile.provider>/<profile.model>", not "${provider}".`
    + (pairs.length ? ` Current profiles: ${pairs.join(', ')}.` : '');
}
const SETTINGS = ['modeId', 'thinkingOptionId', 'features'];
function findLocalWorkspaceIdForDir(paseoHomeFn, targetDir, realOrResolved) {
  if (!targetDir) return null;
  let list;
  try {
    list = JSON.parse(fs.readFileSync(path.join(paseoHomeFn(), 'projects', 'workspaces.json'), 'utf8'));
  } catch { return null; }
  if (!Array.isArray(list)) return null;
  const want = realOrResolved(targetDir);
  const matches = list.filter((ws) => {
    if (!ws || ws.archivedAt || typeof ws.workspaceId !== 'string' || !ws.workspaceId.trim()) return false;
    return [ws.cwd, ws.worktreeRoot].some((p) => typeof p === 'string' && p && realOrResolved(p) === want);
  }).sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return matches[0]?.workspaceId?.trim() || null;
}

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

/** The planner and merge gate find pipeline agents by this label; an unlabelled one is invisible and gets re-dispatched. */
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
/** Fill pipeline.change only when exactly one live change is named by the title (its last token, per DISPATCH) or, failing that, by `openspec/changes/<name>` paths in the prompt. */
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
const WRITE_TITLE_RE = /(?:^|\b)(?:handoff|implement|fix|refactor|migrate|feat|patch)(?:\b|$)|工部|高工|将作|翰林/i;
/** True when create_agent dispatches a read-only observer rather than a workspace writer; ROLES overrides provider-specific modeId names. */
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
function isSpawnedPipelineWorker(cwd, paseoHome) {
  if (typeof cwd !== 'string' || !cwd.trim()) return false;
  const meta = findPaseoAgentMeta([cwd], { paseoHome: paseoHome() });
  if (!meta) return false;
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const title = typeof meta.title === 'string' ? meta.title : '';
  const isPipelineChild = Boolean(labels['paseo.parent-agent-id']) && (Boolean(labels['pipeline.change']) || /^\[Pipeline\]/i.test(title));
  return isPipelineChild && !/\bshangshu\b|尚书/i.test(title);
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

function primaryRootForWorktree(cwd, repoContext, commonGitDir, realOrResolved) {
  if (typeof cwd !== 'string' || !cwd) return null;
  const ctx = repoContext(cwd);
  if (!ctx || ctx.isPrimary) return null;
  const commonRaw = commonGitDir(ctx.root);
  if (!commonRaw) return null;
  const commonAbs = realOrResolved(commonRaw);
  if (path.basename(commonAbs) !== '.git') return null;
  const primaryRoot = path.dirname(commonAbs);
  return primaryRoot === ctx.root ? null : { ctx, primaryRoot };
}

function targetsPrimary(cwd, ctx, primaryRoot, command, regex, { realOrResolved, isInsideDir }, skipDash = false) {
  for (const match of command.matchAll(regex)) {
    const rawTarget = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!rawTarget || rawTarget.startsWith('$') || (skipDash && rawTarget === '-')) continue;
    let expandedTarget = rawTarget;
    if (rawTarget === '~' || rawTarget.startsWith('~/')) {
      expandedTarget = rawTarget === '~' ? os.homedir() : path.join(os.homedir(), rawTarget.slice(2));
    } else if (rawTarget.startsWith('~')) {
      continue;
    }
    const resolved = realOrResolved(path.isAbsolute(expandedTarget) ? expandedTarget : path.resolve(cwd, expandedTarget));
    if (isInsideDir(primaryRoot, resolved) && !isInsideDir(ctx.root, resolved)) return true;
  }
  return false;
}

const READ_ONLY_GIT_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'merge-base', 'ls-files', 'cat-file',
  'for-each-ref', 'describe', 'shortlog', 'blame', 'grep', 'ls-tree', 'rev-list', 'name-rev', 'symbolic-ref',
]);

function isMutatingPrimaryGitC(command) {
  for (const match of command.matchAll(/(?:^|[;&|(\s])git\s+(?:[^\n;&|]*?\s)?-C\s+(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)\s+([^\s;&|()]+)(?:\s+([^\n;&|()]+))?/g)) {
    const sub = (match[1] || '').trim().toLowerCase();
    const rest = (match[2] || '').trim();
    if (READ_ONLY_GIT_SUBCMDS.has(sub)) continue;
    if (sub === 'worktree' && /^list(?:\s|$)/i.test(rest)) continue;
    if (sub === 'branch' && (!rest || /^-(?:-list|-show-current|[alrv]+)(?:\s|$)/i.test(rest)) && !/-[dDmMcC]\b/.test(rest)) continue;
    return true;
  }
  return false;
}

function shouldEmitCdPrimaryWarning(sessionId, wtRoot, isMutating) {
  if (isMutating || typeof sessionId !== 'string' || !sessionId.trim()) return true;
  const key = crypto.createHash('sha1').update(`${sessionId}\0${wtRoot}`).digest('hex').slice(0, 12);
  const statePath = path.join(cacheDir(), `tg-cd-${key}.json`);
  if (fs.existsSync(statePath)) return false;
  try {
    fs.mkdirSync(cacheDir(), { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ sessionId, wtRoot, ts: Date.now() }));
  } catch {}
  return true;
}

const REVIEW_BUDGET_WINDOW_MS = 2 * 60 * 60 * 1000;
const RAPID_FAIL_MS = 90 * 1000;
const RAPID_FAIL_LOOKBACK_MS = 15 * 60 * 1000;

function isReviewerDispatch(input, rawProvider, pinnedProfile, profiles, deps) {
  const prof = resolveTargetProfile(input, pinnedProfile, profiles, deps);
  const rawKey = typeof rawProvider === 'string' ? rawProvider.trim() : '';
  const title = typeof input?.title === 'string' ? input.title : '';
  if (prof?.id === 'agent_profile_anchasi' || /^(?:anchasi|agent_profile_anchasi|按察司|审查)$/i.test(rawKey)) return true;
  const prov = typeof input?.provider === 'string' ? input.provider.trim().toLowerCase() : '';
  return prov === 'codex/gpt' && /(?:review|audit|tier2|r0|final|审查|评审|复审|复核|签注|按察)/i.test(title);
}

function reviewPhaseOf(input) {
  const title = typeof input?.title === 'string' ? input.title : '';
  if (/\bR0\b/i.test(title)) return 'r0';
  if (/\bFINAL\b/i.test(title)) return 'final';
  return 'tier2';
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

function withBudgetLock(lockDir, fn) {
  const res = withDirLock(lockDir, fn);
  if (!res.acquired) {
    return {
      denied: '[tool-guard] Could not acquire review-budget lock (concurrent reviewer dispatch in flight). Retry after the active dispatch completes.',
      failoverHint: null,
      lockFailed: true,
    };
  }
  return res.value;
}

const RAPID_CRASH_REASON_RE = /(?:error|fail|failed|crash|timeout|timed_out|aborted|killed|rate_limit|429|50[0234]|disconnected|exited)/i;
const DOA_CRASH_MS = 5_000;

function parseCreatedAgentInfo(resultText) {
  if (!resultText) return {};
  try {
    const parsed = JSON.parse(resultText);
    if (parsed && typeof parsed === 'object') {
      const agentId = typeof parsed.agentId === 'string' ? parsed.agentId : (typeof parsed.id === 'string' ? parsed.id : null);
      const agentCwd = typeof parsed.cwd === 'string' ? parsed.cwd : null;
      return { ...(agentId ? { agentId } : {}), ...(agentCwd ? { agentCwd } : {}) };
    }
  } catch {}
  const idMatch = resultText.match(/"agentId"\s*:\s*"([^"]+)"/);
  const cwdMatch = resultText.match(/"cwd"\s*:\s*"([^"]+)"/);
  return {
    ...(idMatch ? { agentId: idMatch[1] } : {}),
    ...(cwdMatch ? { agentCwd: cwdMatch[1] } : {}),
  };
}

/** Reconcile prior pending dispatches against transcript tool_result errors and returned agentIds. */
function reconcileTranscriptCreateAgent(history, transcriptCalls) {
  if (!history.length || !Array.isArray(transcriptCalls) || !transcriptCalls.length) return history;
  const createCalls = transcriptCalls.filter((c) => c.name === 'mcp__paseo__create_agent' && c.result !== undefined);
  if (!createCalls.length) return history;
  const claimedIds = new Set(history.map((e) => e.toolUseId).filter(Boolean));
  return history.map((entry) => {
    if (entry.outcome === 'failed_dispatch' || entry.outcome === 'failed_rapid') return entry;
    if (entry.outcome === 'active' && entry.agentId) return entry;
    let call = entry.toolUseId ? createCalls.find((c) => c.id === entry.toolUseId) : null;
    if (!call && !entry.toolUseId) {
      const candidates = createCalls.filter((c) => (!c.id || !claimedIds.has(c.id)) && (!c.ts || Math.abs(c.ts - entry.ts) <= 30_000));
      call = candidates.find((c) => entry.title && c.rawTitle === entry.title) || candidates[0] || null;
    }
    if (!call) return entry;
    if (call.id) claimedIds.add(call.id);
    const toolUseId = entry.toolUseId || call.id || undefined;
    if (call.result === true) {
      return { ...entry, ...(toolUseId ? { toolUseId } : {}), outcome: 'failed_dispatch' };
    }
    const info = parseCreatedAgentInfo(call.resultText);
    return { ...entry, ...(toolUseId ? { toolUseId } : {}), outcome: 'active', ...info };
  });
}

function isReviewerMeta(meta) {
  const roleLabel = String(meta?.labels?.['pipeline.role'] || '').trim().toLowerCase();
  const metaTitle = String(meta?.title || '').trim();
  return roleLabel === 'anchasi'
    || /(?:review|audit|tier2|r0|final|审查|评审|复审|复核|签注|按察)/i.test(metaTitle);
}

function isCorrelatedRapidReviewerFailure(meta, entry) {
  const pm = `${meta?.provider || ''}/${meta?.model || meta?.config?.model || meta?.config?.modelId || ''}`.toLowerCase();
  if (!pm || pm !== String(entry.provider || '').toLowerCase()) return false;
  if (entry.agentId && meta?.id && meta.id !== entry.agentId) return false;
  const status = String(meta?.lastStatus || '').toLowerCase();
  const isErrorStatus = status === 'error' || status === 'failed';
  if (!isErrorStatus && status !== 'closed') return false;
  const created = Date.parse(meta?.createdAt || 0);
  const lastAct = Date.parse(meta?.lastActivityAt || 0);
  if (!created || lastAct < created || (lastAct - created) > RAPID_FAIL_MS) return false;
  if (!isReviewerMeta(meta)) return false;
  const metaTitle = String(meta?.title || '').trim();
  if (entry.phase && reviewPhaseOf({ title: metaTitle }) !== entry.phase) return false;
  // Require explicit failure/error evidence (or <=5s dead-on-arrival crash without completion marker)
  // so genuine fast successful reviews never receive a crash exemption.
  const hasExplicitFailure = isErrorStatus
    || Boolean(meta?.error || meta?.lastError || (typeof meta?.exitCode === 'number' && meta.exitCode !== 0))
    || RAPID_CRASH_REASON_RE.test(String(meta?.attentionReason || ''));
  const isDeadOnArrival = (lastAct - created) <= DOA_CRASH_MS
    && String(meta?.attentionReason || '').toLowerCase() !== 'completed'
    && !meta?.lastResult && !meta?.summary;
  if (!hasExplicitFailure && !isDeadOnArrival) return false;
  if (entry.agentId && meta?.id === entry.agentId) return true;
  // Match either exact recorded title or creation timestamp right after the recorded hook dispatch.
  const withinDispatchWindow = created >= (entry.ts - 5_000) && created <= (entry.ts + 30_000);
  const sameTitle = Boolean(entry.title && metaTitle && metaTitle === entry.title);
  return withinDispatchWindow || (sameTitle && Math.abs(created - entry.ts) <= REVIEW_BUDGET_WINDOW_MS);
}

function loadAgentMetasAcrossDirs(candidateDirs, paseoHomeFn) {
  const metas = [];
  const seenIds = new Set();
  for (const dirPath of candidateDirs) {
    if (!dirPath) continue;
    const dir = path.join(paseoHomeFn(), 'agents', encodePaseoDir(dirPath));
    let files;
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (!meta || typeof meta !== 'object') continue;
        const id = meta.id || name.replace(/\.json$/, '');
        if (seenIds.has(id)) continue;
        seenIds.add(id);
        metas.push({ id, meta });
      } catch {}
    }
  }
  return metas;
}

function reconcileRapidReviewerFailures(history, candidateDirs, paseoHomeFn) {
  if (!candidateDirs.length || !history.length) return { history, metas: [] };
  const metas = loadAgentMetasAcrossDirs(candidateDirs, paseoHomeFn);
  if (!metas.length) return { history, metas };
  const claimedIds = new Set(history.map((e) => e.failedAgentId).filter(Boolean));
  const reconciled = history.map((entry) => {
    if (entry.outcome === 'failed_rapid' || entry.outcome === 'failed_dispatch') return entry;
    const hit = metas.find(({ id, meta }) => !claimedIds.has(id) && isCorrelatedRapidReviewerFailure(meta, entry));
    if (!hit) return entry;
    claimedIds.add(hit.id);
    return { ...entry, outcome: 'failed_rapid', failedAgentId: hit.id };
  });
  return { history: reconciled, metas };
}

function latestPassedReviewTs(gitDirs, phase, branch) {
  if (!Array.isArray(gitDirs) || !gitDirs.length) return 0;
  const targetBranch = branch || 'detached';
  let latest = 0;
  for (const dir of gitDirs) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, 'paseo-reviews.jsonl'), 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        if (!e || typeof e !== 'object') continue;
        if (String(e.mode || '').toLowerCase() !== phase) continue;
        if ((e.branch || 'detached') !== targetBranch) continue;
        const v = String(e.verdict || '').toUpperCase();
        if ((v === 'PASS' || v === 'HUMAN_ACCEPT') && typeof e.ts === 'number' && e.ts > latest) {
          latest = e.ts;
        }
      } catch {}
    }
  }
  return latest;
}

function findReusableReviewerId(chargeable, metas, activeWindowStart, phase) {
  const fromHistory = [...chargeable].reverse().find((d) => typeof d.agentId === 'string' && d.agentId)?.agentId;
  if (fromHistory) return fromHistory;
  const candidates = metas
    .filter(({ meta }) => {
      if (!isReviewerMeta(meta)) return false;
      const metaTitle = String(meta?.title || '').trim();
      if (phase && reviewPhaseOf({ title: metaTitle }) !== phase) return false;
      const status = String(meta?.lastStatus || '').toLowerCase();
      if (status === 'error' || status === 'failed') return false;
      const created = Date.parse(meta?.createdAt || 0);
      return created > activeWindowStart;
    })
    .sort((a, b) => Date.parse(b.meta?.createdAt || 0) - Date.parse(a.meta?.createdAt || 0));
  return candidates[0]?.id || null;
}

function checkAndTrackReviewBudget({
  targetDir, branch, phase, provider, title = '', toolUseId = null,
  transcriptCalls = [], gitDirs = [], primaryDir = null, realOrResolved = realOr, paseoHomeFn, now = Date.now(),
}) {
  if (process.env.PIPELINE_REVIEW_BUDGET_GUARD === 'off' || !targetDir) return { denied: null, failoverHint: null };
  const scopeKey = `${targetDir}\0${branch || 'detached'}\0${phase}`;
  const hash = crypto.createHash('sha1').update(scopeKey).digest('hex').slice(0, 12);
  const statePath = path.join(cacheDir(), `tg-rev-${hash}.json`);
  const lockDir = path.join(cacheDir(), `tg-rev-${hash}.lock`);
  return withBudgetLock(lockDir, () => {
    const passedTs = latestPassedReviewTs(gitDirs, phase, branch);
    const activeWindowStart = Math.max(now - REVIEW_BUDGET_WINDOW_MS, passedTs);
    let history = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (Array.isArray(parsed?.dispatches)) {
        history = parsed.dispatches.filter((d) => typeof d?.ts === 'number' && d.ts > activeWindowStart && now - d.ts <= REVIEW_BUDGET_WINDOW_MS);
      }
    } catch {}
    history = reconcileTranscriptCreateAgent(history, transcriptCalls);
    const candidateDirs = [...new Set([targetDir, primaryDir, ...history.map((e) => e.agentCwd)].filter(Boolean).map((d) => realOrResolved(d)))];
    const { history: rapidReconciled, metas } = reconcileRapidReviewerFailures(history, candidateDirs, paseoHomeFn);
    history = rapidReconciled;
    const rapidRecent = history.filter((d) => d.outcome === 'failed_rapid'
      && String(d.provider || '').toLowerCase() === String(provider || '').toLowerCase()
      && (now - d.ts) <= RAPID_FAIL_LOOKBACK_MS).length;
    const failoverHint = rapidRecent >= 2
      ? `[tool-guard] Detected ${rapidRecent} rapid ${provider} reviewer failures (<90s) in the last 15m on this workspace. Consider heterogeneous fallback (e.g., antigravity/gemini-4-neon-high) instead of retrying the same failing backend.`
      : null;
    // Persisted `failed_rapid` and `failed_dispatch` outcomes remain exempt from the 1+1 budget.
    const chargeable = history.filter((d) => d.outcome !== 'failed_rapid' && d.outcome !== 'failed_dispatch');
    if (chargeable.length >= 2) {
      try {
        fs.writeFileSync(statePath, JSON.stringify({ targetDir, branch, phase, dispatches: history }));
      } catch {}
      const reusableId = findReusableReviewerId(chargeable, metas, activeWindowStart, phase);
      const reuseHint = reusableId
        ? `Reuse existing reviewer \`${reusableId}\` via \`send_agent_prompt\` for a delta check (or \`list_agents\` to inspect active reviewers), or escalate unresolved blockers to the user (Accept / Terminate) instead of spawning a 3rd fresh reviewer.`
        : 'Locate and reuse an existing reviewer via `list_agents` + `send_agent_prompt` for a delta check, or escalate unresolved blockers to the user (Accept / Terminate) instead of spawning a 3rd fresh reviewer.';
      return {
        denied: [
          `1+1 per-delivery review budget reached (${chargeable.length} ${phase} reviewer dispatches on ${branch || targetDir} within 2h).`,
          reuseHint,
        ].join(' '),
        failoverHint,
      };
    }
    const nextHistory = [
      ...history,
      {
        ts: now,
        provider,
        phase,
        title: String(title || '').slice(0, 60),
        outcome: 'pending',
        ...(toolUseId ? { toolUseId } : {}),
      },
    ];
    try {
      const tmpFile = `${statePath}.${process.pid}.${now}.tmp`;
      fs.writeFileSync(tmpFile, JSON.stringify({ targetDir, branch, phase, dispatches: nextHistory }));
      fs.renameSync(tmpFile, statePath);
    } catch {}
    return { denied: null, failoverHint };
  });
}

function primaryCheckoutWarning(cwd, command, deps) {
  const hasCd = /\bcd\b/.test(command);
  const hasGitC = /\bgit\b[^;&|\n]*\s-C\s/.test(command);
  if (!hasCd && !hasGitC) return null;
  const info = primaryRootForWorktree(cwd, deps.repoContext, deps.commonGitDir, deps.realOrResolved);
  if (!info) return null;
  const { ctx, primaryRoot } = info;
  const suffix = ' (For Tier 3 `pipeline-run.mjs merge`/`cp2-merge`, run from primary checkout directly; `ExitWorktree` only applies to `EnterWorktree` sessions.)';

  if (hasCd && targetsPrimary(cwd, ctx, primaryRoot, command, /(?:^|[;&|(\s])cd\s+(?:-P\s+|-L\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()]+))/g, deps, true)) {
    return {
      wtRoot: ctx.root,
      isMutating: false,
      text: `You are in a linked worktree (${ctx.root}); avoid \`cd\` into the shared primary checkout (${primaryRoot}). Use absolute paths for reads, or call \`ExitWorktree\` (\`action: "keep"\`) before running git writes in the primary checkout.${suffix}`,
    };
  }
  if (hasGitC && isMutatingPrimaryGitC(command) && targetsPrimary(cwd, ctx, primaryRoot, command, /(?:^|[;&|(\s])git\s+(?:[^\n;&|]*?\s)?-C\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()]+))/g, deps)) {
    return {
      wtRoot: ctx.root,
      isMutating: true,
      text: `Avoid \`git -C\` mutating the primary checkout (${primaryRoot}) from a worktree. Call \`ExitWorktree\` (\`action: "keep"\`) first to return to ${primaryRoot} (or if \`ExitWorktree\` is no-op, keep primary access read-only or delegate writes to a Paseo agent rooted there).${suffix}`,
    };
  }
  return null;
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

function isShortLocalReadinessLoop(command) {
  if (/\bpaseo\b|\bagent\b/i.test(command)) return false;
  if (!/\b(?:curl|wget|nc|lsof|pg_isready|redis-cli)\b|localhost|127\.0\.0\.1|::1/i.test(command)) return false;
  const sleeps = [...command.matchAll(/\bsleep\s+([^\s;&|)]+)/gi)];
  if (!sleeps.length) return false;
  return sleeps.every((m) => /^\d+(?:\.\d+)?$/.test(m[1]) && Number(m[1]) < 10);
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
    const standaloneSleep = command.trim().match(/^sleep\s+(\d+(?:\.\d+)?)(?:\s*&&\s*(?:echo|true|date)\b[^\n]*)?$/i);
    const hasPollLoop = /\b(?:while|until)\b[^\n]*\bsleep\b/i.test(command) && !isShortLocalReadinessLoop(command);
    if (/\b(?:pgrep|ps)\b[^\n]*\bsleep\b/i.test(command) || (standaloneSleep && Number(standaloneSleep[1]) >= 15) || hasPollLoop) {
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
      if (cdWarn && shouldEmitCdPrimaryWarning(payload?.session_id, cdWarn.wtRoot, cdWarn.isMutating)) {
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
    const [{ paseoHome, loadProfiles, profilePair, profileMatchTokens }, { ROLES, profileIdOf }, { repoContext }, { realOrResolved }] = await Promise.all([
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
      const profileDeps = { profilePair, profileMatchTokens };
      let pinnedProfile = null;
      const roleMatch = resolvedRoleProvider(updated, profiles, { profileIdOf, ...profileDeps });
      if (roleMatch) {
        updated = roleMatch.updated;
        pinnedProfile = roleMatch.matchedProfile;
        changed = true;
        roleLateBound = true;
      }
      applySanitize(resolvedBareProvider(updated, profiles, profileDeps), 'bare_provider_resolved');
      const bare = bareProviderReason(updated, profiles, profilePair);
      if (bare) return deny(bare, 'bare_provider', logEvent);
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
        || isSpawnedPipelineWorker(cwdCtx?.root || payload?.cwd, paseoHome, realOrResolved)) {
        return deny('Tier 3 task workers must never call create_agent or spawn nested reviewers/subagents. Middle gates are mechanical (`worker-check` + `merge-task`) and `anchasi FINAL` owns integrated review; run `worker-check`, commit, and report to the orchestrator.', 'worker_nested_dispatch', logEvent);
      }
      const perTaskReview = tier3PerTaskReviewReason(updated, input?.provider, pinnedProfile, profiles, profileDeps);
      if (perTaskReview) return deny(perTaskReview, 'tier3_per_task_review', logEvent);
      if (isReviewerDispatch(updated, input?.provider, pinnedProfile, profiles, profileDeps)) {
        const revPhase = reviewPhaseOf(updated);
        const revProvider = updated.provider;
        const revTitle = typeof updated.title === 'string' ? updated.title : '';
        const revToolUseId = typeof payload?.tool_use_id === 'string' && payload.tool_use_id ? payload.tool_use_id : null;
        pendingReviewCheck = () => {
          const revTargetDir = resolveTargetDirForAgent(updated, payload?.cwd, paseoHome, realOrResolved);
          const revCtx = revTargetDir ? repoContext(revTargetDir) : cwdCtx;
          const wtDir = revCtx?.root || revTargetDir;
          const wtInfo = wtDir ? inspectWorktreeAt(wtDir) : null;
          const primaryDir = wtInfo?.isLinked ? primaryRootFromGitDir(wtInfo.gitDir) : null;
          const gitDirs = wtInfo
            ? [...new Set([wtInfo.gitDir, primaryDir ? path.join(primaryDir, '.git') : null].filter(Boolean))]
            : [];
          return checkAndTrackReviewBudget({
            targetDir: wtDir,
            branch: revCtx?.branch || '',
            phase: revPhase,
            provider: revProvider,
            title: revTitle,
            toolUseId: revToolUseId,
            transcriptCalls: getTranscriptCalls(),
            gitDirs,
            primaryDir,
            realOrResolved,
            paseoHomeFn: paseoHome,
          });
        };
      }
      const hasWorkspaceId = typeof updated.workspaceId === 'string' && updated.workspaceId.trim().length > 0;
      if (cwdCtx && !cwdCtx.isPrimary && !hasWorkspaceId) {
        const autoWsId = findLocalWorkspaceIdForDir(paseoHome, cwdCtx.root, realOrResolved);
        if (autoWsId) {
          applySanitize({ ...updated, workspaceId: autoWsId }, 'workspace_id_injected');
        } else if (!isReadOnlyAgentCall(updated, pinnedProfile, profiles, { ROLES, profileIdOf, ...profileDeps })) {
          return deny([
            `You are running inside linked worktree (${cwdCtx.root}), but create_agent omitted a valid workspaceId.`,
            'Without workspaceId, Paseo spawns the child agent in the caller primary checkout instead of this worktree.',
            `Call mcp__paseo__create_workspace({ path: "${cwdCtx.root}", isolation: "local" }) (or find it via mcp__paseo__list_workspaces) first, then pass its workspaceId to create_agent.`,
          ].join(' '), 'worktree_missing_workspace_id', logEvent);
        }
      }
    }
  }
  if (repeatedFailures(getTranscriptCalls(), name, input, changed ? updated : null)) return deny(repeatedFailureReason(name), 'repeated_failure', logEvent);
  if (pendingReviewCheck) {
    const budget = pendingReviewCheck();
    if (budget.denied) return deny(budget.denied, 'review_budget_exceeded', logEvent);
    if (budget.failoverHint) {
      logEvent('tool_guard', { action: 'advise', reasonCode: 'anchasi_failover' });
      extraContext = budget.failoverHint;
    }
  }
  if (changed) {
    const reasonCode = name === 'mcp__paseo__create_workspace' ? 'sanitize_workspace' : (roleLateBound && !sanitizedError ? 'role_late_bind' : 'sanitize_paseo');
    const subCode = sanitizeSubCodes.length ? [...new Set(sanitizeSubCodes)].slice(0, 2).join('+') : (roleLateBound ? 'role_late_bind' : undefined);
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
