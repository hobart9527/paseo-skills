#!/usr/bin/env node
// PostToolUse hook (matcher: Bash|Read|Grep): deterministic O(1) output compaction above 8KB for Bash logs.
// For Read, normal source files (<=48KB) pass through untouched to avoid mid-file re-read thrashing (ADR-0013).
// Also emits in-turn context watermark + repeated-Read advisories (state isolated per session).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readLatestContextTokens } from '../lib/hook-core.mjs';

const DEFAULT_MAX_BYTES = 8192;
const READ_DEFAULT_MAX_BYTES = 49152;
const MIN_MAX_BYTES = 2048;
const MAX_MAX_BYTES = 65536;
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const SUPPORTED_TOOLS = new Set(['Bash', 'Read', 'Grep']);
const DEFAULT_IN_TURN_WARN_TOKENS = 0;
const DEFAULT_IN_TURN_STOP_TOKENS = 0;
const COMPACT_RESET_TOKENS = 70_000;
const READ_REPEAT_WARN_COUNT = 4;
const BASH_READ_CMD_RE = /(?:^|[;&|(\s])(?:sed|cat|rg|grep|head|tail)\b/;

const stateDir = () => process.env.PIPELINE_TIER_GATE_STATE || path.join(os.tmpdir(), 'paseo-tier-gate');

function thresholdFromEnv(name, fallback) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function stateFileFor(sessionId) {
  const hash = crypto.createHash('sha1').update(String(sessionId)).digest('hex').slice(0, 16);
  return path.join(stateDir(), `tool-output-${hash}.json`);
}

function loadInTurnState(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveInTurnState(file, state) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(state));
  } catch {}
}

function bashReadHint(command) {
  if (typeof command !== 'string' || !BASH_READ_CMD_RE.test(command)) return '';
  return '[paseo-tool-out: Bash file reads are truncated at 8KB; use native Read(file_path, offset, limit) for source files or Grep for search to avoid a second re-read and doubled context.]';
}

/**
 * In-turn context watermark + repeated-Read advisory. Fires at most once per compaction
 * epoch per tier/session, and resets automatically when tokens drop below COMPACT_RESET_TOKENS.
 */
export function evaluateInTurnReminders({
  sessionId, transcriptPath, toolName, toolInput,
} = {}) {
  if (typeof sessionId !== 'string' || !sessionId || typeof transcriptPath !== 'string' || !transcriptPath) {
    return { contexts: [] };
  }
  const warnTokens = thresholdFromEnv('PIPELINE_IN_TURN_WARN_TOKENS', DEFAULT_IN_TURN_WARN_TOKENS);
  const stopTokens = thresholdFromEnv('PIPELINE_IN_TURN_STOP_TOKENS', DEFAULT_IN_TURN_STOP_TOKENS);
  const isRead = toolName === 'Read' && typeof toolInput?.file_path === 'string' && Boolean(toolInput.file_path.trim());
  if (!warnTokens && !stopTokens && !isRead) return { contexts: [] };
  const tokens = readLatestContextTokens(transcriptPath);
  if (!tokens && !isRead) return { contexts: [] };

  const file = stateFileFor(sessionId);
  let loaded = loadInTurnState(file);
  let changed = false;
  const prevTokens = typeof loaded.lastTokens === 'number' ? loaded.lastTokens : null;
  const prevWarned = loaded.warnEmitted === true;
  const prevStopped = loaded.stopEmitted === true;
  const prevReadCounts = loaded.readCounts && typeof loaded.readCounts === 'object' && !Array.isArray(loaded.readCounts) ? loaded.readCounts : {};
  const prevReadReminded = loaded.readReminded && typeof loaded.readReminded === 'object' && !Array.isArray(loaded.readReminded) ? loaded.readReminded : {};
  const compactDrop = Boolean(tokens)
    && (prevWarned || prevStopped || (prevTokens !== null && prevTokens >= COMPACT_RESET_TOKENS))
    && (tokens < COMPACT_RESET_TOKENS || (prevTokens !== null && prevTokens - tokens >= 60_000));
  let state;
  if (compactDrop) {
    state = { warnEmitted: false, stopEmitted: false, readCounts: {}, readReminded: {}, lastTokens: tokens };
    changed = true;
  } else {
    state = {
      warnEmitted: prevWarned,
      stopEmitted: prevStopped,
      readCounts: prevReadCounts,
      readReminded: prevReadReminded,
      lastTokens: tokens || prevTokens,
    };
    const hadStateData = prevWarned || prevStopped
      || Object.keys(prevReadCounts).length > 0 || Object.keys(prevReadReminded).length > 0;
    if (hadStateData && tokens && prevTokens !== tokens) changed = true;
  }
  const warned = state.warnEmitted;
  const stopped = state.stopEmitted;
  const readCounts = state.readCounts;
  const readReminded = state.readReminded;

  const contexts = [];
  const k = tokens ? Math.round(tokens / 1000) : 0;

  if (tokens && stopTokens && tokens >= stopTokens && !stopped) {
    state.stopEmitted = true;
    state.warnEmitted = true;
    changed = true;
    contexts.push(`[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens，逼近自动压缩线。立即停止大范围读文件/搜索，先基于已有证据收口或输出阶段性结论。`);
  } else if (tokens && warnTokens && tokens >= warnTokens && !warned) {
    state.warnEmitted = true;
    changed = true;
    contexts.push(`[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens。若还有独立模块待查，改用并行 Agent(Explore) 隔离上下文，或现在开始收敛并输出结论。`);
  }

  if (isRead) {
    const fp = toolInput.file_path.trim();
    const count = (Number(readCounts[fp]) || 0) + 1;
    readCounts[fp] = count;
    changed = true;
    if (count >= READ_REPEAT_WARN_COUNT && readReminded[fp] !== true) {
      readReminded[fp] = true;
      contexts.push(`[read-guard] 同一文件已在本会话重复 Read ${count} 次：${fp}。请停止反复扫同一文件，基于已有内容收敛结论，只读必要的行段。`);
    }
  }

  if (changed) saveInTurnState(file, state);
  return { contexts };
}

