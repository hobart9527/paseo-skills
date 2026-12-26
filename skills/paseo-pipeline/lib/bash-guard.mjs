// Hard Bash PreToolUse guards: write-escape confinement, slice merge bypass block, and busy-wait block.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { realOr, inspectWorktreeAt, primaryRootFromGitDir, readTaskGuard, readEffectiveTaskGuard, detectPipelineAgentRole, evaluateWriteBoundary, isValidHumanAcceptReason, pathsOverlap } from './hook-core.mjs';
import { readChangeStateField } from './change-state.mjs';

const TMP_BASES = new Set([realOr(os.tmpdir()), '/tmp', '/private/tmp']);
const DESTRUCTIVE_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b|checkout\s+--|restore\b)/;
const ORCHESTRATOR_DESTRUCTIVE_GIT_RE = /\bgit\s+(?:reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b)/;
const INLINE_MUTATE_RE = /(?:^|[;&|(\s])(?:perl\s+-[^\s]*i\b|truncate(?:\s|$)|patch(?:\s|$))/;
const WORKER_BLOCKED_GIT_RE = /\bgit\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|apply\b|checkout\s+--|restore\b)/;
const SHARED_LEASE_BLOCKED_GIT_RE = /\bgit\s+(?:commit\b|reset\b|rebase\b|checkout\s+--|clean\b|restore\b)/;
const WORKER_INLINE_MUTATE_RE = /(?:^|[;&|(\s])(?:patch(?:\s|$)|perl\s+-[^\s]*i\b|truncate(?:\s|$))/;
const MUT_CMD_RE = /(?:^|[;&|(\s])(?:sed\s+-[^\s]*i\b|perl\s+-[^\s]*i\b|tee\b|rm\b|mv\b|cp\b|truncate\b|patch\b|git\s+(?:push\b|reset\s+--hard\b|clean\s+(?:[^\n;&|]*?(?:-[a-zA-Z]*f|--force\b))|commit\b|add\b|apply\b|checkout\s+--|restore\b))/;
const PASEO_POLL_RE = /\bpaseo\b|\bget_agent_status\b|\bget_agent_activity\b|\.paseo\/(?:agents|worktrees)\b|\bagent\b/i;
const LOCAL_READY_RE = /\b(?:curl|wget|nc|lsof|pg_isready|redis-cli)\b|localhost|127\.0\.0\.1|::1/i;
const LOCAL_WATCH_RE = /\b(?:gh\s+(?:run|pr)|grep|rg|tail|head|test\s+-[efds]|stat)\b|\/tmp\/|\/private\/tmp\//i;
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

function splitSegments(cmd, { splitAll = true, withSep = false } = {}) {
  const segs = [];
  let [cur, q] = ['', null];
  const push = (sep) => { if (cur.trim()) segs.push(withSep ? { seg: cur, sep } : cur); cur = ''; };
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (q) { cur += ch; if (ch === '\\' && q === '"' && i + 1 < cmd.length) cur += cmd[++i]; else if (ch === q) q = null; continue; }
    if (ch === '\\' && i + 1 < cmd.length) { cur += ch + cmd[++i]; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (!splitAll && ch === '&' && cmd[i + 1] === '&') { push('&&'); i += 1; continue; }
    if (ch === ';' || ch === '\n' || (splitAll && (ch === '&' || ch === '|'))) { push(ch); continue; }
    cur += ch;
  }
  push('');
  return segs;
}

const tokenize = (text) => [...String(text || '').matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '').filter(Boolean);

function isEphemeralPath(p, wtRoot = null, { allowLogs = false, allowJsonl = false } = {}) {
  const norm = String(p || '').trim().replace(/\\/g, '/');
  if (!norm || norm === '/dev/null' || norm.startsWith('&')) return true;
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
  const collectPos = (argsText, valueOpts, skipScriptAfterE) => {
    const out = [];
    let [dd, expectScript, expectVal] = [false, false, false];
    for (const tok of tokenize(argsText)) {
      if (expectScript) { expectScript = false; continue; }
      if (expectVal) { expectVal = false; continue; }
      if (!dd && tok === '--') { dd = true; continue; }
      if (!dd && tok.startsWith('-') && tok !== '-') {
        if (skipScriptAfterE && /^-[^-]*e$/.test(tok)) expectScript = true;
        else if (valueOpts.has(tok)) expectVal = true;
        continue;
      }
      if (tok === '-') continue;
      out.push(tok);
    }
    return out;
  };
  const perlM = /\bperl\s+-[^\s]*i\b/.test(unqSeg) ? seg.match(/(?:^|\s)perl\s+(.+?)\s*$/) : null;
  if (perlM) {
    hasOp = true;
    targets.push(...collectPos(perlM[1], new Set(['-I', '-M', '-m', '-x']), true));
  }
  const truncateM = /(?:^|\s)truncate\b/.test(unqSeg) ? seg.match(/(?:^|\s)truncate\s+(.+?)\s*$/) : null;
  if (truncateM) {
    hasOp = true;
    targets.push(...collectPos(truncateM[1], new Set(['-s', '--size', '-r', '--reference']), false));
  }
  const patchM = /(?:^|\s)patch\b/.test(unqSeg) ? seg.match(/(?:^|\s)patch\s+(.+?)\s*$/) : null;
  if (patchM) {
    hasOp = true;
    targets.push(...collectPos(patchM[1], new Set(['-i', '--input', '-p', '--strip', '-d', '--directory', '-b', '--backup-prefix', '-B', '--prefix', '-z', '--suffix', '-F', '--fuzz', '-V', '--version-control', '-r', '--reject-file', '-o', '--output']), false));
  }
  const gitRestoreM = /(?:^|\s)git\s+restore\b/.test(unqSeg) ? seg.match(/(?:^|\s)git\s+restore\s+(.+?)\s*$/) : null;
  if (gitRestoreM) {
    hasOp = true;
    targets.push(...collectPos(gitRestoreM[1], new Set(['-s', '--source', '--conflict', '--pathspec-from-file']), false));
  }
  const gitCheckoutPathsM = /(?:^|\s)git\s+checkout\s+--\s+(.+?)\s*$/.test(unqSeg) ? seg.match(/(?:^|\s)git\s+checkout\s+--\s+(.+?)\s*$/) : null;
  if (gitCheckoutPathsM) {
    hasOp = true;
    targets.push(...tokenize(gitCheckoutPathsM[1]));
  }
  if (/(?:^|\s)git\s+apply\b/.test(unqSeg)) hasOp = true;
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
  const hasSharedGit = SHARED_LEASE_BLOCKED_GIT_RE.test(unquoted);
  if (!hasRedir && !hasMutCmd && !hasSharedGit) return null;

  const info = hookCwd ? inspectWorktreeAt(hookCwd) : null;
  const guard = info?.isLinked ? readEffectiveTaskGuard(info.gitDir) : null;
  const binding = info?.isLinked && !guard ? readChangeStateField(info.gitDir, 'binding') : null;
  const isBoundSpecOrchestrator = Boolean(!guard && binding?.mode === 'openspec' && binding?.strictTdd === true);
  const isPendingSpec = Boolean(binding?.mode === 'openspec' && binding?.pendingSpec === true);
  const agentRole = detectPipelineAgentRole([primaryRootFromGitDir(info?.gitDir), hookCwd, info?.wtRoot]);
  const roRole = agentRole === 'anchasi' || agentRole === 'chanpin' ? agentRole : null;
  const envSharedLease = process.env.PIPELINE_SHARED_WORKTREE_LEASE === '1';
  if (!roRole && agentRole !== 'hanlin' && !guard && !isBoundSpecOrchestrator && !isPendingSpec && !envSharedLease) return null;

  const wtRoot = info?.wtRoot;
  if (guard?.readOnly === true || roRole) {
    if (hasMutCmd || extractRedirTargets(command).some((t) => !isEphemeralPath(t, wtRoot))) {
      return { reasonCode: 'readonly_role_bash_write', reason: `[tool-guard] Read-only role (${roRole || guard?.role || 'observer'}) cannot run mutating shell commands or file redirections.` };
    }
    return null;
  }
  if (agentRole === 'hanlin' && (DESTRUCTIVE_GIT_RE.test(unquoted) || INLINE_MUTATE_RE.test(unquoted))) {
    return { reasonCode: 'hanlin_outside_openspec', reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/; mutating command blocked.' };
  }
  if (isBoundSpecOrchestrator && (ORCHESTRATOR_DESTRUCTIVE_GIT_RE.test(unquoted) || INLINE_MUTATE_RE.test(unquoted))) {
    return { reasonCode: 'orchestrator_direct_code_edit', reason: '[tool-guard] Orchestrator cannot run destructive or inline-mutating shell commands on a bound Tier 2-Spec feature worktree. Dispatch a leased worker via `wave_dispatch`.' };
  }
  if (guard && (WORKER_BLOCKED_GIT_RE.test(unquoted) || WORKER_INLINE_MUTATE_RE.test(unquoted))) {
    return { reasonCode: 'task_destructive_git', reason: `[tool-guard] Guarded task worker (${guard.taskId || 'task'}) cannot run destructive git or inline-mutating shell commands (patch/perl -i/truncate/git push/apply/checkout --/restore/reset/clean).` };
  }
  if ((guard?.sharedWorktree === true || envSharedLease) && SHARED_LEASE_BLOCKED_GIT_RE.test(unquoted)) {
    return { reasonCode: 'shared_worktree_git_mutation', reason: `[tool-guard] Shared-worktree file-lease worker (${guard?.taskId || 'lease'}) cannot run git commit/reset/rebase/checkout/clean/restore; edit leased files only and let the parent coordinator commit.` };
  }

  // Targets carry their segment cwd: advance only across pure `&&` after a standalone literal `cd <dir>`; any `;`/`\n`/`||` after `cd` fails closed as unknown.
  const segs = []; let curDir = hookCwd || wtRoot, cdTouched = false;
  for (const { seg, sep } of splitSegments(command, { splitAll: false, withSep: true })) {
    const start = curDir, unq = stripQuotedArgs(seg), toks = tokenize(unq), k = toks.indexOf('cd'), dir = toks[k + 1], hasOr = /\|\|/.test(unq);
    if (k > -1) { cdTouched = true; curDir = sep === '&&' && !hasOr && curDir && toks.length === k + 2 && dir !== '-' && /^[A-Za-z0-9_.@%+=:,\-/]+$/.test(dir) && !/["'\\$`]/.test(seg) && toks.slice(0, k).every((t) => /^(?:[A-Za-z_][A-Za-z0-9_]*=|do|then|else)$/.test(t)) ? (path.isAbsolute(dir) ? dir : path.resolve(curDir, dir)) : null; }
    else if (hasOr && cdTouched) curDir = null;
    segs.push({ seg, start: hasOr && cdTouched ? null : start, dir: curDir });
    if (sep && sep !== '&&' && cdTouched) curDir = null;
  }
  const writeTargets = segs.flatMap(({ seg, start }) => extractRedirTargets(seg).map((raw) => ({ raw, op: 'redir', dir: start })));
  for (const { seg, dir } of segs) for (const fine of splitSegments(seg, { splitAll: true })) {
    const unqSeg = stripQuotedArgs(fine);
    const isPureRmSeg = /(?:^|\s)rm\b/.test(unqSeg) && !/(?:^|\s)(?:sed\s+-[^\s]*i|perl\s+-[^\s]*i|tee|mv|cp|truncate|patch)\b/.test(unqSeg);
    const { hasOp, targets } = collectCommandTargets(fine, unqSeg);
    if (hasOp && !targets.length) {
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: '[tool-guard] Author role (hanlin) may only modify files under openspec/.' };
      if (isPendingSpec) return { reasonCode: 'pending_spec_contract', reason: '[tool-guard] Contract-before-code lock: pending OpenSpec contract blocks unparsed mutating shell commands until bind-change completes.' };
      if (isBoundSpecOrchestrator) return { reasonCode: 'orchestrator_direct_code_edit', reason: '[tool-guard] Orchestrator cannot run unparsed mutating shell commands on a bound Tier 2-Spec feature worktree. Dispatch a leased worker via `wave_dispatch`.' };
      if (guard?.scopes?.length) return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Unparsed mutating shell command blocked under ${guard.taskId || 'task'} Write scope guard.` };
    }
    for (const raw of targets) writeTargets.push({ raw, op: isPureRmSeg ? 'rm' : 'write', dir });
  }
  if (!wtRoot) return null;

  for (const { raw, op, dir } of writeTargets) {
    if (isEphemeralPath(raw, wtRoot)) continue;
    if (/(?:\$(?:\{?[A-Za-z_]\w*|\(|[0-9@*#?$!-])?|`)/.test(raw)) {
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; blocked unexpanded shell target: ${raw}` };
      if (isPendingSpec) return { reasonCode: 'pending_spec_contract', reason: `[tool-guard] Contract-before-code lock: pending OpenSpec contract blocks unexpanded shell write target (${raw}) until bind-change completes.` };
      if (guard?.scopes?.length || guard?.readOnly) return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to unexpanded variable/substitution target (${raw}) blocked under ${guard.taskId || 'task'} guard.` };
    }
    // A relative target after an unresolvable `cd` cannot be proven in scope: fail closed.
    const abs = path.isAbsolute(raw) ? realOr(raw) : dir ? realOr(path.resolve(dir, raw)) : null;
    if (!abs) return agentRole === 'hanlin' ? { reasonCode: 'hanlin_outside_openspec', reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; blocked write after unresolvable cd: ${raw}` } : isPendingSpec ? { reasonCode: 'pending_spec_contract', reason: '[tool-guard] Contract-before-code lock: pending OpenSpec contract blocks shell writes after an unresolvable cd until bind-change completes.' } : isBoundSpecOrchestrator ? { reasonCode: 'orchestrator_direct_code_edit', reason: '[tool-guard] Orchestrator cannot run shell writes after an unresolvable cd on a bound Tier 2-Spec feature worktree. Dispatch a leased worker via wave_dispatch.' } : { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to relative target ${raw} after an unresolvable \`cd\` cannot be confined to the ${guard?.taskId || 'lease'} worktree/Write scope.` };
    if (isEphemeralPath(abs, wtRoot)) continue;
    const rel = path.relative(wtRoot, abs).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      if (agentRole === 'hanlin') return { reasonCode: 'hanlin_outside_openspec', reason: `[tool-guard] Author role (hanlin) may only modify files under openspec/; blocked: ${raw}` };
      if (guard?.scopes?.length) return { reasonCode: 'task_bash_scope_escape', reason: `[tool-guard] Shell write to ${raw} escapes ${guard.taskId || 'task'} worktree/Write scope` };
      continue;
    }
    if (op === 'rm' && guard && !guard.readOnly && agentRole !== 'hanlin' && !(Array.isArray(guard.immutablePaths) && guard.immutablePaths.some((p) => pathsOverlap(rel, p))) && isStrictlyUntrackedInWorktree(wtRoot, rel)) continue;
    const violation = evaluateWriteBoundary({ root: wtRoot, rel, gitDir: info?.isLinked ? info.gitDir : null, callerCwd: hookCwd, checkCallerInWt: false, prefix: '[tool-guard]', scopeCode: 'task_bash_scope_escape', isShell: true });
    if (violation) return violation;
  }
  return null;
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
        reason: `[tool-guard] Bare \`git merge\` targeting guarded branch ${branch} bypasses outer delivery gates. Use \`wave_dispatch\` inside a single feature worktree and ship via \`tier2-ship\`.`,
      };
    }
  }
  return null;
}

