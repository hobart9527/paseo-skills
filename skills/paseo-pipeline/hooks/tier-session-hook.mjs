#!/usr/bin/env node
// SessionStart hook (matcher: startup|resume|compact|clear): lazy-loads tier-gate only on resume/compact.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readStdinJson, worktreeCompactLimitFromEnv, findPaseoAgentMeta, isSpawnedWorkerMeta } from '../lib/hook-core.mjs';

export const PIPELINE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Render worktree compact-recovery redline with explicit count vs limit so early compactions do not trigger premature wrap-up. */
export function worktreeCompactRedline(compactCount = 1, limit = 2) {
  const progress = limit > 0
    ? (compactCount >= limit
      ? `当前第 ${compactCount}/${limit} 次压缩，已达收口上限`
      : `当前第 ${compactCount}/${limit} 次压缩，未达收口上限可继续完成当前切片`)
    : `当前第 ${compactCount} 次压缩`;
  const stopRule = limit > 0
    ? `仅当累计满 ${limit} 次压缩时才强制收口提交并落盘 handoff-progress.md 交回父级`
    : '满 2 次压缩收口提交并落盘 handoff-progress.md 交回父级';
  return [
    `[worktree-compact] 压缩恢复红线（${progress}）：`,
    '- 状态与提交：以 `git status`/`git log` 与 `handoff-progress.md` 为准；隔离 worktree 切片通过验证后默认本地 `git commit -m/-F`（支持 `-F - <<\'EOF\'`；仅 merge 默认分支/push/deploy 需授权）。',
    `- 边界与防嵌套：严禁 worker 嵌套派发子 agent；${stopRule}；禁 \`cd\` 或写操作 \`git -C\` 主 checkout。`,
    '- 工具与收口：读码用并行原生 `Read(offset,limit)`/`Grep`/`Glob`，改码用 `Write`/`Edit`；收口跑 `tier2-verify`。',
    `- 脚本目录：\`PIPELINE_HOME=${PIPELINE_HOME}\`。`,
  ].join('\n');
}

export const WORKTREE_COMPACT_REDLINE = worktreeCompactRedline(1, 2);

export const shouldSkipSource = (source) => source === 'startup' || source === 'clear';

function compactHeavyNotice(compactCount, limit, isPrimary, isWorker = false) {
  if (!limit || compactCount < limit) {
    return !isPrimary ? `脚本路径：\`PIPELINE_HOME=${PIPELINE_HOME}\`（不要用 find 搜索，直接 \`node "${PIPELINE_HOME}/pipeline-run.mjs" ...\`）。` : '';
  }
  if (isPrimary) {
    return `[compact-count] 本会话已累计压缩 ${compactCount} 次；开启新需求前请先落盘 handoff-progress.md 并新开干净主会话，避免重上下文劣化（\`PIPELINE_HOME=${PIPELINE_HOME}\`）。`;
  }
  return isWorker ? [
    `[worktree-compact-heavy] 本 worker 会话已累计压缩 ${compactCount} 次（≥${limit} 次硬红线），禁止原地嵌套派发子 agent 或继续无边界扩张。`,
    '请立刻收口当前增量：1) 已通过验证的改动先做本地 `git commit`；2) 把已完成/未完成项、卡点与精确验证命令写入 `handoff-progress.md`（标明 `PARTIAL` 或 `BLOCKED`）；3) 立即结束本回合交回父编排者，由父级决定是否新开干净切片。',
  ].join('\n') : [
    `[worktree-compact-heavy] 本会话已累计压缩 ${compactCount} 次（≥${limit} 次硬红线），禁止继续在当前重上下文里无契约扩张新功能或连写业务代码。`,
    `请先收口当前增量：1) 把已完成改动做本地 checkpoint commit，并将状态与验证命令写入 \`handoff-progress.md\`；2) 若需继续拆片，冻结契约后通过 \`node "${PIPELINE_HOME}/pipeline-run.mjs" dispatch-slice\` 准备独立 worktree 并用 \`mcp__paseo__create_agent\` 派发（保证完成回调，避免同目录并发写），或新开干净会话承接，切勿在同一脏 worktree 并发派发多个写者。`,
  ].join('\n');
}

async function main() {
  if (process.env.PIPELINE_TIER_REMINDER === 'off') return;
  const payload = await readStdinJson();
  if (shouldSkipSource(payload?.source)) return;
  const { TIER_RULES, skipInjection, incrementCompactCount } = await import('../lib/tier-gate.mjs');
  const isCompact = payload?.source === 'compact';
  const compactState = isCompact ? incrementCompactCount(payload?.session_id) : null;
  const limit = worktreeCompactLimitFromEnv();
  const contexts = [];
  const inWorktree = skipInjection(payload?.cwd);
  if (!inWorktree) contexts.push(`[分级规则·会话级] 按以下红线选择通道：\n${TIER_RULES}`);
  else if (isCompact) contexts.push(worktreeCompactRedline(compactState.count, limit));
  if (isCompact) {
    if (!inWorktree) contexts.push(`脚本路径：\`PIPELINE_HOME=${PIPELINE_HOME}\``);
    const isWorker = inWorktree && isSpawnedWorkerMeta(findPaseoAgentMeta([payload?.cwd]));
    const heavy = compactHeavyNotice(compactState.count, limit, !inWorktree, isWorker);
    if (heavy) contexts.push(heavy);
  }
  if (contexts.length) fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: contexts.join('\n\n') } })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { await main(); } catch (err) {
    const { logHookError } = await import('../lib/tier-gate.mjs');
    logHookError('tier-session-hook', err);
  }
}
