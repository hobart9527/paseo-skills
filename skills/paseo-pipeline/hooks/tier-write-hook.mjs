#!/usr/bin/env node
// PreToolUse tier gate: counts distinct source files and scopes touched on the primary checkout,
// and guards heavily compacted (>=2 compactions) linked worktree sessions against uncontracted feature drift.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PIPELINE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function inlineStateFile(sessionId) {
  const dir = process.env.PIPELINE_TIER_GATE_STATE || path.join(os.tmpdir(), 'paseo-tier-gate');
  return path.join(dir, `${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function inlineCompactLimit() {
  const raw = String(process.env.PIPELINE_WORKTREE_COMPACT_LIMIT ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  if (!raw) return 2;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 1 ? n : 2;
}

function fileSig(target) {
  try {
    const st = fs.statSync(target);
    return st.isFile() ? `${st.size}:${st.mtimeMs}` : 'nonfile';
  } catch {
    return 'missing';
  }
}

function fastLinkedWorktreeTarget(target) {
  let current = path.resolve(target);
  const tail = [];
  for (;;) {
    try { if (fs.statSync(current).isDirectory()) break; } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    tail.unshift(path.basename(current));
    current = parent;
  }
  const resolvedReal = path.join(realOrResolved(current), ...tail);
  for (;;) {
    const dotGit = path.join(current, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory()) return null;
      if (st.isFile()) {
        const line = fs.readFileSync(dotGit, 'utf8').trim();
        const gitDirRaw = line.slice(7).trim();
        if (!line.startsWith('gitdir:') || !/(?:^|[\\/])worktrees[\\/]/.test(gitDirRaw)) return null;
        const wtRoot = realOrResolved(current);
        return { wtRoot, rel: path.relative(wtRoot, resolvedReal).split(path.sep).join('/'), resolved: resolvedReal, gitDir: path.resolve(current, gitDirRaw) };
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function hasHandoffProgress(wtInfo, compactAt = 0) {
  const candidates = [
    path.join(wtInfo.wtRoot, 'handoff-progress.md'),
    wtInfo.gitDir ? path.join(wtInfo.gitDir, 'handoff-progress.md') : null,
  ].filter(Boolean);
  for (const filePath of candidates) {
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile()) continue;
      if (!(typeof compactAt === 'number' && compactAt > 0)) return true;
      if (st.mtimeMs + 50 >= compactAt) return true;
    } catch {}
  }
  return false;
}

function isHeavyWorktreeExempt(rel) {
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  if (rel === 'openspec' || rel.startsWith('openspec/')) return true;
  if (rel === '.superpowers' || rel.startsWith('.superpowers/')) return true;
  return rel.toLowerCase().endsWith('.md');
}

function realOrResolved(target) {
  try { return fs.realpathSync(target); } catch { return path.resolve(target); }
}

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

function readWorktreeBranch(gitDir) {
  if (!gitDir) return null;
  try {
    const head = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    return head.startsWith('ref: refs/heads/') ? head.slice('ref: refs/heads/'.length).trim() : null;
  } catch {
    return null;
  }
}

function primaryRootFromGitDir(gitDir) {
  if (!gitDir) return null;
  try {
    const commondirPath = path.join(gitDir, 'commondir');
    if (fs.existsSync(commondirPath)) {
      const rel = fs.readFileSync(commondirPath, 'utf8').trim();
      const common = fs.realpathSync(path.resolve(gitDir, rel));
      if (path.basename(common) === '.git') return path.dirname(common);
    }
  } catch {}
  const parent = path.dirname(path.dirname(gitDir));
  return path.basename(parent) === '.git' ? path.dirname(parent) : null;
}

const readJsonObject = (filePath) => {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
};

function isPathWithinScopesInline(relPath, scopes) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
  if (!norm || norm.startsWith('..') || path.isAbsolute(norm)) return false;
  return (scopes || []).some((raw) => {
    const s = String(raw || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/+)+/, '').replace(/\/+$/, '');
    if (!s) return false;
    if (s.includes('*')) {
      const esc = s.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*');
      return new RegExp(`^${esc}(?:/.*)?$`).test(norm);
    }
    return norm === s || norm.startsWith(`${s}/`);
  });
}

function findAgentMeta(roots) {
  const agentId = String(process.env.PASEO_AGENT_ID || '').trim();
  if (!agentId) return null;
  const pHome = process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');
  for (const dir of [...new Set((roots || []).filter(Boolean).flatMap((d) => [d, realOrResolved(d)]))]) {
    const encoded = dir.replace(/^\/+/, '').replace(/[\\/]+/g, '-');
    const meta = readJsonObject(path.join(pHome, 'agents', encoded, `${agentId}.json`));
    if (meta) return meta;
  }
  return null;
}

function detectPipelineAgentRole(roots) {
  const meta = findAgentMeta(roots);
  if (!meta) return null;
  const labels = meta.labels && typeof meta.labels === 'object' ? meta.labels : {};
  const labelRole = String(labels['pipeline.role'] || '').trim().toLowerCase();
  if (['chanpin', 'anchasi', 'hanlin'].includes(labelRole)) return labelRole;
  const title = `${meta.title || ''} ${meta.name || ''}`;
  const m = title.match(/^\[Pipeline\]\s+(chanpin|anchasi|hanlin)\b/i) || title.match(/\b(chanpin|anchasi|hanlin)\b/i);
  return m ? m[1].toLowerCase() : null;
}

function repoRelativeForPrimary(target, roots) {
  const resolved = realOrResolved(target);
  for (const base of (roots || []).filter(Boolean)) {
    let cur = realOrResolved(base);
    while (cur) {
      if (fs.existsSync(path.join(cur, '.git'))) {
        return inside(cur, resolved) ? { root: cur, rel: path.relative(cur, resolved).split(path.sep).join('/') } : null;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

function isTopLevelSessionOnIntegration(wtInfo) {
  const meta = findAgentMeta([primaryRootFromGitDir(wtInfo.gitDir), wtInfo.wtRoot]);
  return meta ? !(meta.labels && typeof meta.labels === 'object' ? meta.labels : {})['paseo.parent-agent-id'] : false;
}

function emitPreToolDecision(permissionDecision, permissionDecisionReason) {
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason } }));
}

async function denyTier3(wtRoot, reasonCode, msg) {
  const { recordEvent } = await import('../lib/telemetry.mjs');
  recordEvent('tier_write', { tier: '3', action: 'deny', reasonCode }, { cwd: wtRoot });
  emitPreToolDecision('deny', msg);
  return true;
}

async function assessRoleAndTaskGuard({ root, rel, gitDir = null, payload }) {
  const roots = [primaryRootFromGitDir(gitDir), root, payload?.cwd, path.dirname(payload?.tool_input?.file_path || root)];
  const agentRole = detectPipelineAgentRole(roots);
  if (agentRole === 'anchasi' || agentRole === 'chanpin') {
    return denyTier3(root, 'readonly_role_write', `[tier-gate] Read-only role (${agentRole}) cannot modify repository files: ${rel}`);
  }
  if (agentRole === 'hanlin' && rel !== 'openspec' && !rel.startsWith('openspec/')) {
    return denyTier3(root, 'hanlin_outside_openspec', `[tier-gate] Author role (hanlin) may only edit under openspec/; blocked: ${rel}`);
  }
  const guard = gitDir ? readJsonObject(path.join(gitDir, 'paseo-task-guard.json')) : null;
  if (!guard) return false;
  if (guard.readOnly === true) {
    return denyTier3(root, 'readonly_role_write', `[tier-gate] Read-only guarded workspace (${guard.role || 'observer'}) cannot edit files: ${rel}`);
  }
  const callerInWt = typeof payload?.cwd !== 'string' || !payload.cwd || inside(root, realOrResolved(payload.cwd));
  if (!callerInWt) return false;
  if (Array.isArray(guard.immutablePaths) && guard.immutablePaths.includes(rel)) {
    return denyTier3(root, 'ceshi_red_immutable', `[tier-gate] ceshi Red test path is immutable: ${rel} (fix implementation or report blocked: instead of weakening Red tests)`);
  }
  if (guard.change && (rel === `openspec/changes/${guard.change}` || rel.startsWith(`openspec/changes/${guard.change}/`))) {
    return denyTier3(root, 'frozen_contract_edit', `[tier-gate] Frozen OpenSpec contract is read-only for task worker ${guard.taskId || ''}: ${rel}`);
  }
  if (rel !== 'handoff-progress.md' && Array.isArray(guard.scopes) && guard.scopes.length > 0 && !isPathWithinScopesInline(rel, guard.scopes)) {
    return denyTier3(root, 'task_scope_violation', `[tier-gate] ${rel} is outside ${guard.taskId || 'task'} frozen Write scope (${guard.scopes.join(', ')})`);
  }
  return false;
}

async function assessTier3WorktreeBoundary(wtInfo, payload) {
  if (isHeavyWorktreeExempt(wtInfo.rel)) return false;
  const wtBranch = readWorktreeBranch(wtInfo.gitDir);
  if (!wtBranch) return false;
  const isTaskBranch = /^task\/[^/]+\/[A-Za-z][A-Za-z0-9]*-\d+(?:-a\d+)?$/.test(wtBranch);
  const isIntegrationBranch = /^integration\/[^/]+$/.test(wtBranch);
  if (!isTaskBranch && !isIntegrationBranch) return false;
  if (typeof payload?.cwd === 'string' && payload.cwd && !inside(wtInfo.wtRoot, realOrResolved(payload.cwd))) {
    return denyTier3(wtInfo.wtRoot, 'cross_worktree_product_edit', `[tier-gate] Cross-worktree product/test edit blocked: your session cwd (${payload.cwd}) is outside Tier 3 worktree ${wtInfo.wtRoot} (${wtBranch}). Dispatch or message the worktree's worker via send_agent_prompt / create_agent instead of editing code directly.`);
  }
  if (isIntegrationBranch && isTopLevelSessionOnIntegration(wtInfo)) {
    return denyTier3(wtInfo.wtRoot, 'orchestrator_integration_edit', `[tier-gate] Top-level orchestrator must not directly edit product/test files on ${wtBranch}. Dispatch a dedicated worker (e.g., gaogong/gongbu) rooted in ${wtInfo.wtRoot} instead.`);
  }
  return false;
}

