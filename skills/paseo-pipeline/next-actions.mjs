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
import { parseOptions, planOptions } from './lib/cli.mjs';
import { ROLE_NAMES, RECOGNIZED_NON_WORKER_STAGE_ROLES, WRITER_ROLES, recommendedWorkerRole } from './lib/roles.mjs';
import { listPaseoAgents, inspectPaseoAgent } from './lib/paseo.mjs';

function fail(msg, code = 3) {
  console.error(`[next-actions] ${msg}`);
  process.exit(code);
}
const failState = (msg) => fail(msg, 3);
let parsedArgs;
try { parsedArgs = parseOptions(process.argv.slice(2), planOptions); }
catch (err) { fail(err.message, 2); }
const { positional, options: flags } = parsedArgs;
if (positional.length !== 1) fail('needs <change-dir>', 2);

const json = !!flags.json;
const numOpt = (name, fallback) => {
  if (flags[name] === undefined) return fallback;
  const v = Number(flags[name]);
  if (!Number.isFinite(v) || v <= 0) fail(`--${name} needs a positive number`, 2);
  return v;
};
const extraChanges = flags['other-change'] ?? [];
const allowAttemptOver = flags['allow-attempt-over'] ?? [];
if (extraChanges.some((v) => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v))) fail('--other-change needs a change ID', 2);
const changeDir = path.resolve(positional[0] || '.');
const change = path.basename(changeDir);
const options = { workerCap: numOpt('worker-cap', 8), idleMinutes: numOpt('idle-minutes', 15) };

let markdown;
let tasksSource;
try { ({ markdown, source: tasksSource } = readTasksMarkdown(changeDir, change)); }
catch (err) { failState(`cannot read tasks.md: ${err.message}`); }
const { tasks, errors } = parseTasks(markdown);
if (!tasks.length) errors.push({ code: 'EMPTY_TASKS', message: 'tasks.md parsed to zero tasks' });
if (errors.length) failState(`invalid tasks.md (${tasksSource}):\n${errors.map((e) => `${e.code}${e.task ? ` ${e.task}` : ''}: ${e.message}`).join('\n')}`);
const done = tasks.filter((t) => t.done).map((t) => t.id);

const git = (gitArgs, cwd = changeDir) => {
  const res = runGit(cwd, gitArgs);
  if (res.error || res.status !== 0) failState(`git ${gitArgs.join(' ')} failed: ${res.stderr || res.error?.message || ''}`);
  return res.stdout;
};
git(['rev-parse', '--is-inside-work-tree']);

const integrationSha = resolveCommit(changeDir, `refs/heads/integration/${change}`);
const doneUnverified = doneVerification(change, tasks, changeDir, integrationSha);

const branches = {};
const refs = git(['for-each-ref', '--format=%(refname:short)', `refs/heads/task/${change}/`]).split('\n').map((l) => l.trim()).filter(Boolean);
for (const ref of refs) {
  const id = ref.slice(`task/${change}/`.length).replace(/-a\d+$/, '');
  if (!tasks.some((t) => t.id === id)) continue;
  const entry = branches[id] ?? { attempts: 0, implementationCommits: 0, ownCommits: 0, latestAttempt: 0 };
  const attemptNumber = Number(ref.match(/-a(\d+)$/)?.[1] ?? 1);
  const base = integrationSha ? gitMaybe(changeDir, ['merge-base', integrationSha, `refs/heads/${ref}`]) : null;
  let workerCommits = 0;
  let testCommits = 0;
  for (const line of git(['log', '--format=%H%x00%(trailers:key=Pipeline-Role,valueonly)', '--no-merges', base ? `${base}..refs/heads/${ref}` : `refs/heads/${ref}`]).split('\n').filter(Boolean)) {
    const role = (line.split('\0')[1] || '').trim();
    if (role === 'ceshi') testCommits += 1;
    else if (role) workerCommits += 1;
  }
  const newer = attemptNumber > entry.latestAttempt;
  branches[id] = {
    latestAttempt: Math.max(entry.latestAttempt, attemptNumber),
    attempts: Math.max(entry.attempts, attemptNumber),
    tip: newer ? git(['rev-parse', '--verify', `refs/heads/${ref}^{commit}`]).trim() : entry.tip,
    implementationCommits: newer ? workerCommits : entry.implementationCommits,
    ownCommits: newer ? workerCommits : entry.ownCommits,
    testCommits: newer ? testCommits : entry.testCommits,
    ref: newer ? ref : entry.ref,
  };
}

for (const [id, branch] of Object.entries(branches)) {
  try {
    const state = readMergeState(changeDir, change, id);
    if (state?.tip === branch.tip) branch.mergeFailure = state;
  } catch (err) { failState(`cannot read merge state: ${err.message}`); }
}

const listed = listPaseoAgents({ label: `pipeline.change=${change}` });
if (listed.error) failState(listed.error);
const all = listPaseoAgents();
if (all.error) failState('cannot read global Paseo agent list');

