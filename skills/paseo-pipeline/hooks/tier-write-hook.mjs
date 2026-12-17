#!/usr/bin/env node
// PreToolUse tier gate: primary-checkout Tier 1 limits, role/task-guard boundaries, and heavy-worktree protection.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  realOr, isInside, readJsonObject, readStdinJson, inspectWorktreeAt, readWorktreeBranch,
  primaryRootFromGitDir, findPaseoAgentMeta, isSpawnedWorkerMeta, evaluateWriteBoundary,
  sessionStateFile, worktreeCompactLimitFromEnv, fileSig, TASK_BRANCH_RE, INTEGRATION_BRANCH_RE,
} from '../lib/hook-core.mjs';

const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const PIPELINE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const isHeavyWorktreeExempt = (rel) => !rel || rel.startsWith('..') || path.isAbsolute(rel)
  || rel === 'openspec' || rel.startsWith('openspec/') || rel === '.superpowers' || rel.startsWith('.superpowers/')
  || rel.toLowerCase().endsWith('.md');

function hasHandoffProgress(wtInfo, compactAt = 0) {
  for (const fp of [path.join(wtInfo.wtRoot, 'handoff-progress.md'), wtInfo.gitDir && path.join(wtInfo.gitDir, 'handoff-progress.md')].filter(Boolean)) {
    try {
      const st = fs.statSync(fp);
      if (st.isFile() && (!(typeof compactAt === 'number' && compactAt > 0) || st.mtimeMs + 50 >= compactAt)) return true;
    } catch {}
  }
  return false;
}

const emit = (permissionDecision, permissionDecisionReason) => console.log(JSON.stringify({
  hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision, permissionDecisionReason },
}));

async function denyTier3(wtRoot, reasonCode, msg) {
  const { recordEvent } = await import('../lib/telemetry.mjs');
  recordEvent('tier_write', { tier: '3', action: 'deny', reasonCode }, { cwd: wtRoot });
  emit('deny', msg);
  return true;
}

async function assessTier3WorktreeBoundary(wtInfo, payload) {
  if (isHeavyWorktreeExempt(wtInfo.rel)) return false;
  const wtBranch = readWorktreeBranch(wtInfo.gitDir);
  if (!wtBranch) return false;
  const isTask = TASK_BRANCH_RE.test(wtBranch);
  const isInt = INTEGRATION_BRANCH_RE.test(wtBranch);
  if (!isTask && !isInt) return false;
  if (typeof payload?.cwd === 'string' && payload.cwd && !isInside(wtInfo.wtRoot, realOr(payload.cwd))) {
    return denyTier3(wtInfo.wtRoot, 'cross_worktree_product_edit', `[tier-gate] Cross-worktree product/test edit blocked: your session cwd (${payload.cwd}) is outside Tier 3 worktree ${wtInfo.wtRoot} (${wtBranch}). Dispatch or message the worktree's worker via send_agent_prompt / create_agent instead of editing code directly.`);
  }
  if (isInt) {
    const meta = findPaseoAgentMeta([primaryRootFromGitDir(wtInfo.gitDir), wtInfo.wtRoot]);
    if (meta && !meta.labels?.['paseo.parent-agent-id']) {
      return denyTier3(wtInfo.wtRoot, 'orchestrator_integration_edit', `[tier-gate] Top-level orchestrator must not directly edit product/test files on ${wtBranch}. Dispatch a dedicated worker (e.g., gaogong/gongbu) rooted in ${wtInfo.wtRoot} instead.`);
    }
  }
  return false;
}

