#!/usr/bin/env node
// PostToolUse hard guard: O(1) output compaction (>8KB Bash / >48KB Read) + step-budget brake.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { emitTelemetry, inspectWorktreeAt, readLatestContextUsage, readStdinJson, readJsonObject, readEffectiveTaskGuard, readSessionActiveWorktree, recordSessionActiveWorktree, readWorktreeBranch, tierGateStateDir } from '../lib/hook-core.mjs';
import { readChangeStateField } from '../lib/change-state.mjs';
import { scanRepo } from '../lib/risk-scan.mjs';
import { readReviewLedger, isNonBehavioralReviewDescendant } from '../lib/review-record.mjs';

const [DEFAULT_MAX_BYTES, READ_DEFAULT_MAX_BYTES, MIN_MAX_BYTES, MAX_MAX_BYTES] = [8192, 49152, 2048, 65536];
const [SPILL_TTL_MS, COMPACT_RESET_TOKENS, READ_REPEAT_WARN_COUNT, BASH_SEARCH_WARN_COUNT, SESSION_HYGIENE_TOKENS] = [86400_000, 70_000, 4, 6, 220_000];
const [DEFAULT_SOFT_STEP_BUDGET, DEFAULT_STRONG_STEP_BUDGET, DEFAULT_HARD_STEP_BUDGET] = [60, 90, 120];
const SUPPORTED_TOOLS = new Set(['Bash', 'Read', 'Grep']);
const BASH_READ_CMD_RE = /(?:^|[;&|(\s])(?:sed|cat|rg|grep|head|tail)\b/;
const BASH_SEARCH_LEAD_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*)(?:rg|grep|find)\b/;
const BASH_RAW_READ_LEAD_RE = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+)*)(?:sed\s+-n|cat|head|tail)\b/;
const BASH_GIT_COMMIT_RE = /(?:^|[;&|\n])\s*(?:[A-Za-z_]\w*=\S*\s+)*git\b[^\n;&|]*\bcommit\b/;
const BASH_TIER2_SHIP_RE = /\btier2-ship\b/;
const BASH_RAW_READ_WARN_EVERY = 10;
const FAILURE_LINE_RE = /(?:✖|✗|FAIL\b|FAILED\b|ERROR\b|AssertionError|TypeError|ReferenceError|SyntaxError|Traceback|panic:|error TS\d+|BLOCK\b|npm ERR!|ELIFECYCLE|exit code [1-9])/i;
const PASSING_NOISE_RE = /^\s*(?:✔|✓|PASS\b|ok \d+|--- PASS:)/;

const defaultSpillDir = () => process.env.PIPELINE_TOOL_OUT_DIR || path.join(os.tmpdir(), 'paseo-tool-out');
const stateFileFor = (sid) => path.join(tierGateStateDir(), `tool-output-${crypto.createHash('sha1').update(String(sid)).digest('hex').slice(0, 16)}.json`);
const bashReadHint = (cmd) => (typeof cmd === 'string' && BASH_READ_CMD_RE.test(cmd) ? '[paseo-tool-out: Bash file reads are truncated at 8KB; use native Read(file_path, offset, limit) or Grep.]' : '');

function parseEnvInt(name, fallback) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === '0' || raw === 'off' || raw === 'false') return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function resolveWatermark(name, model, ratio) {
  const raw = String(process.env[name] ?? '').trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'off' || raw === 'false') return 0;
  if (raw !== 'auto') { const n = Number.parseInt(raw, 10); return Number.isInteger(n) && n > 0 ? n : 0; }
  const cfg = readJsonObject(process.env.PIPELINE_CLAUDE_SETTINGS || path.join(os.homedir(), '.claude', 'settings.json'));
  const ms = cfg?.modelSettings && typeof cfg.modelSettings === 'object' ? cfg.modelSettings : {};
  const key = typeof model === 'string' && model.trim() ? model.trim() : '';
  const win = Number(ms[key]?.autoCompactWindow ?? ms[key.toLowerCase()]?.autoCompactWindow) || 200_000;
  return Math.round(Math.max(80_000, win - 33_000) * ratio);
}

