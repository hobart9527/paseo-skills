// Hard Bash PreToolUse guards: write-escape confinement, large file dump guard, and busy-wait block.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realOr, inspectWorktreeAt, primaryRootFromGitDir, readTaskGuard, detectPipelineAgentRole, evaluateWriteBoundary } from './hook-core.mjs';

const TMP_BASES = new Set([realOr(os.tmpdir()), '/tmp', '/private/tmp']);
const DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b|checkout\s+--|restore\b)/;
const WORKER_DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b)))/;
const MUT_CMD_RE = /(?:^|[;&|(\s])(?:sed\s+-[^\s]*i\b|perl\s+-[^\s]*i\b|tee\b|rm\b|mv\b|cp\b|truncate\b|patch\b|git\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|commit\b|add\b|apply\b|checkout\s+--|restore\b))/;
const PASEO_POLL_RE = /\bpaseo\b|\bget_agent_status\b|\bget_agent_activity\b|\.paseo\/(?:agents|worktrees)\b|\bagent\b/i;
const LOCAL_READY_RE = /\b(?:curl|wget|nc|lsof|pg_isready|redis-cli)\b|localhost|127\.0\.0\.1|::1/i;
const LOCAL_WATCH_RE = /\b(?:gh\s+(?:run|pr)|grep|rg|tail|head|test\s+-[efds]|stat)\b|\/tmp\/|\/private\/tmp\//i;
const SED_READ_RE = /^(?:(?:\d+|\$|\/(?:\\.|[^/\\])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^/\\])*\/))?\s*)?p$/;
const SMALL_CAT_MAX_BYTES = 6144;
const SMALL_CAT_MAX_LINES = 150;
const BOUNDED_READ_MAX_LINES = 120;
const BOUNDED_READ_MAX_BYTES = 8192;
const SLICE_MERGE_OPTIONS_WITH_VALUE = new Set([
  '-m', '--message', '-F', '--file', '-s', '--strategy', '-X', '--strategy-option',
  '--into-name', '--cleanup', '--gpg-sign',
]);

export function stripHeredocBodies(cmd) {
  if (typeof cmd !== 'string' || !cmd.includes('<<')) return cmd;
  const [out, pending] = [[], []];
  let [q, ansiC, i] = [null, false, 0];
  while (i < cmd.length) {
    const ch = cmd[i];
    if (q) {
      out.push(ch);
      if (ch === '\\' && (q === '"' || ansiC) && i + 1 < cmd.length) out.push(cmd[++i]);
      else if (ch === q) { q = null; ansiC = false; }
      i += 1; continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) { out.push(ch, cmd[++i]); i += 1; continue; }
    if (ch === "'" || ch === '"') { ansiC = ch === "'" && i > 0 && cmd[i - 1] === '$'; q = ch; out.push(ch); i += 1; continue; }
    if (ch === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && (i === 0 || cmd[i - 1] !== '<')) {
      let j = i + 2;
      const tabStrip = cmd[j] === '-';
      if (tabStrip) j += 1;
      while (j < cmd.length && (cmd[j] === ' ' || cmd[j] === '\t')) j += 1;
      let delim = '';
      if (j < cmd.length && (cmd[j] === "'" || cmd[j] === '"')) {
        const dq = cmd[j++];
        while (j < cmd.length && cmd[j] !== dq && cmd[j] !== '\n') { if (cmd[j] === '\\' && dq === '"' && j + 1 < cmd.length) j += 1; delim += cmd[j++]; }
        if (cmd[j] === dq) j += 1;
      } else {
        while (j < cmd.length && !/[\s;&|<>()'"]/.test(cmd[j])) { if (cmd[j] === '\\' && j + 1 < cmd.length) j += 1; delim += cmd[j++]; }
      }
      if (delim) { pending.push({ delim, tabStrip }); out.push(cmd.slice(i, j)); i = j; continue; }
    }
    out.push(ch);
    if (ch === '\n' && pending.length > 0) {
      i += 1;
      while (pending.length > 0 && i < cmd.length) {
        const nl = cmd.indexOf('\n', i);
        const line = cmd.slice(i, nl === -1 ? cmd.length : nl);
        if ((pending[0].tabStrip ? line.replace(/^\t+/, '') : line) === pending[0].delim) { out.push(line); pending.shift(); }
        if (nl !== -1) out.push('\n');
        i = nl === -1 ? cmd.length : nl + 1;
      }
      continue;
    }
    i += 1;
  }
  return out.join('');
}

export function stripQuotedArgs(cmd) {
  let [out, q, ansiC] = ['', null, false];
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && (q === '"' || ansiC) && i + 1 < cmd.length) { i += 1; continue; }
      if (ch === q) { q = null; ansiC = false; }
      out += ' ';
    } else if (ch === "'" || ch === '"') { ansiC = ch === "'" && i > 0 && cmd[i - 1] === '$'; q = ch; out += ch; }
    else out += ch;
  }
  return out;
}