function extractReasonArg(seg) {
  const m = seg.match(/--reason(?:=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/i);
  if (!m) return '';
  return (m[1] ?? m[2] ?? m[3] ?? '').replace(/\r?\n+/g, ' ').trim();
}

// Search/display segments only mention verdict text; they cannot record one unless they nest a command
// substitution or an exec-capable flag (rg --pre/--pre-glob/--hostname-bin, ag/ack --pager, git grep -O, git --ext-diff/--textconv).
const REVIEW_SEARCH_CMDS = new Set(['rg', 'grep', 'egrep', 'fgrep', 'ag', 'ack', 'echo', 'printf']);
const REVIEW_SEARCH_GIT = new Set(['grep', 'log', 'show', 'diff']);
const REVIEW_SEARCH_EXEC_FLAG_RE = /(?:^|\s)--(?:pre(?:-glob)?|hostname-bin|pager|open-files-in-pager|ext-diff|textconv)\b|(?:^|\s)-[A-Za-z0-9]*O/;
function isReviewSearchSegment(seg) {
  if (/`|[$<>]\(/.test(seg)) return false;
  const t = tokenize(seg);
  let i = 0;
  while (i < t.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(t[i])) i += 1;
  const isEcho = t[i] === 'echo' || t[i] === 'printf';
  if (!isEcho && !REVIEW_SEARCH_CMDS.has(t[i]) && !(t[i] === 'git' && REVIEW_SEARCH_GIT.has(t[i + 1]))) return false;
  return isEcho || !REVIEW_SEARCH_EXEC_FLAG_RE.test(seg);
}

export function assessAiHumanAccept(command) {
  if (typeof command !== 'string' || !command.trim()) return null;
  for (const seg of splitSegments(stripHeredocBodies(command), { splitAll: true })) {
    if (!/\brecord-review\b/i.test(seg) || isReviewSearchSegment(seg)) continue;
    if (/(?:--verdict(?:=|\s+)|['"\s])HUMAN_ACCEPT\b/i.test(seg) || /\bhuman-accept\b/i.test(seg)) {
      const reason = extractReasonArg(seg);
      if (!isValidHumanAcceptReason(reason)) {
        return {
          reasonCode: 'ai_human_accept_unconfirmed',
          reason: '[tool-guard] HUMAN_ACCEPT requires explicit --reason (>=10 chars) quoting the user\'s explicit acceptance decision. Never infer acceptance from bare "继续"/"ok"; ask the user to choose Accept, +1 extra review round (--extra-round), or Abort.',
        };
      }
    }
  }
  return null;
}

export function assessSelfSignedReviewPass(command, hookCwd = null) {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (String(process.env.PIPELINE_ROLE || '').trim().toLowerCase() === 'anchasi') return null;
  const cwd = hookCwd || process.cwd();
  const cwdInfo = inspectWorktreeAt(cwd);
  const roots = [primaryRootFromGitDir(cwdInfo?.gitDir), cwdInfo?.wtRoot, cwd].filter(Boolean);
  if (detectPipelineAgentRole(roots) === 'anchasi') return null;
  const cwdGuard = cwdInfo?.gitDir ? readEffectiveTaskGuard(cwdInfo.gitDir) : null;
  const isReviewerGuard = Boolean(
    cwdGuard
    && (String(cwdGuard.role || '').trim().toLowerCase() === 'anchasi'
      || (cwdGuard.readOnly === true && typeof cwdGuard.taskId === 'string' && cwdGuard.taskId.startsWith('review:'))),
  );
  if (isReviewerGuard) return null;

  for (const seg of splitSegments(stripHeredocBodies(command), { splitAll: true })) {
    if (!/\brecord-review\b/i.test(seg) || isReviewSearchSegment(seg)) continue;
    if (/(?:--verdict(?:=|\s+))['"]?PASS\b/i.test(seg)) {
      return {
        reasonCode: 'self_signed_review_pass',
        reason: '[tool-guard] Non-reviewer sessions cannot record --verdict PASS directly (separation of powers). Dispatch independent `slice_review` (anchasi) instead; non-behavioral descendant commits automatically inherit an existing PASS, and human overrides require --verdict HUMAN_ACCEPT with an explicit --reason.',
      };
    }
  }
  return null;
}

export function assessDirtyFeatureBranchOff(command, hookCwd = null) {
  if (typeof command !== 'string' || !command.trim()) return null;
  if (String(process.env.PIPELINE_ALLOW_DIRTY_BASE ?? '').trim() === '1') return null;
  let curCwd = hookCwd || process.cwd();
  for (const seg of splitSegments(stripHeredocBodies(command), { splitAll: true })) {
    const tokens = tokenize(seg);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i += 1;
    if (tokens[i] === 'cd' && tokens[i + 1]) {
      curCwd = path.isAbsolute(tokens[i + 1]) ? tokens[i + 1] : path.resolve(curCwd, tokens[i + 1]);
      continue;
    }
    let gitCwd = curCwd;
    if (!tokens[i] || !/(?:^|\/)git$/.test(tokens[i])) continue;
    i += 1;
    while (i < tokens.length) {
      const t = tokens[i];
      if (t === '-C' && tokens[i + 1]) { gitCwd = path.isAbsolute(tokens[i + 1]) ? tokens[i + 1] : path.resolve(gitCwd, tokens[i + 1]); i += 2; continue; }
      if (['-c', '--git-dir', '--work-tree', '--namespace'].includes(t)) { i += 2; continue; }
      if (t.startsWith('-')) { i += 1; continue; }
      break;
    }
    if (tokens[i] !== 'worktree' || tokens[i + 1] !== 'add') continue;
    let newBranch = null;
    const positionals = [];
    for (i += 2; i < tokens.length; i += 1) {
      const t = tokens[i];
      if ((t === '-b' || t === '-B') && tokens[i + 1]) { newBranch = tokens[++i]; continue; }
      if (['--reason'].includes(t)) { i += 1; continue; }
      if (t.startsWith('-')) continue;
      positionals.push(t);
    }
    if (!newBranch || !/^(?:feat|feature)\//i.test(newBranch)) continue;
    const baseArg = positionals[1] || '';
    if (baseArg && baseArg !== 'HEAD' && baseArg !== '@') continue;
    const brRes = spawnSync('git', ['-C', gitCwd, 'symbolic-ref', '--short', '-q', 'HEAD'], { encoding: 'utf8', timeout: 3000 });
    const currentBranch = brRes.status === 0 ? brRes.stdout.trim() : '';
    if (!currentBranch || currentBranch === 'main' || currentBranch === 'master') continue;
    return {
      reasonCode: 'dirty_feature_base',
      reason: `[tool-guard] Refusing to branch ${newBranch} from non-default branch "${currentBranch}" using implicit ${baseArg || 'HEAD'}. Pass explicit \`main\` (or use \`change_start\`), or set PIPELINE_ALLOW_DIRTY_BASE=1 if intentionally stacking.`,
    };
  }
  return null;
}

