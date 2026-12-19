// Bash PreToolUse guards: write-escape confinement, large Bash read guard,
// targeted Paseo busy-wait detection, and zero-subprocess worktree primary checkout protection.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  realOr, isInside, inspectWorktreeAt, primaryRootFromGitDir,
  readTaskGuard, detectPipelineAgentRole, evaluateWriteBoundary,
} from './hook-core.mjs';

const TMP_BASES = new Set([realOr(os.tmpdir()), '/tmp', '/private/tmp']);
const DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b|checkout\s+--|restore\b)/;
const WORKER_DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b)))/;
const MUT_CMD_RE = /(?:^|[;&|(\s])(?:sed\s+-[^\s]*i\b|perl\s+-[^\s]*i\b|tee\b|rm\b|mv\b|cp\b|truncate\b|patch\b|git\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|commit\b|add\b|apply\b|checkout\s+--|restore\b))/;
const PASEO_POLL_RE = /\bpaseo\b|\bget_agent_status\b|\bget_agent_activity\b|\.paseo\/(?:agents|worktrees)\b|\bagent\b/i;
const LOCAL_READY_RE = /\b(?:curl|wget|nc|lsof|pg_isready|redis-cli)\b|localhost|127\.0\.0\.1|::1/i;
const LOCAL_WATCH_RE = /\b(?:gh\s+(?:run|pr)|grep|rg|tail|head|test\s+-[efds]|stat)\b|\/tmp\/|\/private\/tmp\//i;
const SED_READ_RE = /^(?:(?:\d+|\$|\/(?:\\.|[^/\\])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^/\\])*\/))?\s*)?p$/;
const READ_ONLY_GIT_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'merge-base', 'ls-files', 'cat-file',
  'for-each-ref', 'describe', 'shortlog', 'blame', 'grep', 'ls-tree', 'rev-list', 'name-rev', 'symbolic-ref',
]);

/** Replace heredoc body lines with empty lines while keeping opener lines (e.g. `cat <<EOF > target`) intact. */
export function stripHeredocBodies(cmd) {
  if (typeof cmd !== 'string' || !cmd.includes('<<')) return cmd;
  const out = [];
  const pending = [];
  let q = null;
  let ansiC = false;
  let i = 0;
  while (i < cmd.length) {
    const ch = cmd[i];
    if (q) {
      out.push(ch);
      if (ch === '\\' && (q === '"' || ansiC) && i + 1 < cmd.length) { out.push(cmd[++i]); }
      else if (ch === q) { q = null; ansiC = false; }
      i += 1;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) { out.push(ch, cmd[++i]); i += 1; continue; }
    if (ch === "'" || ch === '"') {
      ansiC = ch === "'" && i > 0 && cmd[i - 1] === '$';
      q = ch;
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<' && (i === 0 || cmd[i - 1] !== '<')) {
      let j = i + 2;
      const tabStrip = cmd[j] === '-';
      if (tabStrip) j += 1;
      while (j < cmd.length && (cmd[j] === ' ' || cmd[j] === '\t')) j += 1;
      let delim = '';
      if (j < cmd.length && (cmd[j] === "'" || cmd[j] === '"')) {
        const dq = cmd[j++];
        while (j < cmd.length && cmd[j] !== dq && cmd[j] !== '\n') {
          if (cmd[j] === '\\' && dq === '"' && j + 1 < cmd.length) j += 1;
          delim += cmd[j++];
        }
        if (cmd[j] === dq) j += 1;
      } else {
        while (j < cmd.length && !/[\s;&|<>()'"]/.test(cmd[j])) {
          if (cmd[j] === '\\' && j + 1 < cmd.length) j += 1;
          delim += cmd[j++];
        }
      }
      if (delim) {
        pending.push({ delim, tabStrip });
        out.push(cmd.slice(i, j));
        i = j;
        continue;
      }
    }
    out.push(ch);
    if (ch === '\n' && pending.length > 0) {
      i += 1;
      while (pending.length > 0 && i < cmd.length) {
        const nl = cmd.indexOf('\n', i);
        const lineEnd = nl === -1 ? cmd.length : nl;
        const line = cmd.slice(i, lineEnd);
        const trimmed = pending[0].tabStrip ? line.replace(/^\t+/, '') : line;
        if (trimmed === pending[0].delim) {
          out.push(line);
          pending.shift();
        }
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
  let out = '';
  let q = null;
  let ansiC = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && (q === '"' || ansiC) && i + 1 < cmd.length) { i += 1; continue; }
      if (ch === q) { q = null; ansiC = false; }
      out += ' ';
    } else if (ch === "'" || ch === '"') {
      ansiC = ch === "'" && i > 0 && cmd[i - 1] === '$';
      q = ch;
      out += ch;
    } else out += ch;
  }
  return out;
}

function splitSegments(cmd, { splitAll = true } = {}) {
  const segs = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) { i += 1; cur += cmd[i]; }
      else if (ch === q) q = null;
      continue;
    }
    if (ch === '\\' && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (!splitAll && ch === '&' && cmd[i + 1] === '&') {
      if (cur.trim()) segs.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || (splitAll && (ch === '&' || ch === '|'))) {
      if (cur.trim()) segs.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur);
  return segs;
}

