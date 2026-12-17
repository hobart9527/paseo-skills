// Tier 1 primary-checkout write gate & Stop verification (diff-radius, churn, risk sentinel).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  realOr, isInside, readJsonObject, inspectWorktreeAt, readWorktreeBranch, readHeadShaFast,
  tierGateStateDir, sessionStateFile, sessionSnapFile, worktreeCompactLimitFromEnv, fileSig,
} from './hook-core.mjs';
import { DEFAULT_LIMIT, UNCOUNTED, EXEMPT, CHURN_EXEMPT, isTestPath, scopeKey } from './paths.mjs';
import { scanRepo } from './risk-scan.mjs';
import { findReviewSignoff } from './review-record.mjs';
import { recordEvent } from './telemetry.mjs';

const PIPELINE_HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export { DEFAULT_LIMIT, UNCOUNTED, EXEMPT, scopeKey, tierGateStateDir, sessionStateFile, worktreeCompactLimitFromEnv };
export const DEFAULT_IDLE_MS = 30 * 60 * 1000;
export const DEFAULT_TURNS = 3;
export const DEFAULT_LARGE_FILE_LINES = 800;
export const DEFAULT_LARGE_FILE_EDIT_LIMIT = 40;
export const DEFAULT_LARGE_FILE_CUMULATIVE_LIMIT = 80;
export const DEFAULT_WORKTREE_COMPACT_LIMIT = 2;
const MAX_LINE_SCAN_BYTES = 2 * 1024 * 1024;
const STATE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PROTECTED_BRANCHES = new Set(['main', 'master']);

export const TIER_RULES = [
  `仅代码改动任务先只读探查定档（问答/排障/诊断直接按目标执行）：Tier 1 ≤${DEFAULT_LIMIT} 个源文件、单一作用域、大文件改 ≤${DEFAULT_LARGE_FILE_CUMULATIVE_LIMIT} 行 → 主 checkout 做；Tier 2 >${DEFAULT_LIMIT} 个源文件、跨作用域或大文件改 >${DEFAULT_LARGE_FILE_CUMULATIVE_LIMIT} 行 → 进 linked worktree（收口必跑 tier2-verify；并行切片用 \`dispatch-slice\` → \`create_agent\` → \`land-slice\` 或 \`fanout\`）；Tier 3 ≥4 实质任务且 maxWidth≥3 且加速比≥1.6（或 maxWidth≥2 且加速比≥1.8）→ /paseo-pipeline。`,
  '边界：仅风险操作（部署、生产写入、迁移、push、merge 默认分支）要用户原话授权与回滚方案，只读诊断默认放开；风险代码（鉴权、并发幂等、schema、资金、外部写入或改弱既有测试）用异构 `anchasi` 过 risk-scan + 1 个独立 reviewer（1+1 上限），不升档、不需授权。其余见 ~/.claude/CLAUDE.md。',
].join('\n');

const TIER_2_DEF = `Tier 2：>${DEFAULT_LIMIT} 个源文件、跨作用域或大文件改 >${DEFAULT_LARGE_FILE_CUMULATIVE_LIMIT} 行 → 先隔离到 linked worktree；轻会话可自改，重/已压缩/慢规划会话冻结契约后交 gongbu（brief.mjs tier2 / /tier2-handoff → /paseo-handoff），不相交并行切片用 \`pipeline-run.mjs dispatch-slice\` → \`create_agent\` → \`land-slice\`（或预设 manifest 跑 \`fanout\` / \`execute --mode light\`），收口必跑 tier2-verify。`;
const TIER_3_DEF = 'Tier 3（重契约并发）：高业务不确定性 + 完整 OpenSpec，≥4 实质任务且满足含固定税净加速比与波宽门禁 → /paseo-pipeline；需求已明确的技术波次或审后修复波优先用 `pipeline-run.mjs fanout`。';

export function logHookError(hook, err) {
  try {
    fs.mkdirSync(tierGateStateDir(), { recursive: true });
    fs.appendFileSync(path.join(tierGateStateDir(), 'errors.log'), `${new Date().toISOString()} ${hook} ${err?.stack ?? err}\n`);
  } catch {}
}

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 }).trim();

const readHeadSha = (root) => readHeadShaFast(inspectWorktreeAt(root)) || git(root, ['rev-parse', 'HEAD']);

