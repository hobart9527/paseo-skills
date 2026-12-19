#!/usr/bin/env node
// UserPromptSubmit hook: injects tier redlines once per actionable session segment;
// skips injection on Tier 0 Q&A/diagnostics and system notifications, using single-pass transcript + session state I/O.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { realOr, readStdinJson, readTranscriptSnapshot } from '../lib/hook-core.mjs';
import {
  TIER_RULES, tierGateIdleMs, readSessionMeta, writeSessionMeta,
  repoContext, takeSnapshot, skipInjection, logHookError,
} from '../lib/tier-gate.mjs';

const PRIMARY_FRESHNESS_COMPACT_LIMIT = 2;
const PRIMARY_FRESHNESS_HARD_LIMIT = 3;
export const REMINDER = `[分级提醒·仅代码改动适用]\n${TIER_RULES}`;

const WRITE_OR_ACTION_RE = /(?:修改|改动|改写|改一下|改掉|重构|实现|修复|修一下|写代码|写测试|补测试|加上|删掉|删了|删除|移除|执行|动手|按方案|按上面|开始做|去改|去修|建一个|写一个|\b(?:fix|edit|write|implement|refactor|patch|create|update|add|remove|delete|go ahead|ok go|proceed)\b)/i;
const TIER3_HINT_RE = /(?:tier\s*3|tier3|pipeline|并行|并发|编排)/i;
const BARE_MUTATION_RE = /(?:提交|推送|部署|合并|\b(?:commit|push|deploy|merge)\b)/i;
const QUESTION_OR_DIAG_RE = /(?:为什么|为何|怎么回事|什么原因|是不是|怎么看|你觉得|调研|分析|评估|诊断|排查|核对|检查一下|看看|解释|总结|对比|梳理|\b(?:why|how\s+(?:does|do|is|are|did|to)|what\s+(?:is|are|caused)|explain|analy[sz]e|research|investigate|diagnose|compare|summari[sz]e|inspect|audit)\b)/i;
const LEADING_EN_QUESTION_RE = /^\s*(?:why\s+(?:does|do|did|is|are|was|were)|how\s+(?:does|do|did|is|are)|what\s+(?:is|are|caused|does|do)|explain\b)/i;
const IMPERATIVE_REQUEST_RE = /(?:能不能|可以帮我|请帮我|帮我改|帮我删|\b(?:can you|could you|please)\s+(?:fix|edit|write|implement|refactor|patch|create|update|add|remove|delete)\b)/i;