function tokenize(text) {
  const out = [];
  for (const m of String(text || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const tok = m[1] ?? m[2] ?? m[3] ?? '';
    if (tok !== '') out.push(tok);
  }
  return out;
}

function isEphemeralPath(p, wtRoot = null, { allowLogs = false, allowJsonl = false } = {}) {
  const norm = String(p || '').trim().replace(/\\/g, '/');
  if (!norm || norm.startsWith('$') || norm.startsWith('&') || norm === '/dev/null') return true;
  if (allowLogs && /\.log(?:\.\d+)?$/i.test(norm)) return true;
  if (allowJsonl && /\.jsonl$/i.test(norm)) return true;
  if (!path.isAbsolute(norm)) return false;
  const abs = realOr(norm);
  if (wtRoot && (abs === wtRoot || abs.startsWith(`${wtRoot}${path.sep}`))) return false;
  return [...TMP_BASES].some((b) => abs === b || abs.startsWith(`${b}${path.sep}`));
}

export function extractRedirTargets(rawCommand) {
  const command = stripHeredocBodies(rawCommand);
  const targets = [];
  let q = null;
  let ansiC = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (q) {
      if (ch === '\\' && (q === '"' || ansiC) && i + 1 < command.length) { i += 1; continue; }
      if (ch === q) { q = null; ansiC = false; }
      continue;
    }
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
      while (j < command.length && !/[\s;&|()]/.test(command[j])) {
        if (command[j] === '\\' && j + 1 < command.length) { val += command[j + 1]; j += 2; continue; }
        val += command[j++];
      }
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
    for (const raw of tokenize(text)) {
      const tok = raw.trim();
      if (!tok) continue;
      if (!dd && tok === '--') { dd = true; continue; }
      if (!dd && tok.startsWith('-')) continue;
      out.push(tok);
    }
    return out;
  };
  const sedM = /\bsed\s+-[^\s]*i\b/.test(unqSeg) ? seg.match(/(?:^|\s)sed\s+(.+?)\s*$/) : null;
  if (sedM) {
    hasOp = true;
    const pos = [];
    let hasScript = false;
    let expectVal = false;
    let dd = false;
    for (const raw of tokenize(sedM[1])) {
      const tok = raw.trim();
      if (expectVal) { expectVal = false; continue; }
      if (!dd && tok === '--') { dd = true; continue; }
      if (!dd && tok.startsWith('-')) {
        if (tok === '-e' || tok === '-f') { expectVal = true; hasScript = true; }
        else if (/^-[^-]*[ef].+/.test(tok)) hasScript = true;
        continue;
      }
      if (tok) pos.push(tok);
    }
    targets.push(...(hasScript ? pos : pos.slice(1)));
  }
  for (const op of ['rm', 'tee', 'mv', 'cp']) {
    if (!new RegExp(`(?:^|\\s)${op}\\b`).test(unqSeg)) continue;
    const m = seg.match(new RegExp(`(?:^|\\s)${op}\\s+(.+?)\\s*$`));
    if (!m) continue;
    hasOp = true;
    const args = pathArgs(m[1]);
    if (op === 'cp') {
      if (args.length) targets.push(/(?:^|\s)-[a-zA-Z]*t\b/.test(m[1]) ? args[0] : args.at(-1));
    } else targets.push(...args);
  }
  return { hasOp, targets };
}