function splitSegments(cmd, { splitAll = true } = {}) {
  const segs = [];
  let [cur, q] = ['', null];
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) { cur += ch; if (ch === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i]; else if (ch === q) q = null; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (!splitAll && ch === '&' && cmd[i + 1] === '&') { if (cur.trim()) segs.push(cur); cur = ''; i += 1; continue; }
    if (ch === ';' || ch === '\n' || (splitAll && (ch === '&' || ch === '|'))) { if (cur.trim()) segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur);
  return segs;
}

const tokenize = (text) => [...String(text || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '').filter(Boolean);

function isEphemeralPath(p, wtRoot = null, { allowLogs = false, allowJsonl = false } = {}) {
  const norm = String(p || '').trim().replace(/\\/g, '/');
  if (!norm || norm.startsWith('$') || norm.startsWith('&') || norm === '/dev/null') return true;
  if ((allowLogs && /\.log(?:\.\d+)?$/i.test(norm)) || (allowJsonl && /\.jsonl$/i.test(norm))) return true;
  if (!path.isAbsolute(norm)) return false;
  const abs = realOr(norm);
  if (wtRoot && (abs === wtRoot || abs.startsWith(`${wtRoot}${path.sep}`))) return false;
  return [...TMP_BASES].some((b) => abs === b || abs.startsWith(`${b}${path.sep}`));
}

export function extractRedirTargets(rawCommand) {
  const command = stripHeredocBodies(rawCommand);
  const targets = [];
  let [q, ansiC] = [null, false];
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (q) { if (ch === '\\' && (q === '"' || ansiC) && i + 1 < command.length) { i += 1; continue; } if (ch === q) { q = null; ansiC = false; } continue; }
    if (ch === '\\' && i + 1 < command.length) { i += 1; continue; }
    if (ch === "'" || ch === '"') { ansiC = ch === "'" && i > 0 && command[i - 1] === '$'; q = ch; continue; }
    if (ch !== '>' || (i > 0 && command[i - 1] === '&')) continue;
    let j = i + 1;
    if (command[j] === '>') j += 1;
    while (j < command.length && /\s/.test(command[j])) j += 1;
    if (j >= command.length || command[j] === '&') { i = j; continue; }
    let val = '';
    if (command[j] === '"' || command[j] === "'") {
      const tq = command[j++];
      while (j < command.length) {
        if (command[j] === '\\' && tq === '"' && j + 1 < command.length) { val += command[j + 1]; j += 2; continue; }
        if (command[j] === tq) { j += 1; break; }
        val += command[j++];
      }
    } else {
      while (j < command.length && !/[\s;&|()]/.test(command[j])) { if (command[j] === '\\' && j + 1 < command.length) { val += command[j + 1]; j += 2; continue; } val += command[j++]; }
    }
    const trimmed = val.trim();
    if (trimmed && !trimmed.startsWith('-')) targets.push(trimmed);
    i = j - 1;
  }
  return targets;
}