async function assessHeavyWorktreeWrite(wtInfo, sessionId) {
  if (isHeavyWorktreeExempt(wtInfo.rel)) return;
  const limit = inlineCompactLimit();
  const sFile = limit > 0 ? inlineStateFile(sessionId) : null;
  const state = sFile ? readJsonObject(sFile) : null;
  const meta = state?.__meta && typeof state.__meta === 'object' && !Array.isArray(state.__meta) ? state.__meta : null;
  const count = Number.isInteger(meta?.compactCount) ? meta.compactCount : 0;
  if (!meta || count < limit || hasHandoffProgress(wtInfo, meta.compactAt)) return;
  if (Number(meta.compactApproved?.[wtInfo.wtRoot] ?? 0) > 0) return;

  const prevAsked = meta.compactAsked?.[wtInfo.wtRoot];
  if (prevAsked && prevAsked.count <= count && typeof prevAsked.file === 'string' && fileSig(prevAsked.file) !== prevAsked.sig) {
    const nextAsked = { ...(meta.compactAsked || {}) };
    delete nextAsked[wtInfo.wtRoot];
    const nextMeta = { ...meta, compactApproved: { ...(meta.compactApproved || {}), [wtInfo.wtRoot]: count }, compactAsked: nextAsked };
    try { fs.writeFileSync(sFile, JSON.stringify({ ...state, __meta: nextMeta })); } catch {}
    return;
  }

  const nextMeta = {
    ...meta,
    compactAsked: { ...(meta.compactAsked || {}), [wtInfo.wtRoot]: { count, file: wtInfo.resolved, sig: fileSig(wtInfo.resolved) } },
  };
  try {
    fs.mkdirSync(path.dirname(sFile), { recursive: true });
    fs.writeFileSync(sFile, JSON.stringify({ ...state, __meta: nextMeta }));
  } catch {}
  const { recordEvent } = await import('../lib/telemetry.mjs');
  recordEvent('tier_write', { tier: '2', action: 'ask', reasonCode: 'worktree_compact_heavy', count }, { cwd: wtInfo.wtRoot });
  emitPreToolDecision('ask', [
    `[tier-gate] 当前 worktree 会话已累计压缩 ${count} 次（≥${limit} 次重上下文红线），正试图继续修改源码 \`${wtInfo.rel}\`。`,
    '重/已压缩会话禁止无契约硬扩或连写业务代码；请先暂停业务编码：',
    '- 若有未收口需求/增量：先把进展写入 `handoff-progress.md`，冻结或更新 OpenSpec Tier 2 契约（`openspec/changes/<change>/specs/...` + `tasks.md`）并过 `openspec validate <change> --strict`。',
    `- 使用 \`node "${PIPELINE_HOME}/pipeline-run.mjs" brief tier2 ...\`，配合 \`mcp__paseo__create_workspace(path: "${wtInfo.wtRoot}", isolation: "local")\` 与 \`mcp__paseo__create_agent(provider: "gongbu", workspaceId: "<id>")\` 把切片交由干净上下文的 \`gongbu\` 执行。`,
    '- 只有用户在确认框明确放行时，才继续在本重上下文中写入源码（`openspec/` 与 `*.md` 交接/契约文件随时放行）。',
  ].join('\n'));
}