function isStrictlyUntrackedInWorktree(wtRoot, rel) {
  if (!wtRoot || !rel || rel === '.git' || rel.startsWith('.git/') || rel === 'openspec' || rel.startsWith('openspec/')) return false;
  const abs = path.resolve(wtRoot, rel);
  if (!fs.existsSync(abs)) return false;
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
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; unparsed mutating command blocked.' };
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
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; shell write outside worktree blocked: ${raw}` };
      if (guard?.scopes?.length) return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to ${raw} escapes ${guard.taskId || 'task'} worktree/Write scope` };
      continue;
    }
    if (op === 'rm' && guard && !guard.readOnly && agentRole !== 'hanlin'
      && !(Array.isArray(guard.immutablePaths) && guard.immutablePaths.includes(rel))
      && isStrictlyUntrackedInWorktree(wtRoot, rel)) {
      continue;
    }
    const violation = evaluateWriteBoundary({
      root: wtRoot, rel, gitDir: info?.isLinked ? info.gitDir : null, callerCwd: hookCwd,
      checkCallerInWt: false, prefix: '[tool-guard]', scopeCode: 'task_bash_scope_escape', isShell: true,
    });
    if (violation) return violation;
  }
  return null;
}

const SMALL_CAT_MAX_BYTES = 6144;
const SMALL_CAT_MAX_LINES = 150;

function measureSmallCatFiles(files, hookCwd) {
  if (!hookCwd || !files.length) return null;
  let totalBytes = 0;
  let totalLines = 0;
  for (const f of files) {
    const abs = path.isAbsolute(f) ? f : path.resolve(hookCwd, f);
    let st;
    try { st = fs.statSync(abs); } catch { return null; }
    if (!st.isFile() || st.size > SMALL_CAT_MAX_BYTES) return null;
    totalBytes += st.size;
    if (totalBytes > SMALL_CAT_MAX_BYTES) return null;
    try {
      const content = fs.readFileSync(abs, 'utf8');
      totalLines += content ? content.split(/\r?\n/).length : 0;
      if (totalLines > SMALL_CAT_MAX_LINES) return null;
    } catch { return null; }
  }
  return { totalBytes, totalLines };
}

function classifyReadSegment(tokens, hookCwd = null) {
  const [cmd, ...args] = tokens;
  const no = { read: false, allowed: false, largeDump: false, span: 0 };
  if (!cmd || cmd === 'echo') return { read: false, allowed: true, largeDump: false, span: 0 };
  if (cmd === 'cat') {
    const files = [];
    for (const a of args) {
      if (a === '--') continue;
      if (a === '-' || (a.startsWith('-') && !/^-[nbsvET]+$/.test(a))) return no;
      if (!a.startsWith('-')) files.push(a);
    }
    const src = files.filter((f) => !isEphemeralPath(f, null, { allowLogs: true, allowJsonl: cmd === 'tail' }));
    if (src.length > 0 && hookCwd) {
      const small = measureSmallCatFiles(src, hookCwd);
      if (small) return { read: true, allowed: true, largeDump: false, span: small.totalLines };
    }
    return { read: files.length > 0, allowed: files.length > 0, largeDump: src.length > 0, span: src.length > 0 ? Infinity : 0 };
  }
  if (cmd === 'sed') {
    const flags = args.filter((a) => a.startsWith('-'));
    const pos = args.filter((a) => !a.startsWith('-'));
    if (flags.some((a) => /i/.test(a) && a !== '--') || !flags.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))
      || flags.some((a) => !/^-[nEr]+$/.test(a)) || pos.length < 2 || !SED_READ_RE.test(pos[0].trim())) return no;
    const m = pos[0].trim().match(/^(\d+)(?:\s*,\s*(\d+|\$))?p$/);
    const linesPerFile = !m ? Infinity : (!m[2] ? 1 : (m[2] === '$' ? Infinity : Math.max(1, Number(m[2]) - Number(m[1]) + 1)));
    const src = pos.slice(1).filter((f) => !isEphemeralPath(f, null, { allowLogs: true, allowJsonl: cmd === 'tail' }));
    const span = src.length > 0 ? linesPerFile * src.length : 0;
    return { read: true, allowed: true, largeDump: span > 150, span };
  }
  if (cmd === 'head' || cmd === 'tail') {
    const files = [];
    let expect = null;
    let lines = 10;
    let bytes = 0;
    for (const a of args) {
      if (expect) {
        if (!/^[+-]?\d+$/.test(a)) return no;
        if (expect === 'c') bytes = Math.abs(Number.parseInt(a, 10));
        else lines = Math.abs(Number.parseInt(a, 10));
        expect = null;
        continue;
      }
      if (a === '--') continue;
      if (a === '-n' || a === '-c') { expect = a[1]; continue; }
      if (a.startsWith('-')) {
        const m = a.match(/^-(?:([nc])(\d+)|(\d+))$/);
        if (!m) return no;
        if (m[1] === 'c') bytes = Number.parseInt(m[2], 10);
        else lines = Number.parseInt(m[2] || m[3], 10);
        continue;
      }
      files.push(a);
    }
    if (expect || !files.length) return no;
    const src = files.filter((f) => !isEphemeralPath(f, null, { allowLogs: true, allowJsonl: cmd === 'tail' }));
    const totalLines = src.length * lines;
    const largeDump = src.length > 0 && (src.length * bytes > 8192 || (!bytes && totalLines > 120));
    return { read: true, allowed: true, largeDump, span: totalLines };
  }
  return no;
}