function collectCommandTargets(seg, unqSeg) {
  const targets = [];
  let hasOp = false;
  const pathArgs = (text) => {
    const out = [];
    let dd = false;
    for (const tok of tokenize(text)) { if (!dd && tok === '--') { dd = true; continue; } if (!dd && tok.startsWith('-')) continue; out.push(tok); }
    return out;
  };
  const sedM = /\bsed\s+-[^\s]*i\b/.test(unqSeg) ? seg.match(/(?:^|\s)sed\s+(.+?)\s*$/) : null;
  if (sedM) {
    hasOp = true;
    const pos = [];
    let [hasScript, expectVal, dd] = [false, false, false];
    for (const tok of tokenize(sedM[1])) {
      if (expectVal) { expectVal = false; continue; }
      if (!dd && tok === '--') { dd = true; continue; }
      if (!dd && tok.startsWith('-')) { if (tok === '-e' || tok === '-f') { expectVal = true; hasScript = true; } else if (/^-[^-]*[ef].+/.test(tok)) hasScript = true; continue; }
      pos.push(tok);
    }
    targets.push(...(hasScript ? pos : pos.slice(1)));
  }
  for (const op of ['rm', 'tee', 'mv', 'cp']) {
    if (!new RegExp(`(?:^|\\s)${op}\\b`).test(unqSeg)) continue;
    const m = seg.match(new RegExp(`(?:^|\\s)${op}\\s+(.+?)\\s*$`));
    if (!m) continue;
    hasOp = true;
    const args = pathArgs(m[1]);
    if (op === 'cp') { if (args.length) targets.push(/(?:^|\s)-[a-zA-Z]*t\b/.test(m[1]) ? args[0] : args.at(-1)); }
    else targets.push(...args);
  }
  return { hasOp, targets };
}

function isStrictlyUntrackedInWorktree(wtRoot, rel) {
  if (!wtRoot || !rel || rel === '.git' || rel.startsWith('.git/') || rel === 'openspec' || rel.startsWith('openspec/')) return false;
  if (!fs.existsSync(path.resolve(wtRoot, rel))) return false;
  const tracked = spawnSync('git', ['-C', wtRoot, 'ls-files', '--', rel], { encoding: 'utf8', timeout: 3000 });
  return tracked.status === 0 && !String(tracked.stdout || '').trim();
}