const expandHome = (p) => (p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);
const commonDir = (cwd) => {
  if (typeof cwd !== 'string' || !cwd) return null;
  const expanded = expandHome(cwd);
  return path.isAbsolute(expanded) ? commonGitDir(expanded) : null;
};
const repository = commonDir(changeDir);
if (!repository) failState('cannot identify repository');

const intRefs = runGit(changeDir, ['for-each-ref', '--format=%(refname:strip=3)', 'refs/heads/integration/']);
if (intRefs.error || intRefs.status !== 0) failState('cannot enumerate integration branches');
const knownChanges = [...intRefs.stdout.split('\n').filter((i) => i && i !== change), ...extraChanges.filter((i) => i !== change)];

function changesIn(cwd) {
  if (typeof cwd !== 'string') return [];
  const top = repoTopLevel(expandHome(cwd));
  if (!top) return [];
  const rootDir = path.join(top, 'openspec', 'changes');
  try {
    const live = fs.readdirSync(rootDir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'archive').map((e) => e.name);
    let archived = [];
    try {
      archived = fs.readdirSync(path.join(rootDir, 'archive'), { withFileTypes: true })
        .filter((e) => e.isDirectory()).map((e) => e.name.replace(/^\d{4}-\d{2}-\d{2}-/, ''));
    } catch {}
    return [...new Set([...live, ...archived])];
  } catch { return []; }
}

const otherChanges = new Map();
function labelledFor(other, id) {
  if (!otherChanges.has(other)) {
    const found = listPaseoAgents({ label: `pipeline.change=${other}` }).agents;
    if (!Array.isArray(found) || found.some((i) => !i || typeof i.id !== 'string')) failState(`cannot verify other change label: ${other}`);
    otherChanges.set(other, new Set(found.map((i) => i.id)));
  }
  return otherChanges.get(other).has(id);
}

const LEGACY_PREFIX_RE = new RegExp(`^(${ROLE_NAMES.join('|')})-`);
const WORKER_ROLE_RE = new RegExp(`^(${[...WRITER_ROLES].join('|')})$`);
const NON_WORKER_ROLE_RE = new RegExp(`^(${RECOGNIZED_NON_WORKER_STAGE_ROLES.join('|')})$`);
const VALID_STATUS = new Set(['running', 'initializing', 'idle', 'closed', 'error']);
const isBusy = (s) => s === 'running' || s === 'initializing';
const foreignReason = (cwd) => `cwd ${cwd} belongs to another git repository, so it cannot belong to any change of this one`;
const staleCwdReason = (cwd, status) => `cwd ${cwd ?? '(none)'} no longer resolves to a git repository and the agent is ${status}; it cannot belong to any change of this repository`;
const pushStale = (agent, kind, reason) => staleAgents.push({ agent, kind, reason });
const labelledIds = new Set(listed.agents.map((a) => a?.id));
const staleAgents = [];

for (const agent of all.agents) {
  if (!agent || typeof agent.id !== 'string' || typeof agent.name !== 'string' || typeof agent.status !== 'string') failState('invalid global Paseo agent identity or status');
  if ((!agent.name.startsWith('[Pipeline]') && !LEGACY_PREFIX_RE.test(agent.name)) || labelledIds.has(agent.id)) continue;
  const agentRepo = commonDir(agent.cwd);
  if (agent.status === 'closed') {
    if (agentRepo !== repository) pushStale(agent.id, agentRepo ? 'FOREIGN_REPO_AGENT' : 'STALE_AGENT_CWD', agentRepo ? foreignReason(agent.cwd) : staleCwdReason(agent.cwd, 'closed'));
    continue;
  }
  if (agentRepo && agentRepo !== repository) {
    if (!isBusy(agent.status)) pushStale(agent.id, 'FOREIGN_REPO_AGENT', foreignReason(agent.cwd));
    continue;
  }
  const identity = agent.name.match(/^\[Pipeline\]\s+\S+\s+\S+\s+(\S+)$/);
  const candidates = new Set([...knownChanges, ...changesIn(agent.cwd).filter((i) => i !== change), ...(identity && identity[1] !== change ? [identity[1]] : [])]);
  if ([...candidates].some((other) => labelledFor(other, agent.id))) continue;
  if (!agentRepo) {
    const ins = inspectPaseoAgent(agent.id);
    if (ins && !(isBusy(agent.status) || isBusy(ins?.Status) || (ins?.PendingPermissions ?? []).length > 0)) {
      pushStale(agent.id, 'STALE_AGENT_CWD', staleCwdReason(agent.cwd, agent.status));
      continue;
    }
  }
  failState(`active pipeline agent lacks a matching change label or unambiguous identity: ${agent.id} ${agent.name}. Verify its change label, then pass --other-change <id> to verify that label; otherwise inspect and resolve the agent before planning`);
}