const FAILURE_LINE_RE = /(?:✖|✗|FAIL\b|FAILED\b|ERROR\b|AssertionError|TypeError|ReferenceError|SyntaxError|Traceback|panic:|error TS\d+|BLOCK\b|npm ERR!|ELIFECYCLE|exit code [1-9])/i;
const PASSING_NOISE_RE = /^\s*(?:✔|✓|PASS\b|ok \d+|--- PASS:)/;

const defaultSpillDir = () => process.env.PIPELINE_TOOL_OUT_DIR || path.join(os.tmpdir(), 'paseo-tool-out');

function resolveMaxBytes(override, toolName = 'Bash') {
  const fallback = toolName === 'Read' ? READ_DEFAULT_MAX_BYTES : DEFAULT_MAX_BYTES;
  const envRaw = toolName === 'Read'
    ? (process.env.PIPELINE_TOOL_OUT_READ_MAX_BYTES ?? process.env.PIPELINE_TOOL_OUT_MAX_BYTES)
    : process.env.PIPELINE_TOOL_OUT_MAX_BYTES;
  const raw = Number(override ?? envRaw ?? fallback);
  if (!Number.isFinite(raw)) return fallback;
  return Math.max(MIN_MAX_BYTES, Math.min(MAX_MAX_BYTES, Math.floor(raw)));
}

function pruneOldSpills(spillDir) {
  try {
    const now = Date.now();
    const entries = fs.readdirSync(spillDir);
    let checked = 0;
    for (const name of entries) {
      if (checked >= 50) break;
      checked += 1;
      if (!name.endsWith('.log')) continue;
      const full = path.join(spillDir, name);
      try {
        const st = fs.statSync(full);
        if (st.isFile() && now - st.mtimeMs > SPILL_TTL_MS) fs.unlinkSync(full);
      } catch {}
    }
  } catch {}
}