const isPipeTruncator = (tokens) => {
  const cmd = tokens[0];
  if (cmd === 'head' || cmd === 'tail') return tokens.slice(1).every((a) => a === '--' || a.startsWith('-') || /^[+-]?\d+$/.test(a));
  if (cmd === 'sed') {
    const flags = tokens.slice(1).filter((a) => a.startsWith('-'));
    const pos = tokens.slice(1).filter((a) => !a.startsWith('-'));
    return flags.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a)) && pos.length === 1 && SED_READ_RE.test(pos[0].trim());
  }
  return false;
};

export function assessBashFileRead(command, hookCwd = null) {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (['off', '0', 'false'].includes(String(process.env.PIPELINE_BASH_READ_GUARD ?? '').trim().toLowerCase())) return null;
  const unquoted = stripQuotedArgs(command).replace(/&&/g, '  ');
  if (/[><`&]/.test(unquoted) || /\$\(/.test(unquoted)) return null;
  if (unquoted.includes('|')) {
    if (/[;\n]/.test(unquoted) || /\b&&\b/.test(command)) return null;
    const stages = splitSegments(command, { splitAll: true });
    if (stages.length < 2) return null;
    const first = classifyReadSegment(tokenize(stages[0]), hookCwd);
    if (!first.read || !first.allowed || !first.largeDump) return null;
    if (!stages.slice(1).every((seg) => isPipeTruncator(tokenize(seg)))) return null;
    return {
      reasonCode: 'bash_file_read_use_native',
      reason: '[tool-guard] Use native Read(file_path, offset, limit) instead of piping `cat`/`sed -n`/`head`/`tail` to slice source files. Bash output is truncated at 8KB by tool-output-hook, forcing a second Read and doubled context usage.',
    };
  }
  let sawRead = false;
  let sawLarge = false;
  let totalSpan = 0;
  for (const seg of splitSegments(command, { splitAll: false })) {
    const v = classifyReadSegment(tokenize(seg), hookCwd);
    if (!v.allowed) return null;
    if (v.read) sawRead = true;
    if (v.largeDump) sawLarge = true;
    totalSpan += v.span;
  }
  if (!sawRead || (!sawLarge && totalSpan <= 150)) return null;
  return {
    reasonCode: 'bash_file_read_use_native',
    reason: '[tool-guard] Use native Read(file_path, offset, limit) instead of dumping large source files with Bash `cat`/`sed -n`/`head`/`tail`. Bash output is truncated at 8KB by tool-output-hook, forcing a second Read and doubling context usage.',
  };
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

function targetsPrimary(cwd, wtRoot, primaryRoot, command, regex, skipDash = false) {
  for (const m of command.matchAll(regex)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!raw || raw.startsWith('$') || (skipDash && raw === '-')) continue;
    let target = raw;
    if (raw === '~' || raw.startsWith('~/')) target = raw === '~' ? os.homedir() : path.join(os.homedir(), raw.slice(2));
    else if (raw.startsWith('~')) continue;
    const resolved = realOr(path.isAbsolute(target) ? target : path.resolve(cwd, target));
    if (isInside(primaryRoot, resolved) && !isInside(wtRoot, resolved)) return true;
  }
  return false;
}

function isMutatingPrimaryGitC(command) {
  for (const m of command.matchAll(/(?:^|[;&|(\s])git\s+(?:[^\n;&|]*?\s)?-C\s+(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)\s+([^\s;&|()]+)(?:\s+([^\n;&|()]+))?/g)) {
    const sub = (m[1] || '').trim().toLowerCase();
    const rest = (m[2] || '').trim();
    if (READ_ONLY_GIT_SUBCMDS.has(sub)) continue;
    if (sub === 'worktree' && /^list(?:\s|$)/i.test(rest)) continue;
    if (sub === 'branch' && (!rest || /^-(?:-list|-show-current|[alrv]+)(?:\s|$)/i.test(rest)) && !/-[dDmMcC]\b/.test(rest)) continue;
    return true;
  }
  return false;
}

export function shouldEmitCdPrimaryWarning(sessionId, wtRoot, isMutating, cacheDirPath) {
  if (isMutating || typeof sessionId !== 'string' || !sessionId.trim()) return true;
  const key = crypto.createHash('sha1').update(`${sessionId}\0${wtRoot}`).digest('hex').slice(0, 12);
  const statePath = path.join(cacheDirPath, `tg-cd-${key}.json`);
  if (fs.existsSync(statePath)) return false;
  try { fs.mkdirSync(cacheDirPath, { recursive: true }); fs.writeFileSync(statePath, JSON.stringify({ sessionId, wtRoot, ts: Date.now() })); } catch {}
  return true;
}

export function primaryCheckoutWarning(cwd, command) {
  const hasCd = /\bcd\b/.test(command);
  const hasGitC = /\bgit\b[^;&|\n]*\s-C\s/.test(command);
  if ((!hasCd && !hasGitC) || typeof cwd !== 'string' || !cwd) return null;
  const info = inspectWorktreeAt(cwd);
  if (!info || !info.isLinked) return null;
  const primaryRoot = primaryRootFromGitDir(info.gitDir);
  if (!primaryRoot || primaryRoot === info.wtRoot) return null;
  const suffix = ' (For Tier 3 `pipeline-run.mjs merge`/`cp2-merge`, run from primary checkout directly; `ExitWorktree` only applies to `EnterWorktree` sessions.)';
  if (hasCd && targetsPrimary(cwd, info.wtRoot, primaryRoot, command, /(?:^|[;&|(\s])cd\s+(?:-P\s+|-L\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()]+))/g, true)) {
    return { wtRoot: info.wtRoot, isMutating: false, text: `You are in a linked worktree (${info.wtRoot}); avoid \`cd\` into the shared primary checkout (${primaryRoot}). Use absolute paths for reads, or call \`ExitWorktree\` (\`action: "keep"\`) before running git writes in the primary checkout.${suffix}` };
  }
  if (hasGitC && isMutatingPrimaryGitC(command) && targetsPrimary(cwd, info.wtRoot, primaryRoot, command, /(?:^|[;&|(\s])git\s+(?:[^\n;&|]*?\s)?-C\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()]+))/g)) {
    return { wtRoot: info.wtRoot, isMutating: true, text: `Avoid \`git -C\` mutating the primary checkout (${primaryRoot}) from a worktree. Call \`ExitWorktree\` (\`action: "keep"\`) first to return to ${primaryRoot} (or if \`ExitWorktree\` is no-op, keep primary access read-only or delegate writes to a Paseo agent rooted there).${suffix}` };
  }
  return null;
}
