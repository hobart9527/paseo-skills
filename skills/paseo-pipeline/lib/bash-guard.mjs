// Extracted Bash PreToolUse guards: write-escape confinement, targeted Paseo busy-wait detection,
// and linked-worktree primary checkout protection (ADR-0011 / ADR-0013).
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  realOr,
  isPathWithinScopes as isPathWithinScopesInline,
  inspectWorktreeAt,
  readJsonObject,
  detectPipelineAgentRole,
} from './hook-core.mjs';

export function stripQuotedArgs(cmd) {
  let out = '';
  let q = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
        i += 1;
        continue;
      }
      if (ch === q) q = null;
      out += ' ';
    } else if (ch === "'" || ch === '"') {
      q = ch;
      out += ch;
    } else out += ch;
  }
  return out;
}

export function extractRedirTargets(command) {
  const targets = [];
  let q = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (q) {
      if (ch === '\\' && q === '"' && i + 1 < command.length) {
        i += 1;
        continue;
      }
      if (ch === q) q = null;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      continue;
    }
    if (ch !== '>') continue;
    const prev = i > 0 ? command[i - 1] : '';
    if (prev === '&') continue;
    let j = i + 1;
    if (command[j] === '>') j += 1;
    while (j < command.length && /\s/.test(command[j])) j += 1;
    if (j >= command.length || command[j] === '&') {
      i = j;
      continue;
    }
    let val = '';
    if (command[j] === '"' || command[j] === "'") {
      const tq = command[j];
      j += 1;
      while (j < command.length) {
        if (command[j] === '\\' && tq === '"' && j + 1 < command.length) {
          val += command[j + 1];
          j += 2;
          continue;
        }
        if (command[j] === tq) {
          j += 1;
          break;
        }
        val += command[j];
        j += 1;
      }
    } else {
      while (j < command.length && !/[\s;&|()]/.test(command[j])) {
        if (command[j] === '\\' && j + 1 < command.length) {
          val += command[j + 1];
          j += 2;
          continue;
        }
        val += command[j];
        j += 1;
      }
    }
    const trimmed = val.trim();
    if (trimmed && !trimmed.startsWith('-')) targets.push(trimmed);
    i = j - 1;
  }
  return targets;
}

function findBashGuardState(hookCwd) {
  const info = hookCwd ? inspectWorktreeAt(hookCwd) : null;
  const guard = info?.isLinked && info.gitDir
    ? readJsonObject(path.join(info.gitDir, 'paseo-task-guard.json'))
    : null;
  const gitInfo = info ? { wtRoot: info.wtRoot, gitDir: info.gitDir, guard } : null;
  const agentRole = detectPipelineAgentRole([hookCwd, gitInfo?.wtRoot]);
  const roRole = agentRole === 'anchasi' || agentRole === 'chanpin' ? agentRole : null;
  return { gitInfo, guard, roRole, agentRole };
}

const DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b|checkout\s+--|restore\b)/;
const WORKER_DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b)))/;