function measureEditSpan(toolName, rawInput) {
  const toolInput = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const countSpanLines = (text) => (typeof text === 'string' && text.length > 0 ? text.split(/\r?\n/).length : 0);
  if (toolName === 'Write') return { isFullWrite: true, editLines: undefined };
  if (toolName === 'Edit') {
    const maxLen = Math.max(countSpanLines(toolInput.old_string), countSpanLines(toolInput.new_string));
    return { isFullWrite: false, editLines: maxLen > 0 ? maxLen : undefined };
  }
  if (toolName === 'MultiEdit' && Array.isArray(toolInput.edits) && toolInput.edits.length > 0) {
    const total = toolInput.edits.reduce((acc, item) => acc + Math.max(countSpanLines(item?.old_string), countSpanLines(item?.new_string)), 0);
    return { isFullWrite: false, editLines: total > 0 ? total : undefined };
  }
  return { isFullWrite: false, editLines: undefined };
}

async function main() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString()); } catch { return; }
  if (!WRITE_TOOLS.has(payload?.tool_name)) return;
  const target = payload?.tool_input?.file_path ?? payload?.tool_input?.notebook_path;
  if (typeof target !== 'string' || !target) return;
  if (process.env.PIPELINE_TIER_GATE === 'off' || typeof payload.session_id !== 'string' || !payload.session_id) return;
  const wtInfo = fastLinkedWorktreeTarget(target);
  if (wtInfo) {
    if (await assessTier3WorktreeBoundary(wtInfo, payload)) return;
    if (await assessRoleAndTaskGuard({ root: wtInfo.wtRoot, rel: wtInfo.rel, gitDir: wtInfo.gitDir, payload })) return;
    await assessHeavyWorktreeWrite(wtInfo, payload.session_id);
    return;
  }
  if (process.env.PASEO_AGENT_ID) {
    const info = repoRelativeForPrimary(target, [payload?.cwd, path.dirname(target)]);
    if (info && await assessRoleAndTaskGuard({ root: info.root, rel: info.rel, gitDir: null, payload })) return;
  }
  const { editLines, isFullWrite } = measureEditSpan(payload?.tool_name, payload?.tool_input);
  const { assessTierGate } = await import('../lib/tier-gate.mjs');
  const verdict = assessTierGate({ target, sessionId: payload.session_id, editLines, isFullWrite });
  const eventCwd = verdict.root || payload?.cwd || path.dirname(target);
  if (verdict.verdict === 'deny' || verdict.verdict === 'ask') {
    const { recordEvent } = await import('../lib/telemetry.mjs');
    recordEvent('tier_write', { tier: '1', action: verdict.verdict, reasonCode: verdict.reasonCode || 'tier1_limit' }, { cwd: eventCwd });
    emitPreToolDecision(verdict.verdict, verdict.verdict === 'ask' ? `[tier-gate] ${verdict.reason}` : verdict.reason);
  }
}
try { await main(); } catch (err) {
  const { logHookError } = await import('../lib/tier-gate.mjs');
  logHookError('tier-write-hook', err);
}