const agents = [];
for (const agent of listed.agents) {
  if (!agent || typeof agent.id !== 'string' || typeof agent.status !== 'string' || typeof agent.name !== 'string') failState('invalid Paseo agent identity or status');
  const parts = agent.name.match(/^\[Pipeline\]\s+(\S+)\s+(\S+)(?:\s+.*)?$/);
  const match = parts && WORKER_ROLE_RE.test(parts[1]) && /^[A-Za-z][A-Za-z0-9]*-\d+(?:-a[1-9]\d*)?$/.test(parts[2]) ? parts : null;
  const nonWorker = parts && NON_WORKER_ROLE_RE.test(parts[1]) && /^(R0|FINAL|FULL|REVISE|RECON)(?:-r[1-9]\d*)?$/.test(parts[2]);
  if (agent.status === 'closed' && !match) continue;
  const agentRepo = commonDir(agent.cwd);
  if (agentRepo && agentRepo !== repository) continue;
  if (!VALID_STATUS.has(agent.status)) failState(`unknown Paseo status for ${agent.id}: ${agent.status}`);
  if (!match) {
    if (agentRepo && nonWorker) continue;
    if (!nonWorker) failState(`unrecognized pipeline agent title: ${agent.name}. Inspect ${agent.id}; only after confirming its role is non-worker, rename with paseo agent update ${agent.id} --name "[Pipeline] anchasi FINAL" (use its actual role and stage), or stop/close it`);
  }
  const baseAgent = match ? { id: agent.id, role: match[1], task: match[2].replace(/-a\d+$/, ''), attempt: Number(match[2].match(/-a(\d+)$/)?.[1] ?? 1) } : null;
  if (agent.status === 'closed') {
    agents.push({ ...baseAgent, status: 'closed' });
    continue;
  }
  const ins = inspectPaseoAgent(agent.id);
  if (!ins || ins.Id !== agent.id || ins.Name !== agent.name || !VALID_STATUS.has(ins.Status) || !Array.isArray(ins.PendingPermissions)) failState(`cannot inspect Paseo agent ${agent.id}`);
  if (!agentRepo && (isBusy(agent.status) || isBusy(ins.Status) || ins.PendingPermissions.length)) failState(`cannot identify repository for active Paseo agent ${agent.id}`);
  if (nonWorker && !match) continue;
  agents.push({ ...baseAgent, status: isBusy(agent.status) || isBusy(ins.Status) ? 'running' : ins.Status, updatedAt: ins.UpdatedAt ?? null, pendingPermissions: ins.PendingPermissions.length > 0 });
}

const result = frontier(tasks, { done, branches, agents }, { ...options, allowAttemptOver });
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
  Object.assign(item, {
    branch, base: `integration/${change}`,
    ...(role === 'ceshi' ? { role: 'ceshi', brief: 'templates/tester.md' } : {}),
    title: full.length <= 60 ? full : `[Pipeline] ${role} ${attempt}`,
    labels: { 'pipeline.change': change },
  });
}
const report = { change, integrationHead: integrationSha, tasksSource, frozen, ...result };

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`[next-actions] ${change}${report.integrationHead ? ` @ ${report.integrationHead.slice(0, 7)}` : ''} (tasks: ${tasksSource})`);
  if (!frozen) console.log('PLANNING PREVIEW: no integration branch yet, so the contract is not frozen; DISPATCH lines are not execution authorization until freeze-check passes and CP-1 is recorded');
  console.log(`capacity: workers ${report.capacity.workers.used}/${report.capacity.workers.cap}`);
  for (const a of agents.filter((i) => isBusy(i.status)).sort((a, b) => a.id.localeCompare(b.id))) console.log(`RUNNING ${a.task}: ${a.role} ${a.id} (${a.status})`);
  for (const i of report.dispatch) {
    console.log(`DISPATCH ${i.task}: ${i.action} — ${i.reason}`);
    if (i.branch) {
      const briefSuffix = i.brief ? '; brief ' + i.brief : '';
      console.log(`  branch ${i.branch} (from ${i.base}); title "${i.title}" (role ${i.role || 'gongbu|gaogong|jiangzuo'}); labels pipeline.change=${change}${briefSuffix}`);
    }
  }
  const pathsTo = (id, trail = []) => {
    if (trail.includes(id)) return [];
    const blocked = report.waiting.find((e) => e.task === id);
    return blocked ? blocked.on.flatMap((dep) => pathsTo(dep, [...trail, id])) : [[...trail, id]];
  };
  for (const item of report.waiting) {
    const summaries = [...new Set(item.on.flatMap((dep) => pathsTo(dep)).map((p) => [...p].reverse().concat(item.task).join(' → ')))];
    console.log(`WAIT ${item.task}: on ${item.on.join(', ')}${summaries.length ? ` (dependency chain: ${summaries.join('; ')})` : ''}`);
  }
  for (const i of report.mergeWaiting) console.log(`MERGE-WAIT ${i.task}: on ${i.on.join(', ')}`);
  for (const i of report.scopeWaiting) console.log(`SCOPE-WAIT ${i.task}: waiting for ${i.on.join(', ')}`);
  for (const i of report.blocked) console.log(`BLOCKED ${i.task}: ${i.kind} — ${i.reason}`);
  for (const i of report.attention) console.log(`ATTENTION ${i.task || '?'} ${i.agent}: ${i.kind} — ${i.reason}`);
  for (const i of report.staleAgents) console.log(`DIAGNOSTIC ${i.agent}: ${i.kind} — ${i.reason}`);
  if (!report.dispatch.length && !report.attention.length) console.log('nothing to dispatch');
}
