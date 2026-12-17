#!/usr/bin/env node
// Deterministic next-action list for the main session: one read-only query over git and Paseo.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { parseTasks } from './lib/tasks.mjs';
import { frontier } from './lib/frontier.mjs';
import { runGit, commonGitDir, resolveCommit, repoTopLevel, gitMaybe } from './lib/git.mjs';
import { readMergeState } from './lib/merge-state.mjs';
import { readTasksMarkdown, doneVerification } from './lib/tasks-source.mjs';
import { parseOptions, planOptions, isMain, emitOut } from './lib/cli.mjs';
import { ROLE_NAMES, RECOGNIZED_NON_WORKER_STAGE_ROLES, WRITER_ROLES, recommendedWorkerRole } from './lib/roles.mjs';
import { listPaseoAgents, inspectPaseoAgent } from './lib/paseo.mjs';

const LEGACY_PREFIX_RE = new RegExp(`^(${ROLE_NAMES.join('|')})-`);
const WORKER_ROLE_RE = new RegExp(`^(${[...WRITER_ROLES].join('|')})$`);
const NON_WORKER_ROLE_RE = new RegExp(`^(${RECOGNIZED_NON_WORKER_STAGE_ROLES.join('|')})$`);
const VALID_STATUS = new Set(['running', 'initializing', 'idle', 'closed', 'error']);
const isBusy = (s) => s === 'running' || s === 'initializing';
const expandHome = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