async function assessHeavyWorktreeWrite(wtInfo, sessionId) {
  if (isHeavyWorktreeExempt(wtInfo.rel)) return;
  const limit = worktreeCompactLimitFromEnv();
  const sFile = limit > 0 ? sessionStateFile(sessionId) : null;
  const state = sFile ? readJsonObject(sFile) : null;
  const meta = state?.__meta && typeof state.__meta === 'object' && !Array.isArray(state.__meta) ? state.__meta : null;
  const count = Number.isInteger(meta?.compactCount) ? meta.compactCount : 0;
  if (!meta || count < limit || hasHandoffProgress(wtInfo, meta.compactAt) || Number(meta.compactApproved?.[wtInfo.wtRoot] ?? 0) > 0) return;

  const prevAsked = meta.compactAsked?.[wtInfo.wtRoot];
  if (prevAsked && prevAsked.count <= count && typeof prevAsked.file === 'string' && fileSig(prevAsked.file) !== prevAsked.sig) {
    const nextAsked = { ...(meta.compactAsked || {}) };
    delete nextAsked[wtInfo.wtRoot];
    try { fs.writeFileSync(sFile, JSON.stringify({ ...state, __meta: { ...meta, compactApproved: { ...(meta.compactApproved || {}), [wtInfo.wtRoot]: count }, compactAsked: nextAsked } })); } catch {}
    return;
  }

  try {
    fs.mkdirSync(path.dirname(sFile), { recursive: true });
    fs.writeFileSync(sFile, JSON.stringify({ ...state, __meta: { ...meta, compactAsked: { ...(meta.compactAsked || {}), [wtInfo.wtRoot]: { count, file: wtInfo.resolved, sig: fileSig(wtInfo.resolved) } } } }));
  } catch {}
  const { recordEvent } = await import('../lib/telemetry.mjs');
  recordEvent('tier_write', { tier: '2', action: 'ask', reasonCode: 'worktree_compact_heavy', count }, { cwd: wtInfo.wtRoot });
  const isWorker = isSpawnedWorkerMeta(findPaseoAgentMeta([primaryRootFromGitDir(wtInfo.gitDir), wtInfo.wtRoot]));
  emit('ask', isWorker ? [
    `[tier-gate] 当前 worker 会话已累计压缩 ${count} 次（≥${limit} 次重上下文红线），正试图继续修改源码 \`${wtInfo.rel}\`。`,
    '严禁 worker 原地嵌套派发子 agent：',
    '- 先将已完成且通过验证的增量做本地 `git commit`，并把剩余项与精确验证命令写入 `handoff-progress.md`（标明 `PARTIAL` 或 `BLOCKED`），随后结束本回合交回父编排者。',
    '- 只有在确认框明确放行时，才继续在本重上下文中写入源码（`openspec/` 与 `*.md` 随时放行）。',
  ].join('\n') : [
    `[tier-gate] 当前 worktree 会话已累计压缩 ${count} 次（≥${limit} 次重上下文红线），正试图继续修改源码 \`${wtInfo.rel}\`。`,
    '重/已压缩会话禁止无契约硬扩或连写业务代码；请先暂停业务编码：',
    '- 先将已完成改动做本地 checkpoint commit，把进展与验证命令写入 `handoff-progress.md`，并冻结或更新 OpenSpec Tier 2 契约。',
    `- 如需继续拆片，使用 \`node "${PIPELINE_HOME}/pipeline-run.mjs" dispatch-slice ...\` 准备独立 worktree 并通过 \`mcp__paseo__create_agent\` 派发干净切片，或在确认无并发写者后再由干净会话接力（切勿在同一脏 worktree 并发派发多个写者）。`,
    '- 只有用户在确认框明确放行时，才继续在本重上下文中写入源码（`openspec/` 与 `*.md` 交接/契约文件随时放行）。',
  ].join('\n'));
}

function measureEditSpan(toolName, rawInput) {
  const inp = rawInput && typeof rawInput === 'object' ? rawInput : {};
  const linesOf = (t) => (typeof t === 'string' && t.length > 0 ? t.split(/\r?\n/).length : 0);
  if (toolName === 'Write') return { isFullWrite: true, editLines: undefined };
  if (toolName === 'Edit') {
    const n = Math.max(linesOf(inp.old_string), linesOf(inp.new_string));
    return { isFullWrite: false, editLines: n > 0 ? n : undefined };
  }
  if (toolName === 'MultiEdit' && Array.isArray(inp.edits) && inp.edits.length > 0) {
    const total = inp.edits.reduce((acc, item) => acc + Math.max(linesOf(item?.old_string), linesOf(item?.new_string)), 0);
    return { isFullWrite: false, editLines: total > 0 ? total : undefined };
  }
  return { isFullWrite: false, editLines: undefined };
}

async function main() {
  const payload = await readStdinJson();
  if (!WRITE_TOOLS.has(payload?.tool_name)) return;
  const target = payload?.tool_input?.file_path ?? payload?.tool_input?.notebook_path;
  if (typeof target !== 'string' || !target || process.env.PIPELINE_TIER_GATE === 'off' || typeof payload.session_id !== 'string' || !payload.session_id) return;

  const wtInfo = inspectWorktreeAt(target);
  if (wtInfo?.isLinked) {
    if (await assessTier3WorktreeBoundary(wtInfo, payload)) return;
    const violation = evaluateWriteBoundary({ root: wtInfo.wtRoot, rel: wtInfo.rel, gitDir: wtInfo.gitDir, callerCwd: payload?.cwd, extraRoots: [path.dirname(target)] });
    if (violation) { await denyTier3(wtInfo.wtRoot, violation.reasonCode, violation.reason); return; }
    await assessHeavyWorktreeWrite(wtInfo, payload.session_id);
    return;
  }
  if (process.env.PASEO_AGENT_ID && wtInfo) {
    const violation = evaluateWriteBoundary({ root: wtInfo.wtRoot, rel: wtInfo.rel, gitDir: null, callerCwd: payload?.cwd, extraRoots: [path.dirname(target)] });
    if (violation) { await denyTier3(wtInfo.wtRoot, violation.reasonCode, violation.reason); return; }
  }

  const { editLines, isFullWrite } = measureEditSpan(payload?.tool_name, payload?.tool_input);
  const { assessTierGate } = await import('../lib/tier-gate.mjs');
  const verdict = assessTierGate({ target, sessionId: payload.session_id, editLines, isFullWrite });
  if (verdict.verdict === 'deny' || verdict.verdict === 'ask') {
    const { recordEvent } = await import('../lib/telemetry.mjs');
    recordEvent('tier_write', { tier: '1', action: verdict.verdict, reasonCode: verdict.reasonCode || 'tier1_limit' }, { cwd: verdict.root || payload?.cwd || path.dirname(target) });
    emit(verdict.verdict, verdict.verdict === 'ask' ? `[tier-gate] ${verdict.reason}` : verdict.reason);
  }
}
try { await main(); } catch (err) {
  const { logHookError } = await import('../lib/tier-gate.mjs');
  logHookError('tier-write-hook', err);
}