const REAL_WAIT_IO_RE = /\b(?:fs\.|fetch\b|https?\b|spawn\b|exec\b|sqlite\b|git\b)|\b(?:require|import)\s*\(/i;
const PURE_WAIT_CALL_RE = /^(?:console\.log|process\.stdout\.write|process\.exit)\s*\((?:[^()"'`]|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)*\)$/;
const PY_PRINT_CALL_RE = /^print\s*\((?:[^()"']|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')*\)$/;

function evalSimpleProduct(expr, allowFloat = false) {
  const clean = String(expr || '').trim();
  const re = allowFloat ? /^\d+(?:\.\d+)?(?:\s*\*\s*\d+(?:\.\d+)?)*$/ : /^\d[\d_]*(?:\s*\*\s*\d[\d_]*)*$/;
  if (!re.test(clean)) return null;
  const val = clean.split('*').reduce((acc, part) => acc * Number(part.replace(/_/g, '').trim()), 1);
  return Number.isFinite(val) ? val : null;
}

function isPureWaitBody(body) {
  const inner = body.trim().replace(/^\{|\}$/g, '').trim();
  if (!inner) return true;
  return inner.split(';').map((s) => s.trim()).filter(Boolean).every((s) => PURE_WAIT_CALL_RE.test(s));
}

function isNodePureTimerWait(script) {
  const s = script.trim().replace(/;+\s*$/, '');
  if (!s || REAL_WAIT_IO_RE.test(s)) return false;
  const atomics = s.match(/^(?:(?:const|let|var)\s+\w+\s*=\s*new\s+(?:Int32Array|SharedArrayBuffer)\([^;{}]*\)\s*;\s*)*Atomics\.wait\s*\(\s*(?:\w+|new\s+Int32Array\s*\(\s*(?:\w+|new\s+SharedArrayBuffer\s*\(\s*\d[\d_]*\s*\))\s*\))\s*,\s*[^,()]+\s*,\s*[^,()]+\s*,\s*([^,()]+)\s*\)$/);
  if (atomics) {
    const delay = evalSimpleProduct(atomics[1]);
    return delay !== null && delay >= 15_000;
  }
  const st = s.match(/^setTimeout\s*\(([\s\S]+)\)$/);
  if (!st) return false;
  const inner = st[1];
  const comma = inner.lastIndexOf(',');
  if (comma < 0) return false;
  const delay = evalSimpleProduct(inner.slice(comma + 1));
  if (delay === null || delay < 15_000) return false;
  const cb = inner.slice(0, comma).trim();
  const arrow = cb.match(/^(?:async\s*)?\(\s*\)\s*=>\s*([\s\S]*)$/);
  if (arrow) return isPureWaitBody(arrow[1]);
  const fn = cb.match(/^(?:async\s*)?function\s*\(\s*\)\s*(\{[\s\S]*\})$/);
  return Boolean(fn && isPureWaitBody(fn[1]));
}

function isPythonPureSleep(script) {
  const stmts = script.split(/[;\n]+/).map((s) => s.trim()).filter(Boolean);
  if (!stmts.length) return false;
  let hasTimeImport = false;
  let hasSleepImport = false;
  let hasLongSleep = false;
  for (const stmt of stmts) {
    if (stmt === 'import time') { hasTimeImport = true; continue; }
    if (stmt === 'from time import sleep') { hasSleepImport = true; continue; }
    if (PY_PRINT_CALL_RE.test(stmt)) continue;
    const sleepMatch = stmt.match(/^(time\.sleep|sleep)\s*\(([^()]+)\)$/);
    if (!sleepMatch) return false;
    if ((sleepMatch[1] === 'time.sleep' && !hasTimeImport) || (sleepMatch[1] === 'sleep' && !hasSleepImport)) return false;
    const secs = evalSimpleProduct(sleepMatch[2], true);
    if (secs === null) return false;
    if (secs >= 15) hasLongSleep = true;
  }
  return hasLongSleep;
}

export function isBusyWaitPolling(command) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const trimmed = command.trim();
  const standalone = trimmed.match(/^sleep\s+(\d+(?:\.\d+)?)(?:\s*&&\s*(?:echo|true|date)\b[^\n]*)?$/i);
  if (standalone && Number(standalone[1]) >= 15) return true;
  const nodeEval = trimmed.match(/^node\s+(?:-e|--eval)\s+(["'])([\s\S]*)\1$/);
  if (nodeEval && isNodePureTimerWait(nodeEval[2])) return true;
  const pyEval = trimmed.match(/^python3?\s+-c\s+(["'])([\s\S]*)\1$/);
  if (pyEval && isPythonPureSleep(pyEval[2])) return true;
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