export function repoContext(target) {
  try {
    if (!process.env.GIT_DIR && !process.env.GIT_WORK_TREE) {
      const info = inspectWorktreeAt(target);
      if (!info) return null;
      const branch = readWorktreeBranch(info.gitDir) ?? '';
      const isPrimary = !info.isLinked;
      return { root: info.wtRoot, isPrimary, isPrimaryOnProtected: isPrimary && PROTECTED_BRANCHES.has(branch), branch };
    }
    const dir = fs.existsSync(target) && fs.statSync(target).isDirectory() ? target : path.dirname(path.resolve(target));
    const lines = git(dir, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']).split(/\r?\n/).filter(Boolean);
    if (lines.length < 3) return null;
    const [root, gitDir, commonDir] = [realOr(lines[0]), realOr(path.resolve(dir, lines[1])), realOr(path.resolve(dir, lines[2]))];
    const branch = readWorktreeBranch(gitDir) ?? (() => { try { return git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']); } catch { return ''; } })();
    const isPrimary = gitDir === commonDir;
    return { root, isPrimary, isPrimaryOnProtected: isPrimary && PROTECTED_BRANCHES.has(branch), branch };
  } catch { return null; }
}

const readState = (file) => readJsonObject(file) || {};

function writeSegment(file, state, key, next) {
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify({ ...state, [key]: next })); } catch {}
}

export function readSessionMeta(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return {};
  const raw = readState(sessionStateFile(sessionId)).__meta;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}

export function writeSessionMeta(sessionId, patch) {
  if (typeof sessionId !== 'string' || !sessionId) return {};
  const file = sessionStateFile(sessionId);
  const state = readState(file);
  const prev = state.__meta && typeof state.__meta === 'object' && !Array.isArray(state.__meta) ? state.__meta : {};
  const next = { ...prev, ...patch };
  writeSegment(file, state, '__meta', next);
  return next;
}

export function incrementCompactCount(sessionId, now = Date.now()) {
  if (typeof sessionId !== 'string' || !sessionId) return { count: 1, at: now };
  const prev = readSessionMeta(sessionId);
  const count = (Number.isInteger(prev.compactCount) && prev.compactCount >= 0 ? prev.compactCount : 0) + 1;
  writeSessionMeta(sessionId, { compactCount: count, compactAt: now });
  return { count, at: now };
}

const envInt = (name, fallback, min = 1) => {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(n) && n >= min ? n : fallback;
};
export const tierGateIdleMs = () => envInt('PIPELINE_TIER_GATE_IDLE_MS', DEFAULT_IDLE_MS, 0);

/** Fast buffer-based newline count (avoids UTF-8 decoding + array allocation on multi-MB files). */
function existingFileLineCount(target) {
  try {
    const st = fs.statSync(target);
    if (!st.isFile() || st.size === 0 || st.size > MAX_LINE_SCAN_BYTES) return 0;
    const buf = fs.readFileSync(target);
    let lines = 1;
    for (let i = 0; i < buf.length; i += 1) if (buf[i] === 0x0a) lines += 1;
    return lines;
  } catch { return 0; }
}

const isControlArtifact = (rel) => rel === 'openspec' || rel.startsWith('openspec/') || rel === '.superpowers' || rel.startsWith('.superpowers/');
const typedMap = (val, pred) => (val && typeof val === 'object' && !Array.isArray(val) ? Object.fromEntries(Object.entries(val).filter(([, v]) => pred(v))) : {});

function segment(entry, now = Date.now()) {
  const obj = entry && typeof entry === 'object' && !Array.isArray(entry) ? entry : null;
  const strings = (v) => (Array.isArray(v) ? v : []).filter((x) => typeof x === 'string');
  const at = typeof obj?.at === 'number' ? obj.at : 0;
  const fresh = at > 0 && now - at >= tierGateIdleMs();
  const list = (v) => (fresh ? [] : strings(v));
  const strMap = (v) => (fresh ? {} : typedMap(v, (x) => typeof x === 'string'));
  const numMap = (v) => (fresh ? {} : typedMap(v, (x) => typeof x === 'number' && Number.isFinite(x) && x >= 0));
  return {
    at, fresh,
    files: fresh ? [] : strings(Array.isArray(entry) ? entry : obj?.files),
    asked: list(obj?.asked), askedSigs: strMap(obj?.askedSigs), askedRules: strMap(obj?.askedRules),
    approved: list(obj?.approved), approvedRules: list(obj?.approvedRules),
    surgicalEdits: numMap(obj?.surgicalEdits), committedLargeEdits: numMap(obj?.committedLargeEdits),
    stopFiles: list(obj?.stopFiles), reported: list(obj?.reported), testFiles: list(obj?.testFiles),
    turns: fresh ? 0 : (Number.isInteger(obj?.turns) ? obj.turns : 0),
    churnReported: fresh ? false : obj?.churnReported === true,
    riskReported: fresh ? false : obj?.riskReported === true,
    riskReportedFiles: list(obj?.riskReportedFiles),
  };
}

const denyReason = (count, limit, files, scopes = []) => [
  scopes.length >= 2
    ? `本任务段已跨 ${scopes.length} 个作用域（${scopes.join('、')}），超出 Tier 1 的单一作用域限制。`
    : `本任务段已在主 checkout（main）写了 ${count} 个不同源文件，达到 Tier 1 上限 ${limit}；再写会超出 Tier 1。`,
  `已写：${files.join('、')}`,
  '先停手，按范围改走对应通道（不要继续原地写）：',
  TIER_2_DEF, TIER_3_DEF,
  '已写的改动保留在工作区，不要回滚；若选择交接，把它们列进交接内容的「当前状态」。',
  '主 checkout 已写有改动时，若用 `EnterWorktree` 建好 clean worktree 可在其内跑 `pipeline-run.mjs escalate-tier2 --into .`，或直接在主 checkout 跑 `pipeline-run.mjs escalate-tier2 <slug>` 一键无损迁入并还原主分支。',
  '这是需要用户确认的越级写入：用户若在确认框放行才继续；不要改用 Bash 等方式绕过。',
].join('\n');

const churnReason = (turns, isPrimary = true) => [
  `[tier-gate] 本任务段已连续 ${turns} 轮只重复修改此前改过的业务文件，没有推进到新文件：这不是「一次小范围改动」，是原地反复试错。`,
  '先不要再改文件。向用户汇报：反复了几轮、每轮改了什么、卡在哪里。然后择一破局：',
  '- 疑难 Bug / 视野盲区：先用 /paseo-advisor（异构第二意见）、/paseo-committee（双模型会诊）或 /diagnosing-bugs 建最小复现，不要继续盲改。',
  isPrimary
    ? '- 复杂度超预期：进 linked worktree 或用 /tier2-handoff（填 Slices 后调 /paseo-handoff）交给 worktree 里的 Agent，必写「## What was tried」。'
    : '- 复杂度超预期：把已确认事实写入 handoff-progress.md 后用 brief.mjs tier2 / /paseo-handoff 切干净切片上下文接力，必写「## What was tried」。',
  '用户明确要求继续时，才在本任务段里继续改；不要改用 Bash 等方式绕过这次汇报。',
].join('\n');

const largeFileReason = (rel, lineCount, threshold, b) => [
  `目标源文件 ${rel} 已有 ${lineCount} 行（≥${threshold} 行大文件），且本次改动已超出 Tier 1 局部微调预算（单次 ≤${b.single} 行 / 累计 ≤${b.cumulative} 行），主 checkout 原地大改易造成爆炸半径失控与上下文膨胀。`,
  '先停手，改走 Tier 2 linked worktree（若复杂度高，先跑 Stage 0/1 `prepare-author --schema paseo-tier2` + `chanpin` 生成 `baseline-facts.md`，再按切片接力或 `pipeline-run.mjs fanout` 并行）：',
  TIER_2_DEF,
  '若确实只需微调且经用户放行，请在确认框放行后继续。',
].join('\n');

export function assessTierGate({ target, sessionId, editLines, isFullWrite = false }) {
  if (process.env.PIPELINE_TIER_GATE === 'off') return { verdict: 'allow', note: 'gate off' };
  if (typeof sessionId !== 'string' || !sessionId) return { verdict: 'allow', note: 'no session id' };
  if (typeof target !== 'string' || !target) return { verdict: 'allow', note: 'no target' };

  const ctx = repoContext(target);
  if (ctx === null) return { verdict: 'allow', note: 'not a readable git repo' };
  if (!ctx.isPrimary) return { verdict: 'allow', note: 'not the primary checkout' };

  const resolvedTarget = realOr(target);
  if (!isInside(ctx.root, resolvedTarget)) return { verdict: 'allow', note: 'outside repo' };
  const rel = path.relative(ctx.root, resolvedTarget).split(path.sep).join('/');
  if (!rel) return { verdict: 'allow', note: 'outside repo' };
  if (isControlArtifact(rel)) return { verdict: 'allow', note: rel.startsWith('openspec') ? 'openspec artifact' : 'gitignored scratch artifact' };

  const file = sessionStateFile(sessionId);
  const state = readState(file);
  const now = Date.now();
  const seg = segment(state[ctx.root], now);
  let counted = seg.files.filter((f) => !EXEMPT(f));
  const trackable = (f) => !isControlArtifact(f) && (!UNCOUNTED(f) || isTestPath(f));
  let asked = seg.asked.filter(trackable);
  const askedSigs = { ...seg.askedSigs };
  const askedRules = { ...seg.askedRules };
  let approved = seg.approved.filter(trackable);
  let approvedRules = [...seg.approvedRules];
  let testFiles = [...seg.testFiles];
  let promotedThisCall = false;
  let promotedAny = false;

  for (const prevRel of [...asked]) {
    const prevTarget = prevRel === rel ? target : path.join(ctx.root, prevRel);
    if (typeof askedSigs[prevRel] === 'string' && fileSig(prevTarget) !== askedSigs[prevRel]) {
      asked = asked.filter((f) => f !== prevRel);
      delete askedSigs[prevRel];
      const rule = askedRules[prevRel];
      delete askedRules[prevRel];
      if (!approved.includes(prevRel)) approved = [...approved, prevRel];
      if (['file_limit', 'scope_cross', 'large_file'].includes(rule) && !approvedRules.includes(rule)) approvedRules = [...approvedRules, rule];
      if (UNCOUNTED(prevRel)) { if (isTestPath(prevRel) && !testFiles.includes(prevRel)) testFiles = [...testFiles, prevRel]; }
      else if (!counted.includes(prevRel)) counted = [...counted, prevRel];
      promotedAny = true;
      if (prevRel === rel) promotedThisCall = true;
    }
  }

  let surgicalEdits = { ...seg.surgicalEdits };
  const committedLargeEdits = { ...seg.committedLargeEdits };
  const keep = {
    turns: seg.turns, reported: seg.reported, churnReported: seg.churnReported,
    riskReported: seg.riskReported, riskReportedFiles: seg.riskReportedFiles,
    stopFiles: seg.stopFiles, testFiles, askedSigs, askedRules, approved, approvedRules, surgicalEdits, committedLargeEdits,
  };
  const saveSeg = (extra = {}) => writeSegment(file, state, ctx.root, { ...keep, files: counted, at: now, asked, ...extra });
  const askFor = (rule, reason) => {
    askedSigs[rel] = fileSig(target);
    askedRules[rel] = rule;
    saveSeg({ asked: asked.includes(rel) ? asked : [...asked, rel], askedSigs, askedRules });
    return { verdict: 'ask', reasonCode: rule, root: ctx.root, reason };
  };

  if (UNCOUNTED(rel)) {
    if (isTestPath(rel) && !testFiles.includes(rel)) { testFiles = [...testFiles, rel]; saveSeg({ testFiles }); }
    else if (promotedAny) saveSeg();
    return { verdict: 'allow', note: promotedThisCall ? 'already approved' : 'test/doc file not counted' };
  }

  const limit = envInt('PIPELINE_TIER_GATE_LIMIT', DEFAULT_LIMIT);
  const largeFileLines = envInt('PIPELINE_TIER_GATE_LARGE_FILE_LINES', DEFAULT_LARGE_FILE_LINES);
  const largeEditLimit = envInt('PIPELINE_TIER_GATE_LARGE_FILE_EDIT_LIMIT', DEFAULT_LARGE_FILE_EDIT_LIMIT);
  const largeCumLimit = envInt('PIPELINE_TIER_GATE_LARGE_FILE_CUMULATIVE_LIMIT', DEFAULT_LARGE_FILE_CUMULATIVE_LIMIT);
  const known = [...new Set([...counted, ...asked.filter((f) => !EXEMPT(f))])];

  const checkLargeFile = (filesToWrite) => {
    const lineCount = existingFileLineCount(target);
    if (lineCount < largeFileLines || approvedRules.includes('large_file')) return null;
    const used = (committedLargeEdits[rel] || 0) + (surgicalEdits[rel] || 0);
    if (!isFullWrite && typeof editLines === 'number' && Number.isFinite(editLines) && editLines > 0
      && editLines <= largeEditLimit && (used + editLines) <= largeCumLimit) {
      keep.surgicalEdits = surgicalEdits = { ...surgicalEdits, [rel]: (surgicalEdits[rel] || 0) + editLines };
      saveSeg({ files: filesToWrite });
      return { verdict: 'allow', note: 'surgical_large_file_edit' };
    }
    return askFor('large_file', largeFileReason(rel, lineCount, largeFileLines, { single: largeEditLimit, cumulative: largeCumLimit }));
  };

  if (counted.includes(rel)) {
    if (((surgicalEdits[rel] || 0) > 0 || (committedLargeEdits[rel] || 0) > 0) && !approved.includes(rel)) {
      const hit = checkLargeFile(counted);
      if (hit) return hit;
    }
    if (promotedAny) saveSeg();
    return { verdict: 'allow', note: promotedThisCall ? 'already approved' : 'already counted' };
  }

  const scopes = [...new Set([...known.map(scopeKey), scopeKey(rel)])].sort();
  if (known.length > 0 && scopes.length >= 2 && !approvedRules.includes('scope_cross')) return askFor('scope_cross', denyReason(known.length, limit, known, scopes));
  if (counted.length >= limit && !approvedRules.includes('file_limit')) return askFor('file_limit', denyReason(counted.length, limit, counted));

  const largeHit = checkLargeFile([...counted, rel]);
  if (largeHit) return largeHit;
  saveSeg({ files: [...counted, rel] });
  return { verdict: 'allow' };
}

function dirtySignatures(root) {
  const raw = execFileSync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000,
  });
  const parts = raw.split('\0').filter(Boolean);
  const sig = {};
  for (let i = 0; i < parts.length; i += 1) {
    const status = parts[i].slice(0, 2);
    const rel = parts[i].slice(3);
    if (status[0] === 'R' || status[0] === 'C') i += 1;
    const s = fileSig(path.join(root, rel));
    sig[rel] = s === 'missing' || s === 'nonfile' ? 'gone' : s;
  }
  return sig;
}

