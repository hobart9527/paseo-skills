// Read-only cleanup listing for a finished change (batched git for-each-ref, zero N+1 ref probes).
import fs from 'node:fs';
import path from 'node:path';
import { parseOptions } from './cli.mjs';
import { runGit, listWorktrees, commonGitDir } from './git.mjs';
import { realOrResolved } from './paths.mjs';
import { listPaseoWorkspaces } from './paseo.mjs';
import { parseTasks } from './tasks.mjs';
import { readTasksMarkdown } from './tasks-source.mjs';
import { readMergeState } from './merge-state.mjs';

const USAGE = 'usage: pipeline-run.mjs cleanup <change-dir> [--json] [--change <name>]';
const CHANGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TASK_ID = String.raw`[A-Za-z][A-Za-z0-9]*-\d+`;
const STAGE_PREFIXES = ['integration', 'author', 'r0', 'final'];
const SHELL_SAFE = /^[A-Za-z0-9._/+=:@%,-]+$/;

const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const shellQuote = (v) => { const t = String(v); return t && SHELL_SAFE.test(t) ? t : `'${t.replace(/'/g, `'\\''`)}'`; };

function changeDirShape(changeDir, change) {
  if (path.basename(path.dirname(changeDir)) === 'archive') {
    return new RegExp(`^\\d{4}-\\d{2}-\\d{2}-${escapeRe(change)}$`).test(path.basename(changeDir)) ? 'archived' : null;
  }
  return path.basename(changeDir) === change ? 'live' : null;
}

const ownedBranch = (branch, change) => Boolean(branch) && (
  STAGE_PREFIXES.some((p) => branch === `${p}/${change}`)
  || new RegExp(`^task/${escapeRe(change)}/${TASK_ID}(?:-a\\d+)?$`).test(branch)
);

/** Single batched `for-each-ref` returning branch name, tip SHA, and upstream ref in 1 git spawn. */
function listBranchInfos(cwd, change) {
  const stageRefs = STAGE_PREFIXES.map((p) => `refs/heads/${p}/${change}`);
  const res = runGit(cwd, ['for-each-ref', '--format=%(refname:short)%00%(objectname)%00%(upstream)', ...stageRefs, `refs/heads/task/${change}/`]);
  if (res.error || res.status !== 0) throw new Error(`git for-each-ref failed: ${(res.stderr || res.error?.message || '').trim()}`);
  const out = [];
  for (const line of res.stdout.split('\n')) {
    if (!line) continue;
    const [branch = '', tip = '', upstream = ''] = line.split('\0');
    if (branch && ownedBranch(branch, change)) out.push({ branch, tip, upstream });
  }
  return out;
}

function ownedWorkspace(byPath, target) {
  return byPath.get(path.resolve(target)) || (() => { try { return byPath.get(fs.realpathSync(target)); } catch { return undefined; } })();
}

export function discoverObjects({ cwd, change }) {
  const paseo = listPaseoWorkspaces();
  if (paseo.error) throw Object.assign(new Error(paseo.error), { code: 3 });
  const byPath = new Map();
  for (const ws of paseo.workspaces) {
    if (typeof ws?.cwd !== 'string' || typeof ws?.workspaceId !== 'string') continue;
    byPath.set(path.resolve(ws.cwd), ws);
    byPath.set(realOrResolved(ws.cwd), ws);
  }
  const objects = [];
  const seen = new Set();
  const trees = listWorktrees(cwd);
  const foreignPrunable = trees.filter((t) => t.prunable && !ownedBranch(t.branch, change)).map((t) => t.path);
  if (foreignPrunable.length) console.warn(`[pipeline-run] not listing stale registrations owned by other changes: ${foreignPrunable.join(', ')}`);
  for (const tree of trees) {
    if (!ownedBranch(tree.branch, change)) continue;
    const key = realOrResolved(tree.path);
    if (seen.has(key)) continue;
    seen.add(key);
    const ws = ownedWorkspace(byPath, tree.path);
    objects.push(ws
      ? { kind: 'paseo-workspace', id: ws.workspaceId, branch: tree.branch, path: tree.path, command: `paseo workspace archive ${shellQuote(ws.workspaceId)}` }
      : { kind: 'git-worktree', id: tree.path, branch: tree.branch, path: tree.path, command: `git worktree remove ${shellQuote(tree.path)}` });
  }
  for (const { branch, tip, upstream } of listBranchInfos(cwd, change)) {
    objects.push({ kind: 'branch', id: branch, branch, path: null, _tip: tip, _upstream: upstream, command: `git branch -d ${shellQuote(branch)}` });
  }
  return { change, objects, trees };
}

function annotate(objects, { cwd, trees }) {
  const listed = new Set(objects.filter((o) => o.path).map((o) => realOrResolved(o.path)));
  for (const obj of objects) {
    if (obj.kind === 'branch') {
      if (obj._tip) obj.tip = obj._tip;
      const checked = obj._upstream || 'HEAD';
      obj.deleteCheck = { ref: checked, merged: runGit(cwd, ['merge-base', '--is-ancestor', `refs/heads/${obj.branch}`, checked]).status === 0 };
      obj.heldBy = trees.filter((t) => t.branch === obj.branch)
        .map((t) => ({ path: t.path, stale: !fs.existsSync(t.path), listed: listed.has(realOrResolved(t.path)) }));
      continue;
    }
    if (!obj.path) continue;
    if (!fs.existsSync(obj.path)) { obj.stale = true; continue; }
    const status = runGit(obj.path, ['--no-optional-locks', 'status', '--porcelain']);
    if (status.error || status.status !== 0) obj.unreadable = true;
    else obj.dirty = status.stdout.trim() !== '';
  }
}

function taskStatus(changeDir, change) {
  let markdown;
  let source;
  try { ({ markdown, source } = readTasksMarkdown(changeDir, change)); }
  catch (err) {
    const file = path.join(changeDir, 'tasks.md');
    if (!fs.existsSync(file)) return { source: null, ids: [], open: [], errors: [err.message] };
    markdown = fs.readFileSync(file, 'utf8');
    source = 'change-dir';
  }
  const { tasks, errors } = parseTasks(markdown);
  return {
    source,
    ids: tasks.map((t) => t.id),
    open: tasks.filter((t) => !t.done).map((t) => t.id),
    errors: errors.map((e) => `${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`),
  };
}

/** Single `for-each-ref` probe discovers existing merge-failure refs before reading blobs. */
function pendingMerges(cwd, change, taskIds) {
  const prefix = `refs/pipeline/merge-failures/${change}/`;
  const listed = runGit(cwd, ['for-each-ref', '--format=%(refname)', prefix]);
  const presentTasks = listed.status === 0
    ? new Set(listed.stdout.split('\n').map((r) => r.trim()).filter((r) => r.startsWith(prefix)).map((r) => r.slice(prefix.length)))
    : new Set(taskIds);
  const pending = [];
  const errors = [];
  for (const task of taskIds) {
    if (!presentTasks.has(task)) continue;
    try {
      const state = readMergeState(cwd, change, task);
      if (state?.status === 'pending') pending.push({ task, tip: state.tip });
    } catch (err) { errors.push({ task, error: err.message }); }
  }
  return { pending, errors };
}

function shape(o) {
  const out = { kind: o.kind, id: o.id, branch: o.branch, path: o.path, command: o.command };
  for (const k of ['tip', 'stale', 'dirty', 'unreadable', 'deleteCheck']) if (o[k]) out[k] = o[k];
  if (o.heldBy?.length) out.heldBy = o.heldBy;
  return out;
}

function notes(obj) {
  const list = [];
  if (obj.stale) list.push('directory is gone');
  if (obj.dirty) list.push('worktree has uncommitted changes; removal will refuse');
  if (obj.unreadable) list.push('cannot read worktree status');
  if (obj.deleteCheck && !obj.deleteCheck.merged) list.push(`tip is not merged into ${obj.deleteCheck.ref}; branch -d will refuse`);
  for (const h of obj.heldBy ?? []) {
    list.push(`held by worktree ${h.path}${h.stale ? ', stale registration' : ''}; ${h.listed ? 'run that worktree\'s listed command first' : 'that registration is not listed here and must be cleared first'}`);
  }
  return list.length ? ` (${list.join('; ')})` : '';
}

export function runCleanup(argv, { cwd = process.cwd(), stdout = (l) => console.log(l), stderr = (l) => console.error(l) } = {}) {
  const fail = (msg, code = 2) => { stderr(`[pipeline-run] ${msg}`); return code; };
  let parsed;
  try { parsed = parseOptions(argv, { json: 'boolean', change: 'value' }); }
  catch (err) { return fail(err.message); }
  if (parsed.positional.length !== 1) return fail(`cleanup needs <change-dir>\n${USAGE}`);
  const changeDir = path.resolve(parsed.positional[0]);
  if (!fs.existsSync(path.join(changeDir, 'tasks.md'))) return fail(`no tasks.md in ${changeDir}`, 3);
  let change = parsed.options.change;
  if (change !== undefined && !CHANGE_NAME.test(change)) return fail(`--change ${change} is not a valid change name`);
  if (change === undefined) {
    if (path.basename(path.dirname(changeDir)) === 'archive' && /^\d{4}-\d{2}-\d{2}-.+$/.test(path.basename(changeDir))) {
      return fail(`${changeDir} looks archived; run cleanup before \`openspec archive\`, or pass --change <name>`, 3);
    }
    change = path.basename(changeDir);
  }
  if (!changeDirShape(changeDir, change)) {
    return fail(`--change ${change} does not name ${changeDir}; expected a live \`<change-dir>\` whose basename is \`${change}\`, or an archived \`<archive>/<YYYY-MM-DD>-${change}\`\n${USAGE}`);
  }
  const acting = commonGitDir(cwd);
  if (!acting) return fail(`cannot determine the repository ${cwd} acts on`, 3);
  const target = commonGitDir(changeDir);
  if (!target) return fail(`cannot determine the repository for ${changeDir}`, 3);
  if (target !== acting) return fail(`${changeDir} (${target}) belongs to a different repository than the one this command acts on, ${cwd} (${acting}); run cleanup from that repository's checkout`);

  let discovered;
  try { discovered = discoverObjects({ cwd, change }); }
  catch (err) { return fail(err.message, err.code ?? 3); }
  annotate(discovered.objects, { cwd, trees: discovered.trees });
  const tasks = taskStatus(changeDir, change);
  const { pending, errors: markerErrors } = pendingMerges(cwd, change, tasks.ids);
  const exit = markerErrors.length || tasks.errors.length ? 3 : 0;

  if (parsed.options.json) {
    stdout(JSON.stringify({
      change, repository: acting, tasks: { source: tasks.source, open: tasks.open, errors: tasks.errors },
      pendingMerges: pending, pendingMergeErrors: markerErrors, objects: discovered.objects.map(shape), exit,
    }, null, 2));
    return exit;
  }
  stdout(`${change} (repository ${acting})`);
  stdout(`tasks: ${tasks.source ?? 'unreadable'}${tasks.open.length ? `, open: ${tasks.open.join(', ')}` : ', all Done'}`);
  if (tasks.errors.length) stdout(`tasks errors: ${tasks.errors.join('; ')}`);
  for (const m of pending) stdout(`pending merge marker: ${m.task} @ ${m.tip}`);
  for (const e of markerErrors) stdout(`unreadable merge marker: ${e.task}: ${e.error}; pending merge state cannot be determined for it`);
  for (const o of discovered.objects) stdout(`[${o.kind}] ${o.id}${o.path ? ` ${o.path}` : ''} -> ${o.command}${o.tip ? ` (tip ${o.tip})` : ''}${notes(o)}`);
  stdout('read-only: nothing was executed; obtain approval and run each command by hand');
  return exit;
}