export function runNextActions(argv = process.argv.slice(2), { cwd = process.cwd(), quiet = false } = {}) {
  const fail = (msg, code = 3) => {
    const out = `[next-actions] ${msg}`;
    if (!quiet) console.error(out);
    return { status: code, stderr: out };
  };
  let parsedArgs;
  try { parsedArgs = parseOptions(argv, planOptions); } catch (err) { return fail(err.message, 2); }
  const { positional, options: flags } = parsedArgs;
  if (positional.length !== 1) return fail('needs <change-dir>', 2);

  const numOpt = (name, fallback) => {
    if (flags[name] === undefined) return fallback;
    const v = Number(flags[name]);
    return Number.isFinite(v) && v > 0 ? v : null;
  };
  const workerCap = numOpt('worker-cap', 8);
  if (workerCap === null) return fail('--worker-cap needs a positive number', 2);
  const idleMinutes = numOpt('idle-minutes', 15);
  if (idleMinutes === null) return fail('--idle-minutes needs a positive number', 2);
  const extraChanges = flags['other-change'] ?? [];
  if (extraChanges.some((v) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v))) return fail('--other-change needs a change ID', 2);

  const changeDir = path.resolve(cwd, positional[0] || '.');
  const change = path.basename(changeDir);
  let markdown;
  let tasksSource;
  try { ({ markdown, source: tasksSource } = readTasksMarkdown(changeDir, change)); }
  catch (err) { return fail(`cannot read tasks.md: ${err.message}`); }
  const { tasks, errors } = parseTasks(markdown);
  if (!tasks.length) errors.push({ code: 'EMPTY_TASKS', message: 'tasks.md parsed to zero tasks' });
  if (errors.length) return fail(`invalid tasks.md (${tasksSource}):\n${errors.map((e) => `${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`).join('\n')}`);
  const done = tasks.filter((t) => t.done).map((t) => t.id);

  const gitRes = (gitArgs, dir = changeDir) => {
    const r = runGit(dir, gitArgs);
    return r.error || r.status !== 0 ? { err: `git ${gitArgs.join(' ')} failed: ${r.stderr || r.error?.message || ''}` } : { out: r.stdout };
  };
  if (gitRes(['rev-parse', '--is-inside-work-tree']).err) return fail(gitRes(['rev-parse', '--is-inside-work-tree']).err);

  const integrationSha = resolveCommit(changeDir, `refs/heads/integration/${change}`);
  const doneUnverified = doneVerification(change, tasks, changeDir, integrationSha);
  const taskIdSet = new Set(tasks.map((t) => t.id));
  const refsRes = gitRes(['for-each-ref', '--format=%(refname:short)%00%(objectname)', `refs/heads/task/${change}/`]);
  if (refsRes.err) return fail(refsRes.err);

  // Pick only the newest attempt per task BEFORE running merge-base / git log.
  const newestByTask = new Map();
  for (const line of refsRes.out.split('\n').filter(Boolean)) {
    const [ref, tip] = line.split('\0');
    const id = ref.slice(`task/${change}/`.length).replace(/-a\d+$/, '');
    if (!taskIdSet.has(id)) continue;
    const attemptNumber = Number(ref.match(/-a(\d+)$/)?.[1] ?? 1);
    const prev = newestByTask.get(id);
    if (!prev || attemptNumber > prev.latestAttempt) newestByTask.set(id, { ref, tip, latestAttempt: attemptNumber, attempts: Math.max(prev?.attempts ?? 0, attemptNumber) });
    else prev.attempts = Math.max(prev.attempts, attemptNumber);
  }
  const branches = {};
  for (const [id, info] of newestByTask) {
    const base = integrationSha ? gitMaybe(changeDir, ['merge-base', integrationSha, `refs/heads/${info.ref}`]) : null;
    const logRes = gitRes(['log', '--format=%H%x00%(trailers:key=Pipeline-Role,valueonly)', '--no-merges', base ? `${base}..refs/heads/${info.ref}` : `refs/heads/${info.ref}`]);
    if (logRes.err) return fail(logRes.err);
    let [workerCommits, testCommits] = [0, 0];
    for (const line of logRes.out.split('\n').filter(Boolean)) {
      const role = (line.split('\0')[1] || '').trim();
      if (role === 'ceshi') testCommits += 1;
      else if (role) workerCommits += 1;
    }
    const branch = { latestAttempt: info.latestAttempt, attempts: info.attempts, tip: info.tip, implementationCommits: workerCommits, ownCommits: workerCommits, testCommits, ref: info.ref };
    try {
      const state = readMergeState(changeDir, change, id);
      if (state?.tip === branch.tip) branch.mergeFailure = state;
    } catch (err) { return fail(`cannot read merge state: ${err.message}`); }
    branches[id] = branch;
  }

  const listed = listPaseoAgents({ label: `pipeline.change=${change}` });
  if (listed.error) return fail(listed.error);
  const all = listPaseoAgents();
  if (all.error) return fail('cannot read global Paseo agent list');

  const commonDirCache = new Map();
  const commonDir = (dir) => {
    if (typeof dir !== 'string' || !dir) return null;
    if (commonDirCache.has(dir)) return commonDirCache.get(dir);
    const expanded = expandHome(dir);
    const val = path.isAbsolute(expanded) ? commonGitDir(expanded) : null;
    commonDirCache.set(dir, val);
    return val;
  };
  const repository = commonDir(changeDir);
  if (!repository) return fail('cannot identify repository');

  const intRefs = runGit(changeDir, ['for-each-ref', '--format=%(refname:strip=3)', 'refs/heads/integration/']);
  if (intRefs.error || intRefs.status !== 0) return fail('cannot enumerate integration branches');
  const knownChanges = [...intRefs.stdout.split('\n').filter((i) => i && i !== change), ...extraChanges.filter((i) => i !== change)];

  const changesCache = new Map();
  const changesIn = (dir) => {
    if (typeof dir !== 'string') return [];
    if (changesCache.has(dir)) return changesCache.get(dir);
    const top = repoTopLevel(expandHome(dir));
    let out = [];
    if (top) {
      const rootDir = path.join(top, 'openspec', 'changes');
      try {
        const live = fs.readdirSync(rootDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'archive').map((e) => e.name);
        let archived = [];
        try { archived = fs.readdirSync(path.join(rootDir, 'archive'), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name.replace(/^\d{4}-\d{2}-\d{2}-/, '')); } catch {}
        out = [...new Set([...live, ...archived])];
      } catch {}
    }
    changesCache.set(dir, out);
    return out;
  };

  const otherChanges = new Map();
  const labelledFor = (other, id) => {
    if (!otherChanges.has(other)) {
      const found = listPaseoAgents({ label: `pipeline.change=${other}` }).agents;
      if (!Array.isArray(found) || found.some((i) => !i || typeof i.id !== 'string')) return { err: `cannot verify other change label: ${other}` };
      otherChanges.set(other, new Set(found.map((i) => i.id)));
    }
    return { hit: otherChanges.get(other).has(id) };
  };

  const labelledIds = new Set(listed.agents.map((a) => a?.id));
  const staleAgents = [];
  const foreignReason = (d) => `cwd ${d} belongs to another git repository, so it cannot belong to any change of this one`;
  const staleCwdReason = (d, s) => `cwd ${d ?? '(none)'} no longer resolves to a git repository and the agent is ${s}; it cannot belong to any change of this repository`;

  for (const agent of all.agents) {
    if (!agent || typeof agent.id !== 'string' || typeof agent.name !== 'string' || typeof agent.status !== 'string') return fail('invalid global Paseo agent identity or status');
    if ((!agent.name.startsWith('[Pipeline]') && !LEGACY_PREFIX_RE.test(agent.name)) || labelledIds.has(agent.id)) continue;
    const agentRepo = commonDir(agent.cwd);
    if (agent.status === 'closed') {
      if (agentRepo !== repository) staleAgents.push({ agent: agent.id, kind: agentRepo ? 'FOREIGN_REPO_AGENT' : 'STALE_AGENT_CWD', reason: agentRepo ? foreignReason(agent.cwd) : staleCwdReason(agent.cwd, 'closed') });
      continue;
    }
    if (agentRepo && agentRepo !== repository) {
      if (!isBusy(agent.status)) staleAgents.push({ agent: agent.id, kind: 'FOREIGN_REPO_AGENT', reason: foreignReason(agent.cwd) });
      continue;
    }
    const identity = agent.name.match(/^\[Pipeline\]\s+\S+\s+\S+\s+(\S+)$/);
    const candidates = new Set([...knownChanges, ...changesIn(agent.cwd).filter((i) => i !== change), ...(identity && identity[1] !== change ? [identity[1]] : [])]);
    let matchedOther = false;
    for (const other of candidates) {
      const r = labelledFor(other, agent.id);
      if (r.err) return fail(r.err);
      if (r.hit) { matchedOther = true; break; }
    }
    if (matchedOther) continue;
    if (!agentRepo) {
      const ins = inspectPaseoAgent(agent.id);
      if (ins && !(isBusy(agent.status) || isBusy(ins?.Status) || (ins?.PendingPermissions ?? []).length > 0)) {
        staleAgents.push({ agent: agent.id, kind: 'STALE_AGENT_CWD', reason: staleCwdReason(agent.cwd, agent.status) });
        continue;
      }
    }
    return fail(`active pipeline agent lacks a matching change label or unambiguous identity: ${agent.id} ${agent.name}. Verify its change label, then pass --other-change <id> to verify that label; otherwise inspect and resolve the agent before planning`);
  }

  const agents = [];
  for (const agent of listed.agents) {
    if (!agent || typeof agent.id !== 'string' || typeof agent.status !== 'string' || typeof agent.name !== 'string') return fail('invalid Paseo agent identity or status');
    const parts = agent.name.match(/^\[Pipeline\]\s+(\S+)\s+(\S+)(?:\s+.*)?$/);
    const match = parts && WORKER_ROLE_RE.test(parts[1]) && /^[A-Za-z][A-Za-z0-9]*-\d+(?:-a[1-9]\d*)?$/.test(parts[2]) ? parts : null;
    const nonWorker = parts && NON_WORKER_ROLE_RE.test(parts[1]) && /^(R0|FINAL|FULL|REVISE|RECON)(?:-r[1-9]\d*)?$/.test(parts[2]);
    if (agent.status === 'closed' && !match) continue;
    const agentRepo = commonDir(agent.cwd);
    if (agentRepo && agentRepo !== repository) continue;
    if (!VALID_STATUS.has(agent.status)) return fail(`unknown Paseo status for ${agent.id}: ${agent.status}`);
    if (!match) {
      if (agentRepo && nonWorker) continue;
      if (!nonWorker) return fail(`unrecognized pipeline agent title: ${agent.name}. Inspect ${agent.id}; only after confirming its role is non-worker, rename with paseo agent update ${agent.id} --name "[Pipeline] anchasi FINAL" (use its actual role and stage), or stop/close it`);
    }
    const baseAgent = match ? { id: agent.id, role: match[1], task: match[2].replace(/-a\d+$/, ''), attempt: Number(match[2].match(/-a(\d+)$/)?.[1] ?? 1) } : null;
    if (agent.status === 'closed') { agents.push({ ...baseAgent, status: 'closed' }); continue; }
    const ins = inspectPaseoAgent(agent.id);
    if (!ins || ins.Id !== agent.id || ins.Name !== agent.name || !VALID_STATUS.has(ins.Status) || !Array.isArray(ins.PendingPermissions)) return fail(`cannot inspect Paseo agent ${agent.id}`);
    if (!agentRepo && (isBusy(agent.status) || isBusy(ins.Status) || ins.PendingPermissions.length)) return fail(`cannot identify repository for active Paseo agent ${agent.id}`);
    if (nonWorker && !match) continue;
    agents.push({ ...baseAgent, status: isBusy(agent.status) || isBusy(ins.Status) ? 'running' : ins.Status, updatedAt: ins.UpdatedAt ?? null, pendingPermissions: ins.PendingPermissions.length > 0 });
  }

  const result = frontier(tasks, { done, branches, agents }, { workerCap, idleMinutes, allowAttemptOver: flags['allow-attempt-over'] ?? [] });
  result.attention.push(...doneUnverified);
  result.staleAgents = staleAgents;
  result.attention.sort((a, b) => `${a.task}${a.kind}`.localeCompare(`${b.task}${b.kind}`));

  const frozen = integrationSha !== null;
  const byTask = new Map(tasks.map((t) => [t.id, t]));
  for (const item of result.dispatch) {
    if (item.action === 'merge') continue;
    const branch = branches[item.task]?.ref ?? `task/${change}/${item.task}`;
    const attempt = branch.slice(`task/${change}/`.length);
    const role = item.action.endsWith('dispatch-tester') ? 'ceshi' : recommendedWorkerRole(byTask.get(item.task));
    const full = `[Pipeline] ${role} ${attempt} ${change}`;
    Object.assign(item, { branch, base: `integration/${change}`, ...(role === 'ceshi' ? { role: 'ceshi', brief: 'templates/tester.md' } : {}), title: full.length <= 60 ? full : `[Pipeline] ${role} ${attempt}`, labels: { 'pipeline.change': change } });
  }
  const report = { change, integrationHead: integrationSha, tasksSource, frozen, ...result };
  if (!quiet) {
    emitOut(!!flags.json, report, () => {
      console.log(`[next-actions] ${change}${report.integrationHead ? ` @ ${report.integrationHead.slice(0, 7)}` : ''} (tasks: ${tasksSource})`);
      if (!frozen) console.log('PLANNING PREVIEW: no integration branch yet, so the contract is not frozen; DISPATCH lines are not execution authorization until freeze-check passes and CP-1 is recorded');
      console.log(`capacity: workers ${report.capacity.workers.used}/${report.capacity.workers.cap}`);
      for (const a of agents.filter((i) => isBusy(i.status)).sort((a, b) => a.id.localeCompare(b.id))) console.log(`RUNNING ${a.task}: ${a.role} ${a.id} (${a.status})`);
      for (const i of report.dispatch) {
        console.log(`DISPATCH ${i.task}: ${i.action} — ${i.reason}`);
        if (i.branch) console.log(`  branch ${i.branch} (from ${i.base}); title "${i.title}" (role ${i.role || 'gongbu|gaogong|jiangzuo'}); labels pipeline.change=${change}${i.brief ? `; brief ${i.brief}` : ''}`);
      }
      const pathsTo = (id, trail = []) => (trail.includes(id) ? [] : (report.waiting.find((e) => e.task === id)?.on.flatMap((d) => pathsTo(d, [...trail, id])) ?? [[...trail, id]]));
      for (const item of report.waiting) {
        const summaries = [...new Set(item.on.flatMap((d) => pathsTo(d)).map((p) => [...p].reverse().concat(item.task).join(' → ')))];
        console.log(`WAIT ${item.task}: on ${item.on.join(', ')}${summaries.length ? ` (dependency chain: ${summaries.join('; ')})` : ''}`);
      }
      for (const i of report.mergeWaiting) console.log(`MERGE-WAIT ${i.task}: on ${i.on.join(', ')}`);
      for (const i of report.scopeWaiting) console.log(`SCOPE-WAIT ${i.task}: waiting for ${i.on.join(', ')}`);
      for (const i of report.blocked) console.log(`BLOCKED ${i.task}: ${i.kind} — ${i.reason}`);
      for (const i of report.attention) console.log(`ATTENTION ${i.task || '?'} ${i.agent}: ${i.kind} — ${i.reason}`);
      for (const i of report.staleAgents) console.log(`DIAGNOSTIC ${i.agent}: ${i.kind} — ${i.reason}`);
      if (!report.dispatch.length && !report.attention.length) console.log('nothing to dispatch');
    });
  }
  return { status: 0, data: report };
}

if (isMain(import.meta.url)) process.exit(runNextActions().status);