export function skipInjection(cwd, precomputedCtx = undefined) {
  if (typeof cwd !== 'string' || !cwd) return false;
  const ctx = precomputedCtx === undefined ? repoContext(cwd) : precomputedCtx;
  return ctx !== null && !ctx.isPrimary;
}

export function takeSnapshot({ cwd, sessionId, isHumanTurn = true, ctx: precomputedCtx } = {}) {
  if (process.env.PIPELINE_TIER_GATE === 'off' || typeof sessionId !== 'string' || !sessionId || typeof cwd !== 'string' || !cwd) return;
  const ctx = precomputedCtx === undefined ? repoContext(cwd) : precomputedCtx;
  if (ctx === null) return;
  const file = sessionStateFile(sessionId);
  const state = readState(file);
  const prev = state[ctx.root];
  let effectivePrev = prev;
  if (isHumanTurn && prev && !Array.isArray(prev)) {
    const inspected = prev.churnReported === true || (Number.isInteger(prev.turns) && prev.turns >= envInt('PIPELINE_TIER_GATE_TURNS', DEFAULT_TURNS));
    const resetRisk = prev.riskReported === true;
    if (inspected || resetRisk) {
      effectivePrev = { ...prev, ...(inspected ? { turns: 0, churnReported: false } : {}), ...(resetRisk ? { riskReported: false } : {}) };
      writeSegment(file, state, ctx.root, effectivePrev);
    }
  }
  const prevSeg = segment(effectivePrev);
  const knownFiles = [...new Set([...prevSeg.files, ...prevSeg.stopFiles, ...prevSeg.asked])];
  const snap = { root: ctx.root, head: readHeadSha(ctx.root), sig: dirtySignatures(ctx.root), knownFiles, at: Date.now() };
  fs.mkdirSync(tierGateStateDir(), { recursive: true });
  fs.writeFileSync(sessionSnapFile(sessionId), JSON.stringify(snap));
}

