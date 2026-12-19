#!/usr/bin/env node
// PostToolUse hook: deterministic O(1) output compaction (>8KB for Bash, >48KB fallback for Read)
// plus opt-in in-turn context watermark & repeated-Read guard.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLatestContextTokens, readStdinJson, readJsonObject, tierGateStateDir } from '../lib/hook-core.mjs';

const DEFAULT_MAX_BYTES = 8192;
const READ_DEFAULT_MAX_BYTES = 49152;
const MIN_MAX_BYTES = 2048;
const MAX_MAX_BYTES = 65536;
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const SUPPORTED_TOOLS = new Set(['Bash', 'Read', 'Grep']);
const COMPACT_RESET_TOKENS = 70_000;
const READ_REPEAT_WARN_COUNT = 4;
const BASH_SEARCH_WARN_COUNT = 6;
const DEFAULT_SOFT_STEP_BUDGET = 60;
const DEFAULT_HARD_STEP_BUDGET = 100;
const BASH_READ_CMD_RE = /(?:^|[;&|(\s])(?:sed|cat|rg|grep|head|tail)\b/;
const BASH_SEARCH_LEAD_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*)(?:rg|grep|find)\b/;
const FAILURE_LINE_RE = /(?:✖|✗|FAIL\b|FAILED\b|ERROR\b|AssertionError|TypeError|ReferenceError|SyntaxError|Traceback|panic:|error TS\d+|BLOCK\b|npm ERR!|ELIFECYCLE|exit code [1-9])/i;
const PASSING_NOISE_RE = /^\s*(?:✔|✓|PASS\b|ok \d+|--- PASS:)/;

function isBashSearchCommand(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  return command.split(/&&|;|\n/).some((seg) => BASH_SEARCH_LEAD_RE.test(seg.trim()));
}

const defaultSpillDir = () => process.env.PIPELINE_TOOL_OUT_DIR || path.join(os.tmpdir(), 'paseo-tool-out');

function envThreshold(name) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function stateFileFor(sessionId) {
  return path.join(tierGateStateDir(), `tool-output-${crypto.createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16)}.json`);
}

function bashReadHint(command) {
  return typeof command === 'string' && BASH_READ_CMD_RE.test(command)
    ? '[paseo-tool-out: Bash file reads are truncated at 8KB; use native Read(file_path, offset, limit) for source files or Grep for search to avoid a second re-read and doubled context.]'
    : '';
}