export function assessBashWriteEscape(rawCommand, hookCwd) {
  const command = stripHeredocBodies(rawCommand);
  const unquoted = stripQuotedArgs(command);
  const hasRedir = /(?:^|[^0-9&])>{1,2}\s*(?!\/dev\/null\b|&\d)/.test(unquoted);
  const hasMutCmd = MUT_CMD_RE.test(unquoted);
  if (!hasRedir && !hasMutCmd) return null;

  const info = hookCwd ? inspectWorktreeAt(hookCwd) : null;
  const guard = info?.isLinked ? readTaskGuard(info.gitDir) : null;
  const agentRole = detectPipelineAgentRole([primaryRootFromGitDir(info?.gitDir), hookCwd, info?.wtRoot]);
  const roRole = agentRole === 'anchasi' || agentRole === 'chanpin' ? agentRole : null;
  if (!roRole && agentRole !== 'hanlin' && !guard) return null;

  const wtRoot = info?.wtRoot;
  if (guard?.readOnly === true || roRole) {
    if (hasMutCmd || extractRedirTargets(command).some((t) => !isEphemeralPath(t, wtRoot))) {
      return { reasonCode: 'readonly_role_bash_write', reason: `[tool-guard] Read-only role (${roRole || guard?.role || 'observer'}) cannot run mutating shell commands or file redirections.` };
    }
    return null;
  }
  if (agentRole === 'hanlin' && (DESTRUCTIVE_GIT_RE.test(unquoted) || /(?:^|[;&|(\s])(?:perl\s+-[^\s]*i\b|truncate\b|patch\b)/.test(unquoted))) {
    return { reasonCode: 'hanlin_outside_openspec', reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; mutating command blocked.' };
  }
  if (guard && WORKER_DESTRUCTIVE_GIT_RE.test(unquoted)) {
    return { reasonCode: 'task_destructive_git', reason: `[tool-guard] Guarded task worker (${guard.taskId || 'task'}) cannot run destructive git push/reset/clean.` };
  }

  const writeTargets = [...extractRedirTargets(command).map((raw) => ({ raw, op: 'redir' }))];
  for (const seg of splitSegments(command, { splitAll: true })) {
    const unqSeg = stripQuotedArgs(seg);
    const isPureRmSeg = /(?:^|\s)rm\b/.test(unqSeg) && !/(?:^|\s)(?:sed\s+-[^\s]*i|perl\s+-[^\s]*i|tee|mv|cp|truncate|patch)\b/.test(unqSeg);
    const { hasOp, targets } = collectCommandTargets(seg, unqSeg);
    if (hasOp && !targets.length) {
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/.' };
      if (guard?.scopes?.length) return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Unparsed mutating shell command blocked under ${guard.taskId || 'task'} Write scope guard.` };
    }
    for (const raw of targets) writeTargets.push({ raw, op: isPureRmSeg ? 'rm' : 'write' });
  }
  if (!wtRoot) return null;

  for (const { raw, op } of writeTargets) {
    if (isEphemeralPath(raw, wtRoot)) continue;
    const abs = path.isAbsolute(raw) ? realOr(raw) : realOr(path.resolve(hookCwd || wtRoot, raw));
    const rel = path.relative(wtRoot, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; blocked: ${raw}` };
      if (guard?.scopes?.length) return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to ${raw} escapes ${guard.taskId || 'task'} worktree/Write scope` };
      continue;
    }
    if (op === 'rm' && guard && !guard.readOnly && agentRole !== 'hanlin' && !(Array.isArray(guard.immutablePaths) && guard.immutablePaths.includes(rel)) && isStrictlyUntrackedInWorktree(wtRoot, rel)) continue;
    const violation = evaluateWriteBoundary({ root: wtRoot, rel, gitDir: info?.isLinked ? info.gitDir : null, callerCwd: hookCwd, checkCallerInWt: false, prefix: '[tool-guard]', scopeCode: 'task_bash_scope_escape', isShell: true });
    if (violation) return violation;
  }
  return null;
}

function measureSmallCatFiles(files, hookCwd) {
  if (!hookCwd || !files.length) return null;
  let [totalBytes, totalLines] = [0, 0];
  for (const f of files) {
    const abs = path.isAbsolute(f) ? f : path.resolve(hookCwd, f);
    let st;
    try { st = fs.statSync(abs); } catch { return null; }
    if (!st.isFile() || st.size > SMALL_CAT_MAX_BYTES) return null;
    totalBytes += st.size;
    if (totalBytes > SMALL_CAT_MAX_BYTES) return null;
    try { totalLines += fs.readFileSync(abs, 'utf8').split(/\r?\n/).length; if (totalLines > SMALL_CAT_MAX_LINES) return null; } catch { return null; }
  }
  return { totalBytes, totalLines };
}

function parseHeadTailCap(tokens) {
  const [cmd, ...args] = tokens;
  if (cmd !== 'head' && cmd !== 'tail') return null;
  const [files] = [[]];
  let [expect, lines, bytes] = [null, 10, 0];
  for (const a of args) {
    if (expect) {
      if (!/^[+-]?\d+$/.test(a)) return null;
      if (expect === 'c') bytes = Math.abs(Number.parseInt(a, 10));
      else lines = Math.abs(Number.parseInt(a, 10));
      expect = null;
      continue;
    }
    if (a === '--') continue;
    if (a === '-n' || a === '-c') { expect = a[1]; continue; }
    if (a.startsWith('-')) {
      const m = a.match(/^-(?:([nc])(\d+)|(\d+))$/);
      if (!m) return null;
      if (m[1] === 'c') bytes = Number.parseInt(m[2], 10);
      else lines = Number.parseInt(m[2] || m[3], 10);
      continue;
    }
    files.push(a);
  }
  if (expect) return null;
  return { cmd, lines, bytes, files };
}

function isBoundedTruncStage(tokens) {
  const cap = parseHeadTailCap(tokens);
  if (!cap || cap.files.length) return false;
  if (cap.bytes > 0) return cap.bytes <= BOUNDED_READ_MAX_BYTES;
  return cap.lines > 0 && cap.lines <= BOUNDED_READ_MAX_LINES;
}

function classifyReadSegment(tokens, hookCwd = null) {
  const [cmd, ...args] = tokens;
  const no = { read: false, allowed: false, largeDump: false, span: 0 };
  if (!cmd || cmd === 'echo') return { read: false, allowed: true, largeDump: false, span: 0 };
  if (cmd === 'cat') {
    const files = [];
    for (const a of args) { if (a === '--') continue; if (a === '-' || (a.startsWith('-') && !/^-[nbsvET]+$/.test(a))) return no; if (!a.startsWith('-')) files.push(a); }
    const src = files.filter((f) => !isEphemeralPath(f, null, { allowLogs: true }));
    if (src.length > 0 && hookCwd) { const small = measureSmallCatFiles(src, hookCwd); if (small) return { read: true, allowed: true, largeDump: false, span: small.totalLines }; }
    return { read: files.length > 0, allowed: files.length > 0, largeDump: src.length > 0, span: src.length > 0 ? Infinity : 0 };
  }
  if (cmd === 'sed') {
    const [flags, pos] = [args.filter((a) => a.startsWith('-')), args.filter((a) => !a.startsWith('-'))];
    if (flags.some((a) => /i/.test(a) && a !== '--') || !flags.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) || flags.some((a) => !/^-[nEr]+$/.test(a)) || pos.length < 2 || !SED_READ_RE.test(pos[0].trim())) return no;
    const m = pos[0].trim().match(/^(\d+)(?:\s*,\s*(\d+|\$))?p$/);
    const linesPerFile = !m ? Infinity : (!m[2] ? 1 : (m[2] === '$' ? Infinity : Math.max(1, Number(m[2]) - Number(m[1]) + 1)));
    const src = pos.slice(1).filter((f) => !isEphemeralPath(f, null, { allowLogs: true }));
    const span = src.length > 0 ? linesPerFile * src.length : 0;
    return { read: true, allowed: true, largeDump: span > 150, span };
  }
  if (cmd === 'head' || cmd === 'tail') {
    const cap = parseHeadTailCap(tokens);
    if (!cap || !cap.files.length) return no;
    const { files, lines } = cap;
    const bytes = cap.bytes;
    const src = files.filter((f) => !isEphemeralPath(f, null, { allowLogs: true, allowJsonl: cmd === 'tail' }));
    const totalLines = src.length * lines;
    return { read: true, allowed: true, largeDump: src.length > 0 && (src.length * bytes > BOUNDED_READ_MAX_BYTES || (!bytes && totalLines > BOUNDED_READ_MAX_LINES)), span: totalLines };
  }
  return no;
}

export function assessBashFileRead(command, hookCwd = null) {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (['off', '0', 'false'].includes(String(process.env.PIPELINE_BASH_READ_GUARD ?? '').trim().toLowerCase())) return null;
  const unquoted = stripQuotedArgs(command).replace(/&&/g, '  ');
  if (/[><`&]/.test(unquoted) || /\$\(/.test(unquoted)) return null;
  if (unquoted.includes('|')) {
    if (/[;\n]/.test(unquoted) || /\b&&\b/.test(command)) return null;
    const stages = splitSegments(command, { splitAll: true });
    const stageTokens = stages.map((s) => tokenize(s));
    const first = stages.length >= 2 ? classifyReadSegment(stageTokens[0], hookCwd) : null;
    const isTrunc = (t) => (t[0] === 'head' || t[0] === 'tail') && t.slice(1).every((a) => a === '--' || a.startsWith('-') || /^[+-]?\d+$/.test(a));
    if (!first?.read || !first.allowed) return null;
    if (isBoundedTruncStage(stageTokens.at(-1))) return null;
    if (!first.largeDump || !stageTokens.slice(1).every((s) => isTrunc(s))) return null;
    return { reasonCode: 'bash_file_read_use_native', reason: '[tool-guard] Use native Read(file_path, offset, limit) instead of piping large source files through Bash.' };
  }
  let [sawRead, sawLarge, totalSpan] = [false, false, 0];
  for (const seg of splitSegments(command, { splitAll: false })) {
    const v = classifyReadSegment(tokenize(seg), hookCwd);
    if (!v.allowed) return null;
    if (v.read) sawRead = true;
    if (v.largeDump) sawLarge = true;
    totalSpan += v.span;
  }
  if (!sawRead || (!sawLarge && totalSpan <= 150)) return null;
  return { reasonCode: 'bash_file_read_use_native', reason: '[tool-guard] Use native Read(file_path, offset, limit) instead of dumping large source files with Bash `cat`/`sed -n`/`head`/`tail`.' };
}

function parseGitMergeRefs(segment) {
  const tokens = tokenize(segment);
  let i = 0;
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
  if (!tokens[i] || !/(?:^|\/)git$/.test(tokens[i])) return null;
  i += 1;
  while (i < tokens.length) {
    const t = tokens[i];
    if (['-C', '-c', '--git-dir', '--work-tree', '--namespace'].includes(t)) { i += 2; continue; }
    if (t.startsWith('-')) { i += 1; continue; }
    break;
  }
  if (tokens[i] !== 'merge') return null;
  const refs = [];
  for (i += 1; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (SLICE_MERGE_OPTIONS_WITH_VALUE.has(t)) { i += 1; continue; }
    if (t.startsWith('-')) continue;
    refs.push(t);
  }
  return refs;
}

function listWorktreeBranches(cwd) {
  const res = spawnSync('git', ['-C', cwd, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 3000 });
  if (res.status !== 0 || !res.stdout) return [];
  const out = [];
  let cur = {};
  const flush = () => {
    if (cur.path) out.push(cur);
    cur = {};
  };
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) { flush(); continue; }
    if (line.startsWith('worktree ')) cur.path = line.slice('worktree '.length).trim();
    else if (line.startsWith('branch ')) cur.branch = line.slice('branch '.length).trim();
  }
  flush();
  return out;
}