/** Single batched `git diff --numstat` across all candidate files (eliminates O(N) git spawns). */
function batchNumstatChurn(root, diffArgs, rels) {
  if (!rels.length) return new Map();
  try {
    const out = git(root, ['diff', '--numstat', ...diffArgs, '--', ...rels]);
    const map = new Map();
    for (const line of out.split(/\r?\n/).filter(Boolean)) {
      const [a, d, ...rest] = line.split('\t');
      const file = rest.join('\t');
      if (!file) continue;
      map.set(file, a === '-' || d === '-' ? Infinity : (Number.parseInt(a, 10) || 0) + (Number.parseInt(d, 10) || 0));
    }
    return map;
  } catch { return null; }
}

const CLAIM_RACE_GRACE_MS = 2000;
const NON_SESSION_PREFIX_RE = /^(?:tg-|tool-output-)/;

export function otherSessionsClaimedFiles(dir, currentSessionId, root, now = Date.now(), sinceAt = 0) {
  const claimed = new Set();
  const idleMs = tierGateIdleMs();
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json') || name.endsWith('.snap.json') || NON_SESSION_PREFIX_RE.test(name)) continue;
      const sid = name.slice(0, -5);
      if (sid === currentSessionId) continue;
      const full = path.join(dir, name);
      try {
        const st = fs.statSync(full);
        const age = now - st.mtimeMs;
        if (age > STATE_TTL_MS) { try { fs.unlinkSync(full); } catch {} continue; }
        if (idleMs > 0 && age >= idleMs) continue;
      } catch { continue; }
      const entry = readState(full)[root];
      if (!entry || Array.isArray(entry)) continue;
      const at = typeof entry.at === 'number' ? entry.at : 0;
      if (at > 0 && now - at < idleMs && (sinceAt <= 0 || at >= sinceAt - CLAIM_RACE_GRACE_MS)) {
        for (const field of ['files', 'asked', 'testFiles', 'stopFiles']) {
          if (Array.isArray(entry[field])) for (const f of entry[field]) claimed.add(f);
        }
      }
    }
  } catch {}
  return claimed;
}