function resolveStepBudget(name, fallback) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function evaluateInTurnReminders({ sessionId, transcriptPath, toolName, toolInput } = {}) {
  if (typeof sessionId !== 'string' || !sessionId || typeof transcriptPath !== 'string' || !transcriptPath) return { contexts: [] };
  const warnTokens = envThreshold('PIPELINE_IN_TURN_WARN_TOKENS');
  const stopTokens = envThreshold('PIPELINE_IN_TURN_STOP_TOKENS');
  const softSteps = resolveStepBudget('PIPELINE_WORKER_SOFT_STEPS', DEFAULT_SOFT_STEP_BUDGET);
  const hardSteps = resolveStepBudget('PIPELINE_WORKER_HARD_STEPS', DEFAULT_HARD_STEP_BUDGET);
  const isRead = toolName === 'Read' && typeof toolInput?.file_path === 'string' && Boolean(toolInput.file_path.trim());
  const isBashSearch = toolName === 'Bash' && isBashSearchCommand(toolInput?.command);
  const trackStep = typeof toolName === 'string' && Boolean(toolName.trim());
  if (!warnTokens && !stopTokens && !isRead && !isBashSearch && !trackStep) return { contexts: [] };
  const tokens = readLatestContextTokens(transcriptPath);
  if (!tokens && !isRead && !isBashSearch && !trackStep) return { contexts: [] };

  const file = stateFileFor(sessionId);
  const loaded = readJsonObject(file) || {};
  let changed = false;
  const prevTokens = typeof loaded.lastTokens === 'number' ? loaded.lastTokens : null;
  const prevWarned = loaded.warnEmitted === true;
  const prevStopped = loaded.stopEmitted === true;
  const compactDrop = Boolean(tokens)
    && (prevWarned || prevStopped || (prevTokens !== null && prevTokens >= COMPACT_RESET_TOKENS))
    && (tokens < COMPACT_RESET_TOKENS || (prevTokens !== null && prevTokens - tokens >= 60_000));
  const state = compactDrop
    ? { warnEmitted: false, stopEmitted: false, readCounts: {}, readReminded: {}, bashSearchCount: 0, bashSearchReminded: false, toolCallCount: 0, budgetSoftReminded: false, budgetHardReminded: false, lastTokens: tokens }
    : {
      warnEmitted: prevWarned,
      stopEmitted: prevStopped,
      readCounts: loaded.readCounts && typeof loaded.readCounts === 'object' && !Array.isArray(loaded.readCounts) ? loaded.readCounts : {},
      readReminded: loaded.readReminded && typeof loaded.readReminded === 'object' && !Array.isArray(loaded.readReminded) ? loaded.readReminded : {},
      bashSearchCount: Number(loaded.bashSearchCount) || 0,
      bashSearchReminded: loaded.bashSearchReminded === true,
      toolCallCount: Number(loaded.toolCallCount) || 0,
      budgetSoftReminded: loaded.budgetSoftReminded === true,
      budgetHardReminded: loaded.budgetHardReminded === true,
      lastTokens: tokens || prevTokens,
    };
  if (compactDrop || ((prevWarned || prevStopped || Object.keys(state.readCounts).length > 0 || Object.keys(state.readReminded).length > 0 || state.bashSearchCount > 0 || state.toolCallCount > 0) && tokens && prevTokens !== tokens)) {
    changed = true;
  }

  const contexts = [];
  const k = tokens ? Math.round(tokens / 1000) : 0;
  if (tokens && stopTokens && tokens >= stopTokens && !state.stopEmitted) {
    state.stopEmitted = state.warnEmitted = changed = true;
    contexts.push(`[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens，逼近自动压缩线。立即停止大范围读文件/搜索，先基于已有证据收口或输出阶段性结论。`);
  } else if (tokens && warnTokens && tokens >= warnTokens && !state.warnEmitted) {
    state.warnEmitted = changed = true;
    contexts.push(`[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens。若还有独立模块待查，改用并行 Agent(Explore) 隔离上下文，或现在开始收敛并输出结论。`);
  }
  if (trackStep) {
    state.toolCallCount += 1;
    changed = true;
    if (hardSteps > 0 && state.toolCallCount >= hardSteps && !state.budgetHardReminded) {
      state.budgetHardReminded = state.budgetSoftReminded = true;
      contexts.push(`[budget-guard] 本会话已累计执行 ${state.toolCallCount} 次工具调用（触及强收敛预算 ${hardSteps}）：禁止继续宽泛探索或反复跑全量单测；立即将当前已通过验证的增量做本地 checkpoint commit，把剩余项与精确测试命令写入报告并交回父编排者。`);
    } else if (softSteps > 0 && state.toolCallCount >= softSteps && !state.budgetSoftReminded) {
      state.budgetSoftReminded = true;
      contexts.push(`[budget-guard] 本会话已累计执行 ${state.toolCallCount} 次工具调用（预警线 ${softSteps}）：切回仅跑变更直接影响的窄测试，收敛实现，避免陷入大面积搜索与测试死循环。`);
    }
  }
  if (isRead) {
    const fp = toolInput.file_path.trim();
    const count = (Number(state.readCounts[fp]) || 0) + 1;
    state.readCounts[fp] = count;
    changed = true;
    if (count >= READ_REPEAT_WARN_COUNT && state.readReminded[fp] !== true) {
      state.readReminded[fp] = true;
      contexts.push(`[read-guard] 同一文件已在本会话重复 Read ${count} 次：${fp}。请停止反复扫同一文件，基于已有内容收敛结论，只读必要的行段。`);
    }
  }
  if (isBashSearch) {
    state.bashSearchCount += 1;
    changed = true;
    if (state.bashSearchCount >= BASH_SEARCH_WARN_COUNT && !state.bashSearchReminded) {
      state.bashSearchReminded = true;
      contexts.push(`[bash-search-guard] 本会话已通过 Bash 执行 ${state.bashSearchCount} 次 grep/rg/find 检索。请改用原生并行 Grep / Glob 工具，避免串行 Bash 检索、输出截断与上下文膨胀。`);
    }
  }
  if (changed) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(state)); } catch {}
  }
  return { contexts };
}

function resolveMaxBytes(override, toolName = 'Bash') {
  const fallback = toolName === 'Read' ? READ_DEFAULT_MAX_BYTES : DEFAULT_MAX_BYTES;
  const envRaw = toolName === 'Read'
    ? (process.env.PIPELINE_TOOL_OUT_READ_MAX_BYTES ?? process.env.PIPELINE_TOOL_OUT_MAX_BYTES)
    : process.env.PIPELINE_TOOL_OUT_MAX_BYTES;
  const raw = Number(override ?? envRaw ?? fallback);
  return Number.isFinite(raw) ? Math.max(MIN_MAX_BYTES, Math.min(MAX_MAX_BYTES, Math.floor(raw))) : fallback;
}