export function assessBashWriteEscape(command, hookCwd) {
  const unquoted = stripQuotedArgs(command);
  const hasRedir = /(?:^|[^0-9&])>{1,2}\s*(?!\/dev\/null\b|&\d)/.test(unquoted);
  const mutCmdRe = /(?:^|[;&|(\s])(?:sed\s+-[^\s]*i\b|perl\s+-[^\s]*i\b|tee\b|rm\b|mv\b|cp\b|truncate\b|patch\b|git\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|commit\b|add\b|apply\b|checkout\s+--|restore\b))/;
  if (!hasRedir && !mutCmdRe.test(unquoted)) return null;

  const { gitInfo, guard, roRole, agentRole } = findBashGuardState(hookCwd);
  if (!roRole && agentRole !== 'hanlin' && !guard) return null;

  const wtRoot = gitInfo?.wtRoot;
  const tmpBases = new Set([realOr(os.tmpdir()), '/tmp', '/private/tmp']);
  const isEphemeralTarget = (p) => {
    if (!p || p.startsWith('$') || p.startsWith('&') || p === '/dev/null') return true;
    if (!path.isAbsolute(p)) return false;
    const abs = realOr(p);
    if (wtRoot && (abs === wtRoot || abs.startsWith(`${wtRoot}${path.sep}`))) return false;
    return [...tmpBases].some((b) => abs === b || abs.startsWith(`${b}${path.sep}`));
  };

  if (guard?.readOnly === true || roRole) {
    const redirTargets = extractRedirTargets(command);
    const hasMutCmd = mutCmdRe.test(unquoted);
    if (hasMutCmd || redirTargets.some((t) => !isEphemeralTarget(t))) {
      return {
        reasonCode: 'readonly_role_bash_write',
        reason: `[tool-guard] Read-only role (${roRole || guard?.role || 'observer'}) cannot run mutating shell commands or file redirections.`,
      };
    }
    return null;
  }

  if (agentRole === 'hanlin' && (DESTRUCTIVE_GIT_RE.test(unquoted)
    || /(?:^|[;&|(\s])(?:perl\s+-[^\s]*i\b|truncate\b|patch\b)/.test(unquoted))) {
    return {
      reasonCode: 'hanlin_outside_openspec',
      reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; mutating command blocked.',
    };
  }
  if (guard && WORKER_DESTRUCTIVE_GIT_RE.test(unquoted)) {
    return {
      reasonCode: 'task_destructive_git',
      reason: `[tool-guard] Guarded task worker (${guard.taskId || 'task'}) cannot run destructive git push/reset/clean.`,
    };
  }

  const writeTargets = [];
  const tokenizePathArgs = (argText) => {
    const tokens = [];
    let afterDoubleDash = false;
    for (const m of String(argText || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      const tok = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (!tok) continue;
      if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && tok.startsWith('-')) continue;
      tokens.push(tok);
    }
    return tokens;
  };
  const collectSedTargets = (argText) => {
    const positionals = [];
    let hasScriptFlag = false;
    let expectFlagVal = false;
    let afterDoubleDash = false;
    for (const m of String(argText || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
      const rawTok = m[1] ?? m[2] ?? m[3] ?? '';
      const tok = rawTok.trim();
      if (expectFlagVal) { expectFlagVal = false; continue; }
      if (!afterDoubleDash && tok === '--') { afterDoubleDash = true; continue; }
      if (!afterDoubleDash && tok.startsWith('-')) {
        if (tok === '-e' || tok === '-f') { expectFlagVal = true; hasScriptFlag = true; }
        else if (/^-[^-]*[ef].+/.test(tok)) { hasScriptFlag = true; }
        continue;
      }
      if (!tok) continue;
      positionals.push(tok);
    }
    return hasScriptFlag ? positionals : positionals.slice(1);
  };
  const splitShellSegments = (cmd) => {
    const segs = [];
    let cur = '';
    let q = null;
    for (let i = 0; i < cmd.length; i += 1) {
      const ch = cmd[i];
      if (q) {
        cur += ch;
        if (ch === '\\' && q === '"' && i + 1 < cmd.length) {
          i += 1;
          cur += cmd[i];
        } else if (ch === q) {
          q = null;
        }
        continue;
      }
      if (ch === '\\' && i + 1 < cmd.length) {
        cur += ch + cmd[i + 1];
        i += 1;
        continue;
      }
      if (ch === "'" || ch === '"') {
        q = ch;
        cur += ch;
        continue;
      }
      if (ch === ';' || ch === '&' || ch === '|' || ch === '\n') {
        if (cur.trim()) segs.push(cur);
        cur = '';
        continue;
      }
      cur += ch;
    }
    if (cur.trim()) segs.push(cur);
    return segs;
  };
  const failClosedUnparsed = () => {
    if (agentRole === 'hanlin') {
      return {
        reasonCode: 'hanlin_outside_openspec',
        reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; unparsed mutating command blocked.',
      };
    }
    if (guard && Array.isArray(guard.scopes) && guard.scopes.length > 0) {
      return {
        reasonCode: 'task_bash_scope_escape',
        reason: `[tool-guard] Unparsed mutating shell command blocked under ${guard.taskId || 'task'} Write scope guard.`,
      };
    }
    return null;
  };
  writeTargets.push(...extractRedirTargets(command));
  for (const seg of splitShellSegments(command)) {
    const unqSeg = stripQuotedArgs(seg);
    let segHasMutOp = false;
    let segTargetsCount = 0;
    const addSegTargets = (targets) => {
      for (const t of targets) {
        writeTargets.push(t);
        segTargetsCount += 1;
      }
    };
    const sedM = /\bsed\s+-[^\s]*i\b/.test(unqSeg) ? seg.match(/(?:^|\s)sed\s+(.+?)\s*$/) : null;
    if (sedM) {
      segHasMutOp = true;
      addSegTargets(collectSedTargets(sedM[1]));
    }
    const rmM = /(?:^|\s)rm\b/.test(unqSeg) ? seg.match(/(?:^|\s)rm\s+(.+?)\s*$/) : null;
    if (rmM) {
      segHasMutOp = true;
      addSegTargets(tokenizePathArgs(rmM[1]));
    }
    const teeM = /(?:^|\s)tee\b/.test(unqSeg) ? seg.match(/(?:^|\s)tee\s+(.+?)\s*$/) : null;
    if (teeM) {
      segHasMutOp = true;
      addSegTargets(tokenizePathArgs(teeM[1]));
    }
    const mvM = /(?:^|\s)mv\b/.test(unqSeg) ? seg.match(/(?:^|\s)mv\s+(.+?)\s*$/) : null;
    if (mvM) {
      segHasMutOp = true;
      addSegTargets(tokenizePathArgs(mvM[1]));
    }
    const cpM = /(?:^|\s)cp\b/.test(unqSeg) ? seg.match(/(?:^|\s)cp\s+(.+?)\s*$/) : null;
    if (cpM) {
      segHasMutOp = true;
      const cpArgs = tokenizePathArgs(cpM[1]);
      if (cpArgs.length) {
        const hasT = /(?:^|\s)-[a-zA-Z]*t\b/.test(cpM[1]);
        addSegTargets([hasT ? cpArgs[0] : cpArgs[cpArgs.length - 1]]);
      }
    }
    if (segHasMutOp && segTargetsCount === 0) {
      const blocked = failClosedUnparsed();
      if (blocked) return blocked;
    }
  }

  if (!wtRoot) return null;
  for (const raw of writeTargets) {
    if (isEphemeralTarget(raw)) continue;
    const abs = path.isAbsolute(raw) ? realOr(raw) : realOr(path.resolve(hookCwd || wtRoot, raw));
    const rel = path.relative(wtRoot, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      if (agentRole === 'hanlin') {
        return {
          reasonCode: 'hanlin_outside_openspec',
          reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; shell write outside worktree blocked: ${raw}`,
        };
      }
      if (guard && Array.isArray(guard.scopes) && guard.scopes.length > 0) {
        return {
          reasonCode: 'task_bash_scope_escape',
          reason: `[tool-guard] Shell write to ${raw} escapes ${guard.taskId || 'task'} worktree/Write scope`,
        };
      }
      continue;
    }
    if (agentRole === 'hanlin' && rel !== 'openspec' && !rel.startsWith('openspec/')) {
      return {
        reasonCode: 'hanlin_outside_openspec',
        reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; shell write blocked: ${rel}`,
      };
    }
    if (!guard) continue;
    if (Array.isArray(guard.immutablePaths) && guard.immutablePaths.includes(rel)) {
      return { reasonCode: 'ceshi_red_immutable', reason: `[tool-guard] Shell write blocked on immutable ceshi Red test path: ${rel}` };
    }
    if (guard.change && (rel === `openspec/changes/${guard.change}` || rel.startsWith(`openspec/changes/${guard.change}/`))) {
      return { reasonCode: 'frozen_contract_edit', reason: `[tool-guard] Shell write blocked on frozen OpenSpec contract: ${rel}` };
    }
    if (rel !== 'handoff-progress.md' && Array.isArray(guard.scopes) && guard.scopes.length > 0 && !isPathWithinScopesInline(rel, guard.scopes)) {
      return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to ${rel} escapes ${guard.taskId || 'task'} frozen Write scope (${guard.scopes.join(', ')})` };
    }
  }
  return null;
}

const PASEO_POLL_TARGET_RE = /\bpaseo\b|\bget_agent_status\b|\bget_agent_activity\b|\.paseo\/(?:agents|worktrees)\b|\bagent\b/i;
const LOCAL_READINESS_RE = /\b(?:curl|wget|nc|lsof|pg_isready|redis-cli)\b|localhost|127\.0\.0\.1|::1/i;
const LOCAL_CI_OR_LOG_WATCH_RE = /\b(?:gh\s+(?:run|pr)|grep|rg|tail|head|test\s+-[efds]|stat)\b|\/tmp\/|\/private\/tmp\//i;

function isLegitimateLocalWatchLoop(command) {
  if (PASEO_POLL_TARGET_RE.test(command)) return false;
  const sleeps = [...command.matchAll(/\bsleep\s+([^\s;&|)]+)/gi)];
  if (!sleeps.length) return false;
  if (LOCAL_CI_OR_LOG_WATCH_RE.test(command)) {
    return sleeps.every((m) => /^\d+(?:\.\d+)?$/.test(m[1]) && Number(m[1]) <= 30);
  }
  if (LOCAL_READINESS_RE.test(command)) {
    return sleeps.every((m) => /^\d+(?:\.\d+)?$/.test(m[1]) && Number(m[1]) < 10);
  }
  return false;
}

const SED_READ_SCRIPT_RE = /^(?:(?:\d+|\$|\/(?:\\.|[^/\\])*\/)(?:\s*,\s*(?:\d+|\$|\/(?:\\.|[^/\\])*\/))?\s*)?p$/;

function splitReadSegments(command) {
  const segs = [];
  let cur = '';
  let q = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (q) {
      cur += ch;
      if (ch === '\\' && q === '"' && i + 1 < command.length) {
        i += 1;
        cur += command[i];
      } else if (ch === q) q = null;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      cur += ch + command[i + 1];
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      cur += ch;
      continue;
    }
    if (ch === '&' && command[i + 1] === '&') {
      if (cur.trim()) segs.push(cur);
      cur = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      if (cur.trim()) segs.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segs.push(cur);
  return segs;
}

function tokenizeReadSegment(seg) {
  const tokens = [];
  for (const m of seg.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const tok = m[1] ?? m[2] ?? m[3] ?? '';
    if (tok !== '') tokens.push(tok);
  }
  return tokens;
}

const MAX_ALLOWED_HEAD_TAIL_LINES = 120;
const MAX_ALLOWED_HEAD_TAIL_BYTES = 8192;
const MAX_ALLOWED_SED_LINES = 150;

function isEphemeralOrLogFile(filePath) {
  const norm = String(filePath || '').trim().replace(/\\/g, '/');
  if (!norm) return false;
  if (norm.startsWith('/tmp/') || norm.startsWith('/private/tmp/')) return true;
  if (/\.log(?:\.\d+)?$/i.test(norm)) return true;
  const tmpBase = realOr(os.tmpdir()).replace(/\\/g, '/');
  return Boolean(tmpBase) && norm.startsWith(`${tmpBase}/`);
}

function sedScriptSpan(script) {
  const trimmed = String(script || '').trim();
  if (trimmed === 'p') return Number.POSITIVE_INFINITY;
  const m = trimmed.match(/^(\d+)(?:\s*,\s*(\d+|\$))?p$/);
  if (!m) return Number.POSITIVE_INFINITY;
  if (!m[2]) return 1;
  if (m[2] === '$') return Number.POSITIVE_INFINITY;
  const start = Number.parseInt(m[1], 10);
  const end = Number.parseInt(m[2], 10);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return Number.POSITIVE_INFINITY;
  return Math.max(1, end - start + 1);
}

function classifyReadSegment(tokens) {
  const [cmd, ...args] = tokens;
  if (!cmd) return { read: false, allowed: true, largeDump: false, span: 0 };
  if (cmd === 'echo') return { read: false, allowed: true, largeDump: false, span: 0 };
  if (cmd === 'cat') {
    const files = [];
    for (const arg of args) {
      if (arg === '--') continue;
      if (arg === '-') return { read: false, allowed: false, largeDump: false, span: 0 };
      if (arg.startsWith('-')) {
        if (!/^-[nbsvET]+$/.test(arg)) return { read: false, allowed: false, largeDump: false, span: 0 };
        continue;
      }
      files.push(arg);
    }
    const sourceFiles = files.filter((f) => !isEphemeralOrLogFile(f));
    return { read: files.length > 0, allowed: files.length > 0, largeDump: sourceFiles.length > 0, span: sourceFiles.length > 0 ? Number.POSITIVE_INFINITY : 0 };
  }
  if (cmd === 'sed') {
    const flagArgs = args.filter((a) => a.startsWith('-'));
    const nonFlags = args.filter((a) => !a.startsWith('-'));
    if (flagArgs.some((a) => /i/.test(a) && a !== '--')) return { read: false, allowed: false, largeDump: false, span: 0 };
    if (!flagArgs.some((a) => /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a))) return { read: false, allowed: false, largeDump: false, span: 0 };
    if (flagArgs.some((a) => !/^-[nEr]+$/.test(a))) return { read: false, allowed: false, largeDump: false, span: 0 };
    if (nonFlags.length < 2) return { read: false, allowed: false, largeDump: false, span: 0 };
    const script = nonFlags[0].trim();
    if (!SED_READ_SCRIPT_RE.test(script)) return { read: false, allowed: false, largeDump: false, span: 0 };
    const files = nonFlags.slice(1);
    const sourceFiles = files.filter((f) => !isEphemeralOrLogFile(f));
    const span = sourceFiles.length > 0 ? sedScriptSpan(script) * sourceFiles.length : 0;
    return { read: files.length > 0, allowed: files.length > 0, largeDump: span > MAX_ALLOWED_SED_LINES, span };
  }
  if (cmd === 'head' || cmd === 'tail') {
    const files = [];
    let expectKind = null;
    let lineLimit = 10;
    let byteLimit = 0;
    for (const arg of args) {
      if (expectKind) {
        if (!/^[+-]?\d+$/.test(arg)) return { read: false, allowed: false, largeDump: false, span: 0 };
        const val = Math.abs(Number.parseInt(arg, 10));
        if (expectKind === 'c') byteLimit = val;
        else lineLimit = val;
        expectKind = null;
        continue;
      }
      if (arg === '--') continue;
      if (arg === '-n') { expectKind = 'n'; continue; }
      if (arg === '-c') { expectKind = 'c'; continue; }
      if (arg.startsWith('-')) {
        const m = arg.match(/^-(?:([nc])(\d+)|(\d+))$/);
        if (!m) return { read: false, allowed: false, largeDump: false, span: 0 };
        if (m[1] === 'c') byteLimit = Number.parseInt(m[2], 10);
        else lineLimit = Number.parseInt(m[2] || m[3], 10);
        continue;
      }
      files.push(arg);
    }
    if (expectKind) return { read: false, allowed: false, largeDump: false, span: 0 };
    const sourceFiles = files.filter((f) => !isEphemeralOrLogFile(f));
    const totalLines = sourceFiles.length > 0 ? lineLimit * sourceFiles.length : 0;
    const totalBytes = sourceFiles.length > 0 ? byteLimit * sourceFiles.length : 0;
    const largeDump = sourceFiles.length > 0
      && (totalBytes > MAX_ALLOWED_HEAD_TAIL_BYTES || (!byteLimit && totalLines > MAX_ALLOWED_HEAD_TAIL_LINES));
    return { read: files.length > 0, allowed: files.length > 0, largeDump, span: totalLines };
  }
  return { read: false, allowed: false, largeDump: false, span: 0 };
}

/**
 * Pure Bash large file-dump guard: denies unbounded `cat` of source files and oversized
 * `sed -n`/`head`/`tail` dumps (>150 / >120 lines) that would truncate at 8KB and force re-reads.
 * Allows `/tmp/*`, `*.log`, small bounded slices, pipelines, redirections, heredocs, and git/rg/grep.
 */
export function assessBashFileRead(command) {
  if (typeof command !== 'string' || !command.trim()) return null;
  const raw = String(process.env.PIPELINE_BASH_READ_GUARD ?? '').trim().toLowerCase();
  if (raw === 'off' || raw === '0' || raw === 'false') return null;
  const unquoted = stripQuotedArgs(command).replace(/&&/g, '  ');
  if (/[|><`&]/.test(unquoted) || /\$\(/.test(unquoted)) return null;
  const segments = splitReadSegments(command);
  if (!segments.length) return null;
  let sawRead = false;
  let sawLargeDump = false;
  let totalSpan = 0;
  for (const seg of segments) {
    const verdict = classifyReadSegment(tokenizeReadSegment(seg));
    if (!verdict.allowed) return null;
    if (verdict.read) sawRead = true;
    if (verdict.largeDump) sawLargeDump = true;
    totalSpan += verdict.span;
  }
  if (!sawRead || (!sawLargeDump && totalSpan <= MAX_ALLOWED_SED_LINES)) return null;
  return {
    reasonCode: 'bash_file_read_use_native',
    reason: '[tool-guard] Use native Read(file_path, offset, limit) instead of dumping large source files with Bash `cat`/`sed -n`/`head`/`tail`. Bash output is truncated at 8KB by tool-output-hook, forcing a second Read and doubling context usage.',
  };
}

/**
 * Targeted busy-wait guard (ADR-0013):
 * - Allows non-Paseo local Monitor / CI / test-log / readiness watches (`gh run`, `grep /tmp/*.log`, `curl localhost`).
 * - Denies bare idle `sleep >= 15`, Paseo/child-agent polling loops, and `pgrep/ps ... sleep` loops.
 */
export function isBusyWaitPolling(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const standaloneSleep = command.trim().match(/^sleep\s+(\d+(?:\.\d+)?)(?:\s*&&\s*(?:echo|true|date)\b[^\n]*)?$/i);
  if (standaloneSleep && Number(standaloneSleep[1]) >= 15) return true;
  if (/\b(?:pgrep|ps)\b[^\n]*\bsleep\b/i.test(command)) return true;
  const hasPollLoop = /\b(?:while|until)\b[^\n]*\bsleep\b/i.test(command);
  if (hasPollLoop && !isLegitimateLocalWatchLoop(command)) return true;
  return false;
}

const READ_ONLY_GIT_SUBCMDS = new Set([
  'status', 'log', 'diff', 'show', 'rev-parse', 'merge-base', 'ls-files', 'cat-file',
  'for-each-ref', 'describe', 'shortlog', 'blame', 'grep', 'ls-tree', 'rev-list', 'name-rev', 'symbolic-ref',
]);

function primaryRootForWorktree(cwd, repoContext, commonGitDir, realOrResolved) {
  if (typeof cwd !== 'string' || !cwd) return null;
  const ctx = repoContext(cwd);
  if (!ctx || ctx.isPrimary) return null;
  const commonRaw = commonGitDir(ctx.root);
  if (!commonRaw) return null;
  const commonAbs = realOrResolved(commonRaw);
  if (path.basename(commonAbs) !== '.git') return null;
  const primaryRoot = path.dirname(commonAbs);
  return primaryRoot === ctx.root ? null : { ctx, primaryRoot };
}

function targetsPrimary(cwd, ctx, primaryRoot, command, regex, { realOrResolved, isInsideDir }, skipDash = false) {
  for (const match of command.matchAll(regex)) {
    const rawTarget = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!rawTarget || rawTarget.startsWith('$') || (skipDash && rawTarget === '-')) continue;
    let expandedTarget = rawTarget;
    if (rawTarget === '~' || rawTarget.startsWith('~/')) {
      expandedTarget = rawTarget === '~' ? os.homedir() : path.join(os.homedir(), rawTarget.slice(2));
    } else if (rawTarget.startsWith('~')) {
      continue;
    }
    const resolved = realOrResolved(path.isAbsolute(expandedTarget) ? expandedTarget : path.resolve(cwd, expandedTarget));
    if (isInsideDir(primaryRoot, resolved) && !isInsideDir(ctx.root, resolved)) return true;
  }
  return false;
}

function isMutatingPrimaryGitC(command) {
  for (const match of command.matchAll(/(?:^|[;&|(\s])git\s+(?:[^\n;&|]*?\s)?-C\s+(?:"[^"\n]+"|'[^'\n]+'|[^\s;&|()]+)\s+([^\s;&|()]+)(?:\s+([^\n;&|()]+))?/g)) {
    const sub = (match[1] || '').trim().toLowerCase();
    const rest = (match[2] || '').trim();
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
  try {
    fs.mkdirSync(cacheDirPath, { recursive: true });
    fs.writeFileSync(statePath, JSON.stringify({ sessionId, wtRoot, ts: Date.now() }));
  } catch {}
  return true;
}

export function primaryCheckoutWarning(cwd, command, deps) {
  const hasCd = /\bcd\b/.test(command);
  const hasGitC = /\bgit\b[^;&|\n]*\s-C\s/.test(command);
  if (!hasCd && !hasGitC) return null;
  const info = primaryRootForWorktree(cwd, deps.repoContext, deps.commonGitDir, deps.realOrResolved);
  if (!info) return null;
  const { ctx, primaryRoot } = info;
  const suffix = ' (For Tier 3 `pipeline-run.mjs merge`/`cp2-merge`, run from primary checkout directly; `ExitWorktree` only applies to `EnterWorktree` sessions.)';

  if (hasCd && targetsPrimary(cwd, ctx, primaryRoot, command, /(?:^|[;&|(\s])cd\s+(?:-P\s+|-L\s+)?(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()]+))/g, deps, true)) {
    return {
      wtRoot: ctx.root,
      isMutating: false,
      text: `You are in a linked worktree (${ctx.root}); avoid \`cd\` into the shared primary checkout (${primaryRoot}). Use absolute paths for reads, or call \`ExitWorktree\` (\`action: "keep"\`) before running git writes in the primary checkout.${suffix}`,
    };
  }
  if (hasGitC && isMutatingPrimaryGitC(command) && targetsPrimary(cwd, ctx, primaryRoot, command, /(?:^|[;&|(\s])git\s+(?:[^\n;&|]*?\s)?-C\s+(?:"([^"\n]+)"|'([^'\n]+)'|([^\s;&|()]+))/g, deps)) {
    return {
      wtRoot: ctx.root,
      isMutating: true,
      text: `Avoid \`git -C\` mutating the primary checkout (${primaryRoot}) from a worktree. Call \`ExitWorktree\` (\`action: "keep"\`) first to return to ${primaryRoot} (or if \`ExitWorktree\` is no-op, keep primary access read-only or delegate writes to a Paseo agent rooted there).${suffix}`,
    };
  }
  return null;
}