function riskStopReason({ hits = [], testMutations = [], caveatRemovals = [] }, baseSha = 'HEAD', headSha = 'HEAD', dirtyTree = false) {
  const details = [];
  if (hits.length) details.push(`命中的风险类别：${[...new Set(hits.map((h) => h.class))].sort().join('、')}（${[...new Set(hits.map((h) => h.file))].sort().join('、')}）`);
  if (testMutations.length) details.push(`既有测试或快照/断言变更：${testMutations.map((m) => `${m.file} (${m.reason})`).join('；')}`);
  if (caveatRemovals.length) details.push(`文档/提示词安全约束削弱：${caveatRemovals.map((c) => `${c.file} (${c.reason})`).join('；')}`);
  const shaArg = dirtyTree ? '<commit-sha>' : (String(headSha || 'HEAD').slice(0, 7) || 'HEAD');
  return [
    '[tier-gate] 本轮 Tier 1 改动触发风险/断言扫描哨兵：',
    ...details,
    `风险不自动升档也无需用户授权，但收口前必须完成 \`node "${PIPELINE_HOME}"/pipeline-run.mjs risk-scan ${baseSha || 'HEAD'}\` + 1 次独立异构 reviewer（1+1 上限，用 \`anchasi\` + \`brief.mjs tier2-review\`，禁止内置 \`Agent\`）并登记结论：\`node "${PIPELINE_HOME}"/pipeline-run.mjs record-review --mode tier1 --verdict PASS|BLOCKED|HUMAN_ACCEPT --reviewer <id> --sha ${shaArg}\`${dirtyTree ? '（请先 git commit 固化 SHA 再用该 SHA 执行 record-review）' : ''}，在汇报中列出核验结论。`,
  ].join('\n');
}