export function evaluateInTurnReminders({ sessionId, transcriptPath, toolName, toolInput, toolResponse, cwd } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return { contexts: [] };
  const [softSteps, strongSteps, hardSteps] = [
    parseEnvInt('PIPELINE_WORKER_SOFT_STEPS', DEFAULT_SOFT_STEP_BUDGET),
    parseEnvInt('PIPELINE_WORKER_STRONG_STEPS', DEFAULT_STRONG_STEP_BUDGET),
    parseEnvInt('PIPELINE_WORKER_HARD_STEPS', DEFAULT_HARD_STEP_BUDGET),
  ];
  const isRead = toolName === 'Read' && typeof toolInput?.file_path === 'string' && Boolean(toolInput.file_path.trim());
  const bashCmd = toolName === 'Bash' && typeof toolInput?.command === 'string' ? toolInput.command : '';
  const isBashSearch = Boolean(bashCmd) && bashCmd.split(/&&|;|\n/).some((s) => BASH_SEARCH_LEAD_RE.test(s.trim()));
  const isBashRawRead = Boolean(bashCmd) && bashCmd.split(/&&|;|\n/).some((s) => BASH_RAW_READ_LEAD_RE.test(s.trim()));
  const isGitCommit = Boolean(bashCmd) && BASH_GIT_COMMIT_RE.test(bashCmd);
  const isTier2Ship = Boolean(bashCmd) && BASH_TIER2_SHIP_RE.test(bashCmd);
  const trackStep = typeof toolName === 'string' && Boolean(toolName.trim());
  const { tokens, model } = transcriptPath ? readLatestContextUsage(transcriptPath) : { tokens: null, model: null };
  const [warnTokens, stopTokens] = [resolveWatermark('PIPELINE_IN_TURN_WARN_TOKENS', model, 0.72), resolveWatermark('PIPELINE_IN_TURN_STOP_TOKENS', model, 0.88)];
  if (!warnTokens && !stopTokens && !isRead && !isBashSearch && !isBashRawRead && !isGitCommit && !isTier2Ship && !trackStep) return { contexts: [] };
  if (!tokens && !isRead && !isBashSearch && !isBashRawRead && !isGitCommit && !isTier2Ship && !trackStep) return { contexts: [] };

  const file = stateFileFor(sessionId);
  const loaded = readJsonObject(file) || {};
  const prevTokens = typeof loaded.lastTokens === 'number' ? loaded.lastTokens : null;
  const compactDrop = Boolean(tokens) && (loaded.warnEmitted === true || loaded.stopEmitted === true || (prevTokens !== null && prevTokens >= COMPACT_RESET_TOKENS)) && (tokens < COMPACT_RESET_TOKENS || (prevTokens !== null && prevTokens - tokens >= 60_000));
  const compactionCount = (Number(loaded.compactionCount) || 0) + (compactDrop ? 1 : 0);
  const state = compactDrop
    ? {
      warnEmitted: false, stopEmitted: false, readCounts: {}, readReminded: {}, bashSearchCount: 0, bashSearchReminded: false,
      bashRawReadCount: 0, unboundRadarReminded: {}, gateRadarReminded: {},
      compactionCount,
      lastBranch: typeof loaded.lastBranch === 'string' ? loaded.lastBranch : '',
      sessionHygieneReminded: loaded.sessionHygieneReminded === true,
      toolCallCount: Number(loaded.toolCallCount) || 0,
      budgetSoftReminded: loaded.budgetSoftReminded === true, budgetStrongReminded: loaded.budgetStrongReminded === true, budgetHardReminded: loaded.budgetHardReminded === true,
      lastTokens: tokens,
    }
    : {
      warnEmitted: loaded.warnEmitted === true, stopEmitted: loaded.stopEmitted === true,
      readCounts: loaded.readCounts && typeof loaded.readCounts === 'object' ? loaded.readCounts : {},
      readReminded: loaded.readReminded && typeof loaded.readReminded === 'object' ? loaded.readReminded : {},
      bashSearchCount: Number(loaded.bashSearchCount) || 0, bashSearchReminded: loaded.bashSearchReminded === true,
      bashRawReadCount: Number(loaded.bashRawReadCount) || 0,
      unboundRadarReminded: loaded.unboundRadarReminded && typeof loaded.unboundRadarReminded === 'object' ? loaded.unboundRadarReminded : {},
      gateRadarReminded: loaded.gateRadarReminded && typeof loaded.gateRadarReminded === 'object' ? loaded.gateRadarReminded : {},
      compactionCount,
      lastBranch: typeof loaded.lastBranch === 'string' ? loaded.lastBranch : '',
      sessionHygieneReminded: loaded.sessionHygieneReminded === true,
      toolCallCount: Number(loaded.toolCallCount) || 0, budgetSoftReminded: loaded.budgetSoftReminded === true, budgetStrongReminded: loaded.budgetStrongReminded === true, budgetHardReminded: loaded.budgetHardReminded === true,
      lastTokens: tokens || prevTokens,
    };

  const sessionWt = readSessionActiveWorktree(sessionId);
  const cwdWt = cwd ? inspectWorktreeAt(cwd) : null;
  const wt = (cwdWt?.isLinked ? cwdWt : null) || (sessionWt ? inspectWorktreeAt(sessionWt) : null) || cwdWt;
  const activeGuard = wt?.isLinked ? readEffectiveTaskGuard(wt.gitDir) : null;
  const isWorkerScope = Boolean(activeGuard);
  const contexts = [];
  let changed = compactDrop || (tokens && prevTokens !== tokens);
  const k = tokens ? Math.round(tokens / 1000) : 0;
  if (tokens && stopTokens && tokens >= stopTokens && !state.stopEmitted) {
    state.stopEmitted = state.warnEmitted = changed = true;
    contexts.push(`[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens，逼近自动压缩线。立即停止大范围读文件/搜索，先收口输出结论。`);
  } else if (tokens && warnTokens && tokens >= warnTokens && !state.warnEmitted) {
    state.warnEmitted = changed = true;
    contexts.push(isWorkerScope
      ? `[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens。优先缩小读取范围并准备收敛输出结论（不要在受限切片内派生子代理）。`
      : `[context-watermark·turn] 当前单回合上下文已达 ~${k}K tokens。若还有独立模块待查，改用并行 Agent(Explore) 隔离上下文，或现在开始收敛并输出结论。`);
  }
  if (trackStep) {
    state.toolCallCount += 1;
    changed = true;
    if (isWorkerScope || !wt) {
      if (hardSteps > 0 && state.toolCallCount >= hardSteps && !state.budgetHardReminded) {
        state.budgetHardReminded = state.budgetStrongReminded = state.budgetSoftReminded = true;
        contexts.push(`[budget-guard] 本会话已累计执行 ${state.toolCallCount} 次工具调用（触及强收敛预算 ${hardSteps}）：立即停止继续探索，对已验证增量做 checkpoint commit（同 worktree 租约 worker 仅汇报已改文件）并交回父编排者 handoff。`);
        emitTelemetry({ event: 'step_budget_exceeded', count: state.toolCallCount, ...(cwd ? { cwd } : {}) });
      } else if (strongSteps > 0 && state.toolCallCount >= strongSteps && !state.budgetStrongReminded) {
        state.budgetStrongReminded = state.budgetSoftReminded = true;
        contexts.push(`[budget-guard] 本会话已累计执行 ${state.toolCallCount} 次工具调用（强预警线 ${strongSteps}）：立即对已验证增量做 checkpoint commit（租约 worker 不提交），准备收敛并交回父编排者。`);
      } else if (softSteps > 0 && state.toolCallCount >= softSteps && !state.budgetSoftReminded) {
        state.budgetSoftReminded = true;
        contexts.push(`[budget-guard] 本会话已累计执行 ${state.toolCallCount} 次工具调用（预警线 ${softSteps}）：切回仅跑变更直接影响的窄测试，收敛实现。`);
      }
    } else if (wt?.isLinked && hardSteps > 0 && state.toolCallCount >= hardSteps && !state.budgetHardReminded) {
      // Main feat/* interactive session: gentle Phase checkpoint reminder, never tell it to hand back to a non-existent parent.
      state.budgetHardReminded = state.budgetStrongReminded = state.budgetSoftReminded = true;
      contexts.push(`[phase-checkpoint] 当前 feat/* 主会话已累计执行 ${state.toolCallCount} 次工具调用：建议做一次 Phase checkpoint commit 或运行窄测试确认进展。`);
    }
  }
  if (isRead) {
    const fp = toolInput.file_path.trim();
    const readKey = `${fp}:${toolInput.offset ?? ''}:${toolInput.limit ?? ''}`;
    const count = (Number(state.readCounts[readKey]) || 0) + 1;
    state.readCounts[readKey] = count; changed = true;
    if (count >= READ_REPEAT_WARN_COUNT && state.readReminded[readKey] !== true) {
      state.readReminded[readKey] = true;
      contexts.push(`[read-guard] 同一文件/区间已在本会话重复 Read ${count} 次：${fp}。只读必要行段，避免重复扫全文件。`);
    }
  }
  if (isBashSearch) {
    state.bashSearchCount += 1; changed = true;
    if (state.bashSearchCount >= BASH_SEARCH_WARN_COUNT && !state.bashSearchReminded) {
      state.bashSearchReminded = true;
      contexts.push(`[bash-search-guard] 本会话已通过 Bash 执行 ${state.bashSearchCount} 次检索；改用原生并行 Grep / Glob 工具。`);
    }
  }
  if (isBashRawRead) {
    state.bashRawReadCount += 1; changed = true;
    if (state.bashRawReadCount % BASH_RAW_READ_WARN_EVERY === 0) {
      contexts.push(`[bash-read-guard] 本会话已通过 Bash 读取文件 ${state.bashRawReadCount} 次；建议改用原生 Read(offset, limit)/Grep，测试命令优先复用 .paseo/harness.json。`);
    }
  }
  if (isGitCommit) {
    const outStr = typeof toolResponse === 'string' ? toolResponse : JSON.stringify(toolResponse || {});
    const failedCommit = /(?:nothing to commit|fatal:|error:|aborting commit)/i.test(outStr);
    if (!failedCommit) {
      const cdMatch = bashCmd.match(/(?:^|[;&|\n])\s*cd\s+("[^"]+"|'[^']+'|\S+)/);
      const explicitCd = cdMatch ? path.resolve(cwd || process.cwd(), cdMatch[1].replace(/^['"]|['"]$/g, '')) : '';
      const gitCMatch = bashCmd.match(/\bgit\s+(?:[^\n;&|]*?\s)?-C\s+("[^"]+"|'[^']+'|\S+)(?=[^\n;&|]*\bcommit\b)/);
      const gitCDir = gitCMatch ? gitCMatch[1].replace(/^['"]|['"]$/g, '') : '';
      const targetDir = gitCDir
        ? path.resolve(explicitCd || cwd || process.cwd(), gitCDir)
        : (explicitCd || wt?.wtRoot || cwd || '');
      const commitWt = targetDir ? inspectWorktreeAt(targetDir) : null;
      if (commitWt?.isLinked) {
        recordSessionActiveWorktree(sessionId, commitWt.wtRoot);
        const branch = readWorktreeBranch(commitWt.gitDir) || '';
        const hasBinding = Boolean(readChangeStateField(commitWt.gitDir, 'binding'));
        if (branch && !['main', 'master'].includes(branch)) {
          const baseRes = spawnSync('git', ['-C', commitWt.wtRoot, 'rev-parse', '--verify', '--quiet', 'refs/heads/main'], { encoding: 'utf8', timeout: 2000 });
          const baseBranch = baseRes.status === 0 ? 'main' : 'master';
          const headRes = spawnSync('git', ['-C', commitWt.wtRoot, 'rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8', timeout: 2000 });
          const headSha = headRes.status === 0 ? headRes.stdout.trim() : '';
          const diffRes = spawnSync('git', ['-C', commitWt.wtRoot, 'diff', '--name-only', `${baseBranch}...HEAD`], { encoding: 'utf8', timeout: 2000 });
          const srcFiles = diffRes.status === 0
            ? diffRes.stdout.split(/\r?\n/).filter((f) => f && !/\.(?:md|mdx)$/i.test(f) && !f.startsWith('openspec/') && !/(?:^|\/)(?:test|tests|__tests__|spec|e2e)\//i.test(f))
            : [];
          if (!hasBinding && !state.unboundRadarReminded[branch] && srcFiles.length > 5) {
            state.unboundRadarReminded[branch] = true;
            changed = true;
            contexts.push(`[contract-radar] 分支 ${branch} 已修改 ${srcFiles.length} 个源文件且未绑定契约。请补 run \`pipeline-run.mjs bind-change <name> --adopt-existing --reason "<text>"\`（或轻量豁免 \`bind-change --none "<reason>"\`），收口前跑 \`tier2-verify ${baseBranch} --auto-verify --closure\`。`);
            emitTelemetry({ event: 'unbound_feature_drift', verdict: 'advisory', branch, sourceFiles: srcFiles.length, cwd: commitWt.wtRoot });
          }
          // ADR-0019 outer gate radar: always scan risk on commit (even when bound --none!) and warn if tip is unsigned.
          if (headSha && !state.gateRadarReminded[headSha] && !/^(?:slice|task)\//i.test(branch)) {
            try {
              const scanned = scanRepo({ cwd: commitWt.wtRoot, base: baseBranch, head: headSha, trackedOnly: true });
              if (scanned.reviewRequired) {
                const entries = readReviewLedger([commitWt.commonDir, commitWt.gitDir]);
                const signed = entries.some((e) => e.mode === 'tier2'
                  && ['PASS', 'HUMAN_ACCEPT'].includes(String(e.verdict || '').toUpperCase())
                  && (!e.branch || e.branch === branch)
                  && (String(e.sha || '').toLowerCase() === headSha.toLowerCase() || isNonBehavioralReviewDescendant(commitWt.wtRoot, e.sha, headSha)));
                if (!signed) {
                  state.gateRadarReminded[headSha] = true;
                  changed = true;
                  const clsLabel = scanned.reviewTriggers?.length
                    ? scanned.reviewTriggers.join(',')
                    : [...(scanned.classes || []), ...(scanned.testMutations?.length ? ['oracle'] : [])].join(',');
                  contexts.push(`[gate-radar] 分支 ${branch} tip ${headSha.slice(0, 7)} 命中审查触发 (${clsLabel || 'review-required'}, ${srcFiles.length} src) 且未通过 anchasi 审查；合入前请调用 \`slice_review\`（切勿直接汇报就绪或裸 merge）。`);
                  emitTelemetry({ event: 'gate_radar', verdict: 'review_required', branch, sha: headSha.slice(0, 12), classes: scanned.classes || [], reviewTriggers: scanned.reviewTriggers || [], sourceFiles: srcFiles.length, cwd: commitWt.wtRoot });
                }
              }
            } catch {}
          }
        }
      }
    }
  }
  const activeBranch = wt?.gitDir ? (readWorktreeBranch(wt.gitDir) || '') : '';
  const isFileCheckout = Boolean(bashCmd) && /\bgit\s+(?:[^\n;&|]*?\s)?checkout\b[^\n;&|]*\s--\s/.test(bashCmd);
  const switchMatch = (!activeBranch && bashCmd && !isFileCheckout)
    ? bashCmd.match(/\bgit\s+(?:[^\n;&|]*?\s)?(?:switch|checkout)\s+(?:-[cCbB]\s+)?("[^"]+"|'[^']+'|[^\s;&|]+)/)
    : null;
  const switchedTarget = switchMatch && !switchMatch[1].startsWith('-') ? switchMatch[1].replace(/^['"]|['"]$/g, '') : '';
  const observedBranch = activeBranch || (switchedTarget && !['--', 'HEAD'].includes(switchedTarget) ? switchedTarget : '');
  if (observedBranch && observedBranch !== state.lastBranch) {
    const branchSwitched = Boolean(state.lastBranch && !['main', 'master'].includes(observedBranch));
    state.lastBranch = observedBranch;
    changed = true;
    if (!isWorkerScope && !state.sessionHygieneReminded && branchSwitched && ((tokens && tokens >= SESSION_HYGIENE_TOKENS) || state.compactionCount >= 1)) {
      state.sessionHygieneReminded = true;
      contexts.push(`[session-hygiene] 当前会话上下文已膨胀（~${k}K tokens，压缩 ${state.compactionCount} 次）且已切至新分支 ${observedBranch}，建议新开会话开始下一项 Change，避免压缩忘规则与高额缓存重播。`);
    }
  }
  if (!isWorkerScope && !state.sessionHygieneReminded && ((tokens && tokens >= SESSION_HYGIENE_TOKENS) || state.compactionCount >= 1) && (isTier2Ship || (isGitCommit && state.compactionCount >= 1))) {
    state.sessionHygieneReminded = true;
    changed = true;
    contexts.push(`[session-hygiene] 当前会话上下文已膨胀（~${k}K tokens，压缩 ${state.compactionCount} 次），本 Change 收口后建议新开会话做下一项，避免压缩忘规则与高额缓存重播。`);
  }
  if (changed) try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(state)); } catch {}
  return { contexts };
}

function resolveMaxBytes(override, toolName = 'Bash') {
  const fallback = toolName === 'Read' ? READ_DEFAULT_MAX_BYTES : DEFAULT_MAX_BYTES;
  const envRaw = toolName === 'Read' ? (process.env.PIPELINE_TOOL_OUT_READ_MAX_BYTES ?? process.env.PIPELINE_TOOL_OUT_MAX_BYTES) : process.env.PIPELINE_TOOL_OUT_MAX_BYTES;
  const raw = Number(override ?? envRaw ?? fallback);
  return Number.isFinite(raw) ? Math.max(MIN_MAX_BYTES, Math.min(MAX_MAX_BYTES, Math.floor(raw))) : fallback;
}

function spillRawOutput(raw, spillDir) {
  fs.mkdirSync(spillDir, { recursive: true, mode: 0o700 });
  try {
    const now = Date.now();
    let checked = 0;
    for (const name of fs.readdirSync(spillDir)) {
      if (checked++ >= 50 || !name.endsWith('.log')) continue;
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
  return fromEnd ? buf.subarray(buf.length - maxBytes).toString('utf8').replace(/^�+/, '') : buf.subarray(0, maxBytes).toString('utf8').replace(/�+$/, '');
};

function joinLinesBounded(lines, budgetBytes, fromEnd = false) {
  if (budgetBytes <= 0 || !lines.length) return '';
  const kept = [];
  let used = 0;
  for (const line of fromEnd ? [...lines].reverse() : lines) {
    const b = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0);
    if (used + b > budgetBytes) return kept.length ? (fromEnd ? kept.reverse() : kept).join('\n') : sliceUtf8(line, budgetBytes, fromEnd);
    kept.push(line); used += b;
  }
  return (fromEnd ? kept.reverse() : kept).join('\n');
}

function compactBashText(raw, maxBytes, rawBytes, spillPath, hint = '') {
  const lines = raw.split('\n');
  const tailStart = Math.max(20, lines.length - 30);
  const strippedPassCount = lines.filter((l) => PASSING_NOISE_RE.test(l)).length;
  const nonPass = (arr) => arr.filter((l) => !PASSING_NOISE_RE.test(l));
  const [headLines, midLines, seenIdx] = [nonPass(lines.slice(0, 20)), [], new Set()];
  let tailLines = nonPass(lines.slice(tailStart));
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
  const [headPart, tailPart] = [joinLinesBounded(headLines, Math.floor(bodyBudget * 0.28), false), joinLinesBounded(tailLines, Math.floor(bodyBudget * 0.42), true)];
  const midPart = midLines.length ? joinLinesBounded(midLines, Math.max(0, bodyBudget - Buffer.byteLength(headPart, 'utf8') - Buffer.byteLength(tailPart, 'utf8') - 80), false) : '';

  const parts = [];
  if (headPart) parts.push(headPart);
  if (midPart) parts.push(`... [${strippedPassCount} passing lines stripped; diagnostics extracted] ...\n${midPart}`);
  else if (strippedPassCount > 0 || tailStart > 20) parts.push(`... [${strippedPassCount} passing lines stripped; ${Math.max(0, tailStart - 20)} middle lines omitted] ...`);
  if (tailPart) parts.push(tailPart);

  let body = parts.join('\n');
  const maxBodyBytes = Math.max(128, maxBytes - Buffer.byteLength(makeFooter(maxBytes), 'utf8'));
  if (Buffer.byteLength(body, 'utf8') > maxBodyBytes) body = sliceUtf8(body, maxBodyBytes, true);
  const exactFooter = makeFooter(Math.min(maxBytes, Buffer.byteLength(body, 'utf8') + Buffer.byteLength(makeFooter(maxBytes), 'utf8')));
  const candidate = `${body}${exactFooter}`;
  if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) return candidate;
  const trimmed = sliceUtf8(body, Math.max(64, maxBytes - Buffer.byteLength(exactFooter, 'utf8')), true);
  return `${trimmed}${makeFooter(Buffer.byteLength(trimmed, 'utf8') + Buffer.byteLength(exactFooter, 'utf8'))}`;
}

function compactHeadTailText(raw, maxBytes, rawBytes, spillPath) {
  const lines = raw.split('\n');
  const makeMarker = (ol, ob) => `\n... [omitted ${ol} lines / ${ob} bytes; use Read with offset/limit or inspect full output: ${spillPath}] ...\n`;
  const avail = Math.max(256, maxBytes - Buffer.byteLength(makeMarker(lines.length, rawBytes), 'utf8') - 16);
  const [headPart, tailPart] = [joinLinesBounded(lines, Math.floor(avail * 0.45), false), joinLinesBounded(lines, Math.floor(avail * 0.45), true)];
  const marker = makeMarker(Math.max(0, lines.length - (headPart ? headPart.split('\n').length : 0) - (tailPart ? tailPart.split('\n').length : 0)), Math.max(0, rawBytes - Buffer.byteLength(headPart, 'utf8') - Buffer.byteLength(tailPart, 'utf8')));
  const out = `${headPart}${marker}${tailPart}`;
  if (Buffer.byteLength(out, 'utf8') <= maxBytes) return out;
  const rem = Math.max(64, maxBytes - Buffer.byteLength(marker, 'utf8'));
  return `${sliceUtf8(headPart, Math.floor(rem * 0.5), false)}${marker}${sliceUtf8(tailPart, rem - Math.floor(rem * 0.5), true)}`;
}

export function compactText(raw, { maxBytes = undefined, toolName = 'Bash', spillDir = defaultSpillDir(), hint = '' } = {}) {
  if (typeof raw !== 'string') return null;
  const [limit, rawBytes] = [resolveMaxBytes(maxBytes, toolName), Buffer.byteLength(raw, 'utf8')];
  if (rawBytes <= limit) return null;
  let spillPath = '(spill write failed)';
  try { spillPath = spillRawOutput(raw, spillDir); } catch {}
  const out = toolName === 'Bash' ? compactBashText(raw, limit, rawBytes, spillPath, hint) : compactHeadTailText(raw, limit, rawBytes, spillPath);
  return Buffer.byteLength(out, 'utf8') < rawBytes ? out : null;
}

export function compactToolResponse(toolName, toolResponse, opts = {}) {
  if (!SUPPORTED_TOOLS.has(toolName)) return { changed: false, output: toolResponse };
  const compactOpts = toolName === 'Bash' ? { ...opts, hint: typeof opts.hint === 'string' && opts.hint ? opts.hint : bashReadHint(opts.command) } : opts;
  if (typeof toolResponse === 'string') {
    const compacted = compactText(toolResponse, { ...compactOpts, toolName });
    return compacted !== null ? { changed: true, output: compacted } : { changed: false, output: toolResponse };
  }
  if (!toolResponse || typeof toolResponse !== 'object' || Array.isArray(toolResponse)) return { changed: false, output: toolResponse };
  let changed = false;
  const out = { ...toolResponse };
  for (const field of ['stdout', 'stderr', 'output', 'content']) {
    if (typeof out[field] === 'string') { const c = compactText(out[field], { ...compactOpts, toolName }); if (c !== null) { out[field] = c; changed = true; } }
  }
  if (out.file && typeof out.file === 'object' && !Array.isArray(out.file) && typeof out.file.content === 'string') {
    const c = compactText(out.file.content, { ...compactOpts, toolName });
    if (c !== null) { out.file = { ...out.file, content: c }; changed = true; }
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
  const contexts = typeof toolName === 'string' && toolName.trim() ? evaluateInTurnReminders({ sessionId: payload.session_id, transcriptPath: payload.transcript_path, toolName, toolInput: payload.tool_input, toolResponse: payload.tool_response, cwd: typeof payload.cwd === 'string' ? payload.cwd : undefined }).contexts : [];
  if (!changed && !contexts.length) return;
  fs.writeSync(1, `${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', ...(changed ? { updatedToolOutput: output } : {}), ...(contexts.length ? { additionalContext: contexts.join('\n') } : {}) } })}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  try { await main(); } catch {}
}
