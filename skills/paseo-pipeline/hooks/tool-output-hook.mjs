#!/usr/bin/env node
// PostToolUse hook (matcher: Bash): deterministic O(1) output compaction above 8KB for Bash logs.
// For Read, normal source files (<=48KB) pass through untouched to avoid mid-file re-read thrashing (ADR-0013).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_MAX_BYTES = 8192;
const READ_DEFAULT_MAX_BYTES = 49152;
const MIN_MAX_BYTES = 2048;
const MAX_MAX_BYTES = 65536;
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;
const SUPPORTED_TOOLS = new Set(['Bash', 'Read', 'Grep']);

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

function compactBashText(raw, maxBytes, rawBytes, spillPath) {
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

  const makeFooter = (outBytes) => `\n[paseo-tool-out: compacted ${rawBytes}B -> ${outBytes}B; full output: ${spillPath}]`;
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

export function compactText(raw, { maxBytes = undefined, toolName = 'Bash', spillDir = defaultSpillDir() } = {}) {
  if (typeof raw !== 'string') return null;
  const limit = resolveMaxBytes(maxBytes, toolName);
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes <= limit) return null;

  let spillPath = '(spill write failed)';
  try { spillPath = spillRawOutput(raw, spillDir); } catch {}

  const out = toolName === 'Bash'
    ? compactBashText(raw, limit, rawBytes, spillPath)
    : compactHeadTailText(raw, limit, rawBytes, spillPath);

  if (Buffer.byteLength(out, 'utf8') >= rawBytes) return null;
  return out;
}

export function compactToolResponse(toolName, toolResponse, opts = {}) {
  if (!SUPPORTED_TOOLS.has(toolName)) return { changed: false, output: toolResponse };
  if (typeof toolResponse === 'string') {
    const compacted = compactText(toolResponse, { ...opts, toolName });
    return compacted !== null ? { changed: true, output: compacted } : { changed: false, output: toolResponse };
  }
  if (!toolResponse || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) {
    return { changed: false, output: toolResponse };
  }

  let changed = false;
  const out = { ...toolResponse };
  for (const field of ['stdout', 'stderr', 'output', 'content']) {
    if (typeof out[field] === 'string') {
      const compacted = compactText(out[field], { ...opts, toolName });
      if (compacted !== null) {
        out[field] = compacted;
        changed = true;
      }
    }
  }
  if (out.file && typeof out.file === 'object' && !Array.isArray(out.file) && typeof out.file.content === 'string') {
    const compacted = compactText(out.file.content, { ...opts, toolName });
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
  const { changed, output } = compactToolResponse(payload?.tool_name, payload?.tool_response);
  if (!changed) return;
  fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', updatedToolOutput: output } })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { await main(); } catch {}
}