export function isSystemNotification(prompt) {
  return typeof prompt === 'string' && (
    /^\s*<(?:paseo-system|task-notification|paseo-message)\b/i.test(prompt)
    || /<paseo-message\b[^>]*\bkind=["']agent-notification["']/i.test(prompt)
  );
}

export function isReadOnlyPrompt(prompt) {
  if (typeof prompt !== 'string') return false;
  const text = prompt.trim();
  if (!text) return false;
  if (LEADING_EN_QUESTION_RE.test(text) && !IMPERATIVE_REQUEST_RE.test(text)) return true;
  if (WRITE_OR_ACTION_RE.test(text)) return false;
  if (QUESTION_OR_DIAG_RE.test(text)) return true;
  if (BARE_MUTATION_RE.test(text)) return false;
  return /[？?]\s*$/.test(text);
}

export function shouldRemind(prompt) {
  if (typeof prompt !== 'string') return false;
  const text = prompt.trim();
  return text !== '' && !text.startsWith('/') && !isSystemNotification(text) && !isReadOnlyPrompt(text);
}

function resolveWatermarkThreshold(snapWindow) {
  const raw = String(process.env.PIPELINE_CONTEXT_RESET_TOKENS ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return { threshold: 0, wall: 0 };
  const n = Number.parseInt(raw, 10);
  if (Number.isInteger(n) && n >= 20_000) return { threshold: n, wall: n + 37_000 };
  const win = snapWindow || 200_000;
  const wall = win > 66_000 ? win - 33_000 : Math.round(win * 0.835);
  return { threshold: Math.max(20_000, wall - Math.min(80_000, Math.round(wall * 0.22))), wall };
}

async function main() {
  if (process.argv.includes('--install-help')) {
    const self = fileURLToPath(import.meta.url);
    fs.writeSync(1, `// ~/.claude/settings.json → hooks.UserPromptSubmit 追加一项：\n${JSON.stringify({ hooks: [{ type: 'command', command: `node ${JSON.stringify(self)}` }] }, null, 2)}\n`);
    return 0;
  }
  if (process.env.PIPELINE_TIER_REMINDER === 'off') return 0;
  const payload = await readStdinJson();
  if (!payload) return 0;

  const cwd = payload.cwd ?? process.cwd();
  const sessionId = payload.session_id;
  const ctx = typeof cwd === 'string' && cwd.trim() ? repoContext(cwd) : null;
  const isNotif = isSystemNotification(payload.prompt);
  try { takeSnapshot({ cwd, sessionId, isHumanTurn: !isNotif, ctx }); }
  catch (err) { logHookError('tier-reminder-hook/snapshot', err); }

  const contexts = [];
  const metaPatch = {};
  const hasSid = typeof sessionId === 'string' && sessionId.length > 0;
  const meta = hasSid ? readSessionMeta(sessionId) : {};
  const isPrimary = !skipInjection(payload.cwd, ctx);

  if (!isNotif && hasSid) {
    const compactEpoch = Number.isInteger(meta.compactCount) ? meta.compactCount : 0;
    if (isPrimary && compactEpoch >= PRIMARY_FRESHNESS_COMPACT_LIMIT && meta.freshnessWarnedEpoch !== compactEpoch) {
      metaPatch.freshnessWarnedEpoch = compactEpoch;
      const severe = compactEpoch >= PRIMARY_FRESHNESS_HARD_LIMIT
        ? '已超 3 次强新鲜度红线（再派发新 `[Pipeline]`/`[Slice]` 将触发人工确认）：请立即将当前进度落盘到 `handoff-progress.md` 并新开干净主会话接力，切勿在超重会话里手搓多波编排。'
        : '若正在开启新需求或新一轮交付，请先将状态落盘到 `handoff-progress.md` 并新开干净主会话，避免长会话上下文退化。';
      contexts.push(`[session-freshness] 当前主会话已累计压缩 ${compactEpoch} 次。${severe}`);
    }
    if (payload.transcript_path) {
      const snap = readTranscriptSnapshot({ transcriptPath: payload.transcript_path, cwd });
      const { threshold, wall } = resolveWatermarkThreshold(snap.autoCompactWindow);
      if (threshold && snap.tokens) {
        const alreadyWarned = Boolean(meta.contextWatermarkWarnedAt) && (meta.contextWatermarkEpoch ?? 0) === compactEpoch;
        if (alreadyWarned && snap.tokens < Math.floor(threshold * 0.5)) {
          Object.assign(metaPatch, { contextWatermarkWarnedAt: 0, contextWatermarkEpoch: compactEpoch });
        } else if (!alreadyWarned && snap.tokens >= threshold) {
          Object.assign(metaPatch, { contextWatermarkWarnedAt: Date.now(), contextWatermarkTokens: snap.tokens, contextWatermarkEpoch: compactEpoch });
          contexts.push(`[context-watermark] 当前上下文已达 ~${Math.round(snap.tokens / 1000)}K tokens（临近 ~${Math.round(wall / 1000)}K 自动压缩线）。建议先将已完成改动 commit 并更新 \`handoff-progress.md\`，优先切干净会话或通过 \`pipeline-run.mjs dispatch-slice\` 准备切片后用 \`mcp__paseo__create_agent\` 移交。`);
        }
        if (snap.tokens >= 100_000 && meta.tier3DetachEpoch !== compactEpoch && TIER3_HINT_RE.test(String(payload.prompt || '')) && shouldRemind(payload.prompt) && isPrimary) {
          Object.assign(metaPatch, { tier3DetachEpoch: compactEpoch });
          contexts.push(`[tier3-v2-detach] 当前上下文已 ~${Math.round(snap.tokens / 1000)}K tokens，进入 Tier 3 前先把走查结论写入 fact-pack 并用 \`brief.mjs author --inherit-facts <file>\` 直传，避免作者重复探索；\`executor.mjs\` 运行期间不要挂巡检 heartbeat，进程退出即完成回调，主会话零轮询。`);
        }
      }
    }
  }

  if (shouldRemind(payload.prompt) && isPrimary) {
    const cwdKey = ctx?.root || realOr(typeof cwd === 'string' && cwd.trim() ? cwd : process.cwd());
    const now = Date.now();
    const active = hasSid && meta.remindedCwd === cwdKey && typeof meta.remindedAt === 'number' && (now - meta.remindedAt) < tierGateIdleMs();
    if (hasSid) Object.assign(metaPatch, { remindedCwd: cwdKey, remindedAt: now });
    if (!active) contexts.push(REMINDER);
  }

  if (hasSid && Object.keys(metaPatch).length > 0) writeSessionMeta(sessionId, metaPatch);
  if (contexts.length) fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: contexts.join('\n\n') } })}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { process.exitCode = await main(); }
  catch (err) { logHookError('tier-reminder-hook', err); process.exitCode = 0; }
}