export function assessSliceMergeBypass(command, hookCwd = null) {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (String(process.env.PIPELINE_ALLOW_RAW_SLICE_MERGE ?? '').trim() === '1') return null;
  const cwd = hookCwd || process.cwd();
  for (const seg of splitSegments(stripHeredocBodies(command), { splitAll: true })) {
    const refs = parseGitMergeRefs(seg);
    if (!refs?.length) continue;
    for (const raw of refs) {
      const branch = raw.replace(/^refs\/heads\//, '').replace(/^(?:origin|remotes\/origin)\//, '');
      if (!/^(?:slice|task)\/[^\s]+$/.test(branch)) continue;
      const wt = listWorktreeBranches(cwd).find((w) => {
        const b = String(w.branch || '').replace(/^refs\/heads\//, '');
        return b === branch;
      });
      if (!wt) continue;
      const info = inspectWorktreeAt(wt.path);
      if (!readTaskGuard(info?.gitDir)) continue;
      return {
        reasonCode: 'slice_merge_bypass',
        reason: `[tool-guard] Bare \`git merge\` targeting guarded slice branch ${branch} bypasses slice landing gates. Use slice_land or run \`pipeline-run.mjs land-slice ${branch}\` instead.`,
      };
    }
  }
  return null;
}

export function isBusyWaitPolling(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const standalone = command.trim().match(/^sleep\s+(\d+(?:\.\d+)?)(?:\s*&&\s*(?:echo|true|date)\b[^\n]*)?$/i);
  if (standalone && Number(standalone[1]) >= 15) return true;
  if (/\b(?:pgrep|ps)\b[^\n]*\bsleep\b/i.test(command)) return true;
  if (!/\b(?:while|until)\b[^\n]*\bsleep\b/i.test(command)) return false;
  if (PASEO_POLL_RE.test(command)) return true;
  const sleeps = [...command.matchAll(/\bsleep\s+([^\s;&|)]+)/gi)];
  if (!sleeps.length) return true;
  const okSecs = (max, strict = false) => sleeps.every((m) => /^\d+(?:\.\d+)?$/.test(m[1]) && (strict ? Number(m[1]) < max : Number(m[1]) <= max));
  if (LOCAL_WATCH_RE.test(command) && okSecs(30)) return false;
  if (LOCAL_READY_RE.test(command) && okSecs(10, true)) return false;
  return true;
}