function spillRawOutput(raw, spillDir) {
  fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  pruneOldSpills(spillDir);
  const name = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}.log`;
  const spillPath = path.join(spillDir, name);
  fs.writeFileSync(spillPath, raw, { encoding: 'utf8', mode: 0o600 });
  return spillPath;
}

function sliceUtf8Head(str, maxBytes) {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

function sliceUtf8Tail(str, maxBytes) {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  return buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^\uFFFD+/, '');
}

function joinLinesBounded(lines, budgetBytes, fromEnd = false) {
  if (budgetBytes <= 0 || !lines.length) return '';
  const ordered = fromEnd ? [...lines].reverse() : lines;
  const kept = [];
  let used = 0;
  for (const line of ordered) {
    const b = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (used + b > budgetBytes) {
      if (!kept.length) {
        return fromEnd ? sliceUtf8Tail(line, budgetBytes) : sliceUtf8Head(line, budgetBytes);
      }
      break;
    }
    kept.push(line);
    used += b;
  }
  return (fromEnd ? kept.reverse() : kept).join('\n');
}

function compactBashText(raw, maxBytes, rawBytes, spillPath, hint = '') {
  const lines = raw.split('\n');
  const tailStart = Math.max(20, lines.length - 30);
  let strippedPassCount = 0;
  for (const l of lines) {
    if (PASSING_NOISE_RE.test(l)) strippedPassCount += 1;
  }
  const nonPass = (arr) => arr.filter((l) => !PASSING_NOISE_RE.test(l));
  const headLines = nonPass(lines.slice(0, 20));
  let tailLines = nonPass(lines.slice(tailStart));

  const midLines = [];
  const seenIdx = new Set();
  for (let i = 20; i < tailStart && midLines.length < 60; i += 1) {
    if (!FAILURE_LINE_RE.test(lines[i])) continue;
    for (let offset = 0; offset <= 2 && i + offset < tailStart && midLines.length < 60; offset += 1) {
      const idx = i + offset;
      if (offset > 0 && PASSING_NOISE_RE.test(lines[idx])) break;
      if (offset > 0 && FAILURE_LINE_RE.test(lines[idx])) break;
      if (seenIdx.has(idx)) continue;
      seenIdx.add(idx);
      midLines.push(lines[idx]);
    }
  }

  if (!headLines.length && !midLines.length && !tailLines.length && lines.length > 0) {
    // 100% passing noise with no summary/diagnostic lines anywhere: keep brief tail sample.
    tailLines = lines.slice(-2);
  }

  const hintSuffix = hint ? `\n${hint}` : '';
  const makeFooter = (outBytes) => `\n[paseo-tool-out: compacted ${rawBytes}B -> ${outBytes}B; full output: ${spillPath}]${hintSuffix}`;
  const footerReserve = Buffer.byteLength(makeFooter(maxBytes), 'utf8') + 64;
  const bodyBudget = Math.max(512, maxBytes - footerReserve);

  const headPart = joinLinesBounded(headLines, Math.floor(bodyBudget * 0.28), false);
  const tailPart = joinLinesBounded(tailLines, Math.floor(bodyBudget * 0.42), true);
  const usedSoFar = Buffer.byteLength(headPart, 'utf8') + Buffer.byteLength(tailPart, 'utf8');
  const midBudget = Math.max(0, bodyBudget - usedSoFar - 80);
  const midPart = midLines.length ? joinLinesBounded(midLines, midBudget, false) : '';

  const parts = [];
  if (headPart) parts.push(headPart);
  if (midPart) parts.push(`... [${strippedPassCount} passing lines stripped; diagnostics extracted] ...\n${midPart}`);
  else if (strippedPassCount > 0 || tailStart > 20) parts.push(`... [${strippedPassCount} passing lines stripped; ${Math.max(0, tailStart - 20)} middle lines omitted] ...`);
  if (tailPart) parts.push(tailPart);

  let body = parts.join('\n');
  const maxBodyBytes = Math.max(128, maxBytes - Buffer.byteLength(makeFooter(maxBytes), 'utf8'));
  if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) {
    body = sliceUtf8Tail(body, maxBodyBytes);
  }
  const provisionalBytes = Buffer.byteLength(body, 'utf8') + Buffer.byteLength(makeFooter(maxBytes), 'utf8');
  let out = `${body}${makeFooter(Math.min(maxBytes, provisionalBytes))}`;
  const exactFooter = makeFooter(Buffer.byteLength(out, 'utf8'));
  const candidate = `${body}${exactFooter}`;
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) out = candidate;
  else {
    const trimmed = sliceUtf8Tail(body, Math.max(64, maxBytes - Buffer.byteLength(exactFooter, 'utf8')));
    out = `${trimmed}${makeFooter(Buffer.byteLength(trimmed, 'utf8') + Buffer.byteLength(exactFooter, 'utf8'))}`;
  }
  return out;
}

function compactHeadTailText(raw, maxBytes, rawBytes, spillPath) {
  const lines = raw.split('\n');
  const makeMarker = (omittedLines, omittedBytes) => `\n... [omitted ${omittedLines} lines / ${omittedBytes} bytes; use Read with offset/limit or inspect full output: ${spillPath}] ...\n`;
  const markerReserve = Buffer.byteLength(makeMarker(lines.length, rawBytes), 'utf8') + 16;
  const avail = Math.max(256, maxBytes - markerReserve);
  const headBudget = Math.floor(avail * 0.45);
  const tailBudget = Math.floor(avail * 0.45);

  const headPart = joinLinesBounded(lines, headBudget, false);
  const tailPart = joinLinesBounded(lines, tailBudget, true);
  const headLineCount = headPart ? headPart.split('\n').length : 0;
  const tailLineCount = tailPart ? tailPart.split('\n').length : 0;
  const omittedLines = Math.max(0, lines.length - headLineCount - tailLineCount);
  const omittedBytes = Math.max(0, rawBytes - Buffer.byteLength(headPart, 'utf8') - Buffer.byteLength(tailPart, 'utf8'));
  const marker = makeMarker(omittedLines, omittedBytes);

  let out = `${headPart}${marker}${tailPart}`;
  if (Buffer.byteLength(out, 'utf8') > maxBytes) {
    const markerBytes = Buffer.byteLength(marker, 'utf8');
    const rem = Math.max(64, maxBytes - markerBytes);
    out = `${sliceUtf8Head(headPart, Math.floor(rem * 0.5))}${marker}${sliceUtf8Tail(tailPart, rem - Math.floor(rem * 0.5))}`;
  }
  return out;
}

export function compactText(raw, { maxBytes = undefined, toolName = 'Bash', spillDir = defaultSpillDir(), hint = '' } = {}) {
  if (typeof raw !== 'string') return null;
  const limit = resolveMaxBytes(maxBytes, toolName);
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes <= limit) return null;

  let spillPath = '(spill write failed)';
  try { spillPath = spillRawOutput(raw, spillDir); } catch {}

  const out = toolName === 'Bash'
    ? compactBashText(raw, limit, rawBytes, spillPath, hint)
    : compactHeadTailText(raw, limit, rawBytes, spillPath);

  if (Buffer.byteLength(out, 'utf8') >= rawBytes) return null;
  return out;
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
  if (!toolResponse || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) {
    return { changed: false, output: toolResponse };
  }

  let changed = false;
  const out = { ...toolResponse };
  for (const field of ['stdout', 'stderr', 'output', 'content']) {
    if (typeof out[field] === 'string') {
      const compacted = compactText(out[field], { ...compactOpts, toolName });
      if (compacted !== null) {
        out[field] = compacted;
        changed = true;
      }
    }
  }
  if (out.file && typeof out.file === 'object' && !Array.isArray(out.file) && typeof out.file.content === 'string') {
    const compacted = compactText(out.file.content, { ...compactOpts, toolName });
    if (compacted !== null) {
      out.file = { ...out.file, content: compacted };
      changed = true;
    }
  }
  return { changed, output: changed ? out : toolResponse };
}

async function main() {
  if (process.env.PIPELINE_TOOL_OUT_COMPACT === 'off') return;
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  let payload;
  try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return; }
  const toolName = payload?.tool_name;
  const command = toolName === 'Bash' && typeof payload?.tool_input?.command === 'string'
    ? payload.tool_input.command
    : '';
  const { changed, output } = compactToolResponse(toolName, payload?.tool_response, { command });
  const contexts = [];
  if (SUPPORTED_TOOLS.has(toolName)) {
    const reminder = evaluateInTurnReminders({
      sessionId: payload?.session_id,
      transcriptPath: payload?.transcript_path,
      toolName,
      toolInput: payload?.tool_input,
    });
    if (reminder.contexts.length) contexts.push(...reminder.contexts);
  }
  if (!changed && !contexts.length) return;
  const hookSpecificOutput = { hookEventName: 'PostToolUse' };
  if (changed) hookSpecificOutput.updatedToolOutput = output;
  if (contexts.length) hookSpecificOutput.additionalContext = contexts.join('\n');
  fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { await main(); } catch {}
}