export function assessStop({ cwd, sessionId }) {
  if (process.env.PIPELINE_TIER_GATE === 'off' || typeof sessionId !== 'string' || !sessionId || typeof cwd !== 'string' || !cwd) return { verdict: 'ok' };
  const snap = readState(sessionSnapFile(sessionId));
  if (!snap.root || typeof snap.sig !== 'object' || snap.sig === null) return { verdict: 'ok' };
  const ctx = repoContext(cwd);
  if (ctx === null || snap.root !== ctx.root) return { verdict: 'ok' };

  const changed = new Set();
  const current = dirtySignatures(ctx.root);
  for (const [rel, sig] of Object.entries(current)) if (snap.sig[rel] !== sig) changed.add(rel);
  const head = readHeadSha(ctx.root);
  const churnTouched = new Set(changed);
  if (head !== snap.head) {
    const committed = git(ctx.root, ['log', '--first-parent', '--no-merges', '--pretty=format:', '--name-only', '--no-renames', `${snap.head}..${head}`, '--not', '--remotes'])
      .split('\n').map((l) => l.trim()).filter(Boolean);
    for (const rel of committed) { changed.add(rel); if (!Object.hasOwn(snap.sig, rel)) churnTouched.add(rel); }
  }
  if (changed.size === 0) return { verdict: 'ok', files: [] };

  const file = sessionStateFile(sessionId);
  const state = readState(file);
  const seg = segment(state[ctx.root]);
  const asked = new Set(seg.asked);
  const approved = new Set(seg.approved);
  const claimedByOthers = otherSessionsClaimedFiles(tierGateStateDir(), sessionId, ctx.root, Date.now(), typeof snap.at === 'number' && snap.at > 0 ? snap.at : 0);
  const selfOwned = new Set([...seg.files, ...seg.stopFiles, ...seg.testFiles, ...seg.approved]);
  const ownChanged = new Set([...changed].filter((rel) => !(claimedByOthers.has(rel) && !selfOwned.has(rel))));
  if (ownChanged.size === 0) return { verdict: 'ok', files: [] };

  const business = (rel) => !EXEMPT(rel) && !UNCOUNTED(rel) && !asked.has(rel) && !approved.has(rel);
  const round = [...ownChanged].filter(business).sort();
  const combined = [...new Set([...seg.files, ...seg.stopFiles, ...round])].filter(business).sort();
  const limit = envInt('PIPELINE_TIER_GATE_LIMIT', DEFAULT_LIMIT);
  const reportedBefore = new Set(seg.reported);
  const unreported = combined.filter((rel) => !reportedBefore.has(rel));
  const fileLimitBlock = ctx.isPrimary && !seg.approvedRules.includes('file_limit') && combined.length > limit && unreported.length > 0;
  const scopes = [...new Set([...combined, ...seg.asked.filter((rel) => !EXEMPT(rel))].map(scopeKey))].sort();
  const scopeBlock = ctx.isPrimary && !seg.approvedRules.includes('scope_cross') && !fileLimitBlock && combined.length > 0 && scopes.length >= 2 && unreported.length > 0;

  const largeFileLines = envInt('PIPELINE_TIER_GATE_LARGE_FILE_LINES', DEFAULT_LARGE_FILE_LINES);
  const largeEditLimit = envInt('PIPELINE_TIER_GATE_LARGE_FILE_EDIT_LIMIT', DEFAULT_LARGE_FILE_EDIT_LIMIT);
  const largeCumLimit = envInt('PIPELINE_TIER_GATE_LARGE_FILE_CUMULATIVE_LIMIT', DEFAULT_LARGE_FILE_CUMULATIVE_LIMIT);
  const nextSurgicalEdits = { ...seg.surgicalEdits };
  const nextCommittedLargeEdits = { ...seg.committedLargeEdits };
  const stopLargeHits = [];
  if (ctx.isPrimary && !seg.approvedRules.includes('large_file')) {
    const largeCandidates = round
      .filter((rel) => !approved.has(rel) && !reportedBefore.has(rel))
      .map((rel) => ({ rel, lines: existingFileLineCount(path.join(ctx.root, rel)) }))
      .filter((x) => x.lines >= largeFileLines);
    if (largeCandidates.length) {
      const rels = largeCandidates.map((x) => x.rel);
      const committedMap = head !== snap.head ? batchNumstatChurn(ctx.root, [snap.head, head], rels) : new Map();
      const workingMap = batchNumstatChurn(ctx.root, [head], rels);
      for (const { rel, lines } of largeCandidates) {
        if (committedMap === null || workingMap === null) { stopLargeHits.push({ rel, lines, changed: Infinity }); continue; }
        const prevCommitted = nextCommittedLargeEdits[rel] || 0;
        const workingDelta = workingMap.get(rel) ?? 0;
        const nextCommitted = head !== snap.head ? prevCommitted + (committedMap.get(rel) ?? 0) : prevCommitted;
        const nextWorking = head !== snap.head ? workingDelta : Math.max(nextSurgicalEdits[rel] || 0, workingDelta);
        nextCommittedLargeEdits[rel] = nextCommitted;
        nextSurgicalEdits[rel] = nextWorking;
        if (nextCommitted + nextWorking > largeCumLimit) stopLargeHits.push({ rel, lines, changed: nextCommitted + nextWorking });
      }
    }
  }
  const largeFileBlock = ctx.isPrimary && !fileLimitBlock && !scopeBlock && stopLargeHits.length > 0;

  const turnLimit = envInt('PIPELINE_TIER_GATE_TURNS', DEFAULT_TURNS);
  const churnRound = [...ownChanged].filter((rel) => !EXEMPT(rel) && !UNCOUNTED(rel) && churnTouched.has(rel) && !CHURN_EXEMPT(rel));
  const previouslyTouched = new Set(Array.isArray(snap.knownFiles) ? snap.knownFiles : [...seg.files, ...seg.stopFiles, ...seg.asked]);
  const fresh = churnRound.filter((rel) => !previouslyTouched.has(rel));
  const turnsAfter = churnRound.length === 0 ? seg.turns : (fresh.length > 0 ? 1 : seg.turns + 1);
  const churnBlock = turnsAfter >= turnLimit && churnRound.length > 0 && fresh.length === 0 && !seg.churnReported;

  let riskFindings = null;
  let riskBlock = false;
  const dirtyTree = Object.keys(current).length > 0;
  const tier1Signoff = !dirtyTree && head !== snap.head ? findReviewSignoff({ cwd: ctx.root, sha: head, mode: 'tier1' }) : null;
  const reportedRiskFiles = new Set(seg.riskReportedFiles);
  const shouldFlagRisk = (f) => ownChanged.has(f) && !(reportedRiskFiles.has(f) && !churnTouched.has(f));
  if (ctx.isPrimary && !fileLimitBlock && !scopeBlock && !largeFileBlock && !churnBlock && !seg.riskReported
    && ownChanged.size > 0 && !['PASS', 'HUMAN_ACCEPT'].includes(tier1Signoff?.verdict)) {
    try {
      const scan = scanRepo({ cwd: ctx.root, base: snap.head, workingTree: true });
      const hits = scan.hits.filter((i) => shouldFlagRisk(i.file));
      const testMutations = scan.testMutations.filter((i) => shouldFlagRisk(i.file));
      const caveatRemovals = (scan.caveatRemovals || []).filter((i) => shouldFlagRisk(i.file));
      if (hits.length || testMutations.length || caveatRemovals.length) { riskFindings = { hits, testMutations, caveatRemovals }; riskBlock = true; }
    } catch {}
  }

  const block = fileLimitBlock || scopeBlock || largeFileBlock || churnBlock || riskBlock;
  const nextReported = [...new Set([...seg.reported, ...(fileLimitBlock || scopeBlock ? combined : []), ...(largeFileBlock ? stopLargeHits.map((i) => i.rel) : [])])];
  const newlyReportedRisk = riskBlock
    ? [...riskFindings.hits.map((h) => h.file), ...riskFindings.testMutations.map((m) => m.file), ...riskFindings.caveatRemovals.map((c) => c.file)]
    : [];
  const updateStopFields = round.length > 0 || churnRound.length > 0;
  if (updateStopFields || fileLimitBlock || scopeBlock || largeFileBlock || riskBlock) {
    const baseSeg = updateStopFields
      ? { files: seg.files, stopFiles: combined.filter((r) => !seg.files.includes(r)), asked: seg.asked, askedRules: seg.askedRules, approvedRules: seg.approvedRules, testFiles: [...seg.testFiles], surgicalEdits: nextSurgicalEdits, committedLargeEdits: nextCommittedLargeEdits }
      : { ...seg, surgicalEdits: nextSurgicalEdits, committedLargeEdits: nextCommittedLargeEdits };
    writeSegment(file, state, ctx.root, {
      ...baseSeg, askedSigs: seg.askedSigs, approved: seg.approved, at: Date.now(), turns: turnsAfter,
      reported: nextReported, churnReported: seg.churnReported || churnBlock,
      riskReported: seg.riskReported || riskBlock, riskReportedFiles: [...new Set([...seg.riskReportedFiles, ...newlyReportedRisk])],
    });
  }

  if (!block) return { verdict: 'ok', files: round };
  const stopLimitReason = (headline, note) => [
    headline, `本轮改动：${round.join('、') || '（无新增，是上一轮累计）'}`, `累计：${combined.join('、')}`,
    '不要再改文件，也不要回滚。先向用户汇报：这次已越出 Tier 1，是否未先探查定界；然后请用户决定由主会话进 worktree（Tier 2）、委派（/tier2-handoff → /paseo-handoff）、走 Tier 3（/paseo-pipeline）或明确放行。',
    ...(note ? [note] : []),
  ].join('\n');
  const reason = [
    fileLimitBlock ? stopLimitReason(`[tier-gate] 本任务段在主 checkout（main）上已改动 ${combined.length} 个业务文件，超过 Tier 1 上限 ${limit}，且未经确认。`, '（若其中有文件不是你改的，例如用户或其他会话同时在改，说明这一点即可。）') : '',
    scopeBlock ? stopLimitReason(`[tier-gate] 本任务段在主 checkout（main）上已跨 ${scopes.length} 个作用域（${scopes.join('、')}），超出 Tier 1 的「单目录小范围」，且未经确认。`) : '',
    largeFileBlock ? `[tier-gate] 本轮通过 Bash 改动了大文件：\n${stopLargeHits.map((i) => largeFileReason(i.rel, i.lines, largeFileLines, { single: largeEditLimit, cumulative: largeCumLimit })).join('\n')}` : '',
    churnBlock ? churnReason(turnsAfter, ctx.isPrimary) : '',
    riskBlock ? riskStopReason(riskFindings, snap.head, head, dirtyTree) : '',
  ].filter(Boolean).join('\n\n');
  const reportedFiles = (fileLimitBlock || scopeBlock || churnBlock) ? combined : [...ownChanged].sort();
  const reasonCode = [fileLimitBlock && 'file_limit', scopeBlock && 'scope_cross', largeFileBlock && 'large_file', churnBlock && 'churn', riskBlock && 'risk_sentinel'].find(Boolean);
  recordEvent('tier_stop', { verdict: 'block', reasonCode, tier: ctx.isPrimary ? '1' : '2', count: reportedFiles.length }, { cwd: ctx.root });
  return { verdict: 'block', reasonCode, files: reportedFiles, reason };
}