function spillRawOutput(raw, spillDir) {
  fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  try {
    const now = Date.now();
    let checked = 0;
    for (const name of fs.readdirSync(spillDir)) {
      if (checked++ >= 50) break;
      if (!name.endsWith('.log')) continue;
      const full = path.join(spillDir, name);
      try { const st = fs.statSync(full); if (st.isFile() && now - st.mtimeMs > SPILL_TTL_MS) fs.unlinkSync(full); } catch {}
    }
  } catch {}
  const spillPath = path.join(spillDir, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`);
  fs.writeFileSync(spillPath, raw, { encoding: 'utf8', mode: 0o600 });
  return spillPath;
}

const sliceUtf8 = (str, maxBytes, fromEnd = false) => {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  return fromEnd
    ? buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^\uFFFD+/, '')
    : buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
};

function joinLinesBounded(lines, budgetBytes, fromEnd = false) {
  if (budgetBytes <= 0 || !lines.length) return '';
  const ordered = fromEnd ? [...lines].reverse() : lines;
  const kept = [];
  let used = 0;
  for (const line of ordered) {
    const b = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (used + b > budgetBytes) return kept.length ? (fromEnd ? kept.reverse() : kept).join('\n') : sliceUtf8(line, budgetBytes, fromEnd);
    kept.push(line);
    used += b;
  }
  return (fromEnd ? kept.reverse() : kept).join('\n');
}

function compactBashText(raw, maxBytes, rawBytes, spillPath, hint = '') {
  const lines = raw.split('\n');
  const tailStart = Math.max(20, lines.length - 30);
  let strippedPassCount = 0;
  for (const l of lines) if (PASSING_NOISE_RE.test(l)) strippedPassCount += 1;
  const nonPass = (arr) => arr.filter((l) => !PASSING_NOISE_RE.test(l));
  const headLines = nonPass(lines.slice(0, 20));
  let tailLines = nonPass(lines.slice(tailStart));
  const midLines = [];
  const seenIdx = new Set();
  for (let i = 20; i < tailStart && midLines.length < 60; i += 1) {
    if (!FAILURE_LINE_RE.test(lines[i])) continue;
    for (let off = 0; off <= 2 && i + off < tailStart && midLines.length < 60; off += 1) {
      const idx = i + off;
      if (off > 0 && (PASSING_NOISE_RE.test(lines[idx]) || FAILURE_LINE_RE.test(lines[idx]))) break;
      if (!seenIdx.has(idx)) { seenIdx.add(idx); midLines.push(lines[idx]); }
    }
  }
  if (!headLines.length && !midLines.length && !tailLines.length && lines.length > 0) tailLines = lines.slice(-2);

  const hintSuffix = hint ? `\n${hint}` : '';
  const makeFooter = (outBytes) => `\n[paseo-tool-out: compacted ${rawBytes}B -> ${outBytes}B; full output: ${spillPath}]${hintSuffix}`;
  const bodyBudget = Math.max(512, maxBytes - Buffer.byteLength(makeFooter(maxBytes), 'utf8') - 64);
  const headPart = joinLinesBounded(headLines, Math.floor(bodyBudget * 0.28), false);
  const tailPart = joinLinesBounded(tailLines, Math.floor(bodyBudget * 0.42), true);
  const midBudget = Math.max(0, bodyBudget - Buffer.byteLength(headPart, 'utf8') - Buffer.byteLength(tailPart, 'utf8') - 80);
  const midPart = midLines.length ? joinLinesBounded(midLines, midBudget, false) : '';

  const parts = [];
  if (headPart) parts.push(headPart);
  if (midPart) parts.push(`... [${strippedPassCount} passing lines stripped; diagnostics extracted] ...\n${midPart}`);
  else if (strippedPassCount > 0 || tailStart > 20) parts.push(`... [${strippedPassCount} passing lines stripped; ${Math.max(0, tailStart - 20)} middle lines omitted] ...`);
  if (tailPart) parts.push(tailPart);

  let body = parts.join('\n');
  const maxBodyBytes = Math.max(128, maxBytes - Buffer.byteLength(makeFooter(maxBytes), 'utf8'));
  if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) body = sliceUtf8(body, maxBodyBytes, true);
  const provisional = Buffer.byteLength(body, 'utf8') + Buffer.byteLength(makeFooter(maxBytes), 'utf8');
  const exactFooter = makeFooter(Math.min(maxBytes, provisional));
  const candidate = `${body}${exactFooter}`;
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
  const trimmed = sliceUtf8(body, Math.max(64, maxBytes - Buffer.byteLength(exactFooter, 'utf8')), true);
  return `${trimmed}${makeFooter(Buffer.byteLength(trimmed, 'utf8') + Buffer.byteLength(exactFooter, 'utf8'))}`;
}

function compactHeadTailText(raw, maxBytes, rawBytes, spillPath) {
  const lines = raw.split('\n');
  const makeMarker = (omittedLines, omittedBytes) => `\n... [omitted ${omittedLines} lines / ${omittedBytes} bytes; use Read with offset/limit or inspect full output: ${spillPath}] ...\n`;
  const avail = Math.max(256, maxBytes - Buffer.byteLength(makeMarker(lines.length, rawBytes), 'utf8') - 16);
  const headPart = joinLinesBounded(lines, Math.floor(avail * 0.45), false);
  const tailPart = joinLinesBounded(lines, Math.floor(avail * 0.45), true);
  const omittedLines = Math.max(0, lines.length - (headPart ? headPart.split('\n').length : 0) - (tailPart ? tailPart.split('\n').length : 0));
  const omittedBytes = Math.max(0, rawBytes - Buffer.byteLength(headPart, 'utf8') - Buffer.byteLength(tailPart, 'utf8'));
  const marker = makeMarker(omittedLines, omittedBytes);
  const out = `${headPart}${marker}${tailPart}`;
  if (Buffer.byteLength(out, 'utf8') <= maxBytes) return out;
  const rem = Math.max(64, maxBytes - Buffer.byteLength(marker, 'utf8'));
  return `${sliceUtf8(headPart, Math.floor(rem * 0.5), false)}${marker}${sliceUtf8(tailPart, rem - Math.floor(rem * 0.5), true)}`;
}

export function compactText(raw, { maxBytes = undefined, toolName = 'Bash', spillDir = defaultSpillDir(), hint = '' } = {}) {
  if (typeof raw !== 'string') return null;
  const limit = resolveMaxBytes(maxBytes, toolName);
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes <= limit) return null;
  let spillPath = '(spill write failed)';
  try { spillPath = spillRawOutput(raw, spillDir); } catch {}
  const out = toolName === 'Bash' ? compactBashText(raw, limit, rawBytes, spillPath, hint) : compactHeadTailText(raw, limit, rawBytes, spillPath);
  return Buffer.byteLength(out, 'utf8') < rawBytes ? out : null;
}

export function compactToolResponse(toolName, toolResponse, opts = {}) {
  if (!SUPPORTED_TOOLS.has(toolName)) return { changed: false, output: toolResponse };
  const compactOpts = toolName === 'Bash'
    ? { ...opts, hint: typeof opts.hint === 'string' && opts.hint ? opts.hint : bashReadHint(opts.command) }
    : opts;
  if (typeof toolResponse === 'string') {
    const compacted = compactText(toolResponse, { ...compactOpts, toolName });
    return compacted !== null ? { changed: true, output: compacted } : { changed: false, output: toolResponse };
  }
  if (!toolResponse || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) return { changed: false, output: toolResponse };
  let changed = false;
  const out = { ...toolResponse };
  for (const field of ['stdout', 'stderr', 'output', 'content']) {
    if (typeof out[field] === 'string') {
      const compacted = compactText(out[field], { ...compactOpts, toolName });
      if (compacted !== null) { out[field] = compacted; changed = true; }
    }
  }
  if (out.file && typeof out.file === 'object' && !Array.isArray(out.file) && typeof out.file.content === 'string') {
    const compacted = compactText(out.file.content, { ...compactOpts, toolName });
    if (compacted !== null) { out.file = { ...out.file, content: compacted }; changed = true; }
  }
  return { changed, output: changed ? out : toolResponse };
}

async function main() {
  if (process.env.PIPELINE_TOOL_OUT_COMPACT === 'off') return;
  const payload = await readStdinJson();
  if (!payload) return;
  const toolName = payload.tool_name;
  const command = toolName === 'Bash' && typeof payload.tool_input?.command === 'string' ? payload.tool_input.command : '';
  const { changed, output } = compactToolResponse(toolName, payload.tool_response, { command });
  const contexts = typeof toolName === 'string' && toolName.trim()
    ? evaluateInTurnReminders({ sessionId: payload.session_id, transcriptPath: payload.transcript_path, toolName, toolInput: payload.tool_input }).contexts
    : [];
  if (!changed && !contexts.length) return;
  const hookSpecificOutput = { hookEventName: 'PostToolUse', ...(changed ? { updatedToolOutput: output } : {}), ...(contexts.length ? { additionalContext: contexts.join('\n') } : {}) };
  fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { await main(); } catch {}
}
