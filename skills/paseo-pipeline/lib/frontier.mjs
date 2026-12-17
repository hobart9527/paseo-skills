// Pure frontier computation: graph + observed state -> deterministic next actions.
import { dispatchDeps, mergeDeps, readyIds, pathWithin, LIVE_MODEL } from './schedule.mjs';
import { normalizeScope } from './tasks.mjs';
import { IMPLEMENTER_ROLES, WRITER_ROLES } from './roles.mjs';

const WORKER_ROLES = new Set(IMPLEMENTER_ROLES);
const active = (agent) => agent.status === 'running' || agent.status === 'initializing' || agent.pendingPermissions;
export const DEFAULTS = { workerCap: 8, idleMinutes: 15, maxAttempts: 3 };
export const attemptsOf = (taskId, branches = {}) => branches[taskId]?.attempts ?? 0;

function scopesOverlap(left, right) {
  return left.scope.some((scope) => right.scope.some((other) => {
    const [a, b] = [normalizeScope(scope), normalizeScope(other)];
    return Boolean(a && b) && pathWithin(a, b);
  }));
}

function ancestorSet(byId) {
  const cache = new Map();
  const of = (id, trail = new Set()) => {
    if (cache.has(id)) return cache.get(id);
    const out = new Set();
    if (!trail.has(id)) {
      trail.add(id);
      for (const dep of byId.get(id)?.depends ?? []) { out.add(dep); for (const item of of(dep, trail)) out.add(item); }
    }
    cache.set(id, out);
    return out;
  };
  return of;
}

export function frontier(tasks, state = {}, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const done = new Set(state.done || []);
  const allAgents = (state.agents || []).filter(Boolean);
  const agents = allAgents.filter((a) => a.status !== 'closed');
  const branches = state.branches || {};
  const now = state.now ? new Date(state.now).getTime() : Date.now();
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const ancestors = ancestorSet(byId);
  const open = tasks.filter((t) => !done.has(t.id));

  const runningWorkers = agents.filter((a) => WRITER_ROLES.has(a.role) && active(a));
  const heldBy = new Map();
  const capacity = { workers: { used: new Set(runningWorkers.map((a) => a.task).filter(Boolean)).size, cap: opts.workerCap } };

  const attention = [];
  for (const agent of agents) {
    const task = agent.task;
    if (task && !byId.has(task)) { attention.push({ task, agent: agent.id, kind: 'STALE_LABEL', reason: `${task} is not in tasks.md` }); continue; }
    if (task && done.has(task) && active(agent)) { attention.push({ task, agent: agent.id, kind: 'DONE_AGENT_RUNNING', reason: `${task} is Done but ${agent.role || 'an agent'} still runs` }); continue; }
    if (agent.pendingPermissions) { attention.push({ task, agent: agent.id, kind: 'PENDING_PERMISSION', reason: 'agent is blocked on a permission prompt' }); continue; }
    if (agent.status === 'idle' && agent.updatedAt) {
      const idleMin = (now - new Date(agent.updatedAt).getTime()) / 60000;
      if (Number.isFinite(idleMin) && idleMin >= opts.idleMinutes) attention.push({ task, agent: agent.id, kind: 'IDLE_NO_RESULT', reason: `idle ${Math.floor(idleMin)} min with no finish result` });
    }
  }

  const [waiting, scopeWaiting, blocked, ready] = [[], [], [], []];
  for (const task of open) {
    const unmet = dispatchDeps(task, tasks).filter((id) => !done.has(id));
    if (unmet.length) { waiting.push({ task: task.id, on: unmet.sort() }); continue; }
    const attempts = attemptsOf(task.id, branches);
    if (attempts > opts.maxAttempts && !(opts.allowAttemptOver || []).includes(task.id)) {
      blocked.push({ task: task.id, kind: 'BLOCKED_ATTEMPTS', reason: `${attempts} branches; cap is ${opts.maxAttempts}; human approval required: record in run-log.md using templates/approvals.md, then plan --allow-attempt-over ${task.id}` });
      continue;
    }
    const branch = branches[task.id] || {};
    const ownCommits = branch.ownCommits ?? (branch.attempts ? 1 : 0);
    const conflicting = open.filter((other) => other.id !== task.id
      && !ancestors(task.id).has(other.id) && !ancestors(other.id).has(task.id) && scopesOverlap(task, other)
      && (runningWorkers.some((a) => a.task === other.id) || (!ownCommits && branches[other.id])));
    if (conflicting.length) {
      const waitingFor = conflicting.map((o) => o.id).sort();
      heldBy.set(task.id, waitingFor);
      scopeWaiting.push({ task: task.id, on: waitingFor });
      continue;
    }
    ready.push(task);
  }

  const eligible = new Set(ready.map((t) => t.id));
  const ordered = readyIds(tasks, [...done], LIVE_MODEL).filter((id) => eligible.has(id)).map((id) => byId.get(id));
  const workerSlots = Math.max(0, capacity.workers.cap - capacity.workers.used);
  const [workerItems, mergeItems, mergeWaiting, dispatchedWorkerScopes] = [[], [], [], []];
  for (const task of ordered) {
    if (runningWorkers.some((a) => a.task === task.id) || agents.some((a) => WRITER_ROLES.has(a.role) && a.task === task.id && a.pendingPermissions)) continue;
    const branch = branches[task.id] || {};
    const ownCommits = branch.ownCommits ?? (branch.attempts ? 1 : 0);
    if (branch.mergeFailure && (ownCommits || branch.mergeFailure.status === 'pending')) {
      blocked.push({ task: task.id, kind: 'BLOCKED_MERGE', reason: `merge ${branch.mergeFailure.status} for ${branch.tip}; inspect failure, fix it, then explicitly retry merge` });
      continue;
    }
    const attempt = branch.latestAttempt || 1;
    if (!ownCommits && allAgents.some((a) => WORKER_ROLES.has(a.role) && a.task === task.id && (a.attempt || 1) === attempt)) {
      blocked.push({ task: task.id, kind: 'BLOCKED_WORKER_RESULT', reason: 'inspect existing worker result; resume it or explicitly merge after completion' });
      continue;
    }
    const needsTester = task.review === 'strict' && !ownCommits && !(branch.testCommits > 0);
    if (needsTester && allAgents.some((a) => a.role === 'ceshi' && a.task === task.id && (a.attempt || 1) === attempt)) {
      blocked.push({ task: task.id, kind: 'BLOCKED_TESTER_RESULT', reason: 'inspect existing tester result and Red evidence; resume it, do not duplicate dispatch' });
      continue;
    }
    if (!ownCommits) {
      const holder = dispatchedWorkerScopes.find((o) => scopesOverlap(task, o));
      if (holder) { scopeWaiting.push({ task: task.id, on: [holder.id] }); continue; }
      workerItems.push({
        task: task.id,
        action: `${branch.attempts ? '' : 'create-branch+'}${needsTester ? 'dispatch-tester' : 'dispatch-worker'}`,
        reason: needsTester ? 'strict task; Red tests before implementation' : (branch.attempts ? 'branch present; no commit yet' : 'deps Done; scope disjoint'),
      });
      dispatchedWorkerScopes.push(task);
    } else {
      const unmetMerge = mergeDeps(task).filter((id) => !done.has(id) && byId.has(id));
      if (unmetMerge.length) { mergeWaiting.push({ task: task.id, on: unmetMerge.sort() }); continue; }
      mergeItems.push({ task: task.id, action: 'merge', reason: 'worker commit present; gate runs Verify and scope' });
    }
  }
  const dispatch = [...workerItems.slice(0, workerSlots), ...mergeItems];

  if (!dispatch.length && !runningWorkers.length && !workerItems.length) {
    for (const task of open.filter((t) => !waiting.some((w) => w.task === t.id) && !mergeWaiting.some((m) => m.task === t.id) && !blocked.some((b) => b.task === t.id))) {
      const conflicting = open.filter((o) => o.id !== task.id && !ancestors(task.id).has(o.id) && !ancestors(o.id).has(task.id) && scopesOverlap(task, o));
      if (conflicting.length) {
        blocked.push({
          task: task.id, kind: 'BLOCKED_SCOPE_COLLISION',
          reason: `scope overlaps with ${conflicting.map((c) => c.id).sort().join(', ')}; waits for ${heldBy.get(task.id)?.join(', ') || conflicting.map((c) => c.id).sort().join(', ')}; serialize with Depends on or resolve branch collision`,
        });
      }
    }
  }

  const byTask = (a, b) => (a.task < b.task ? -1 : 1);
  return {
    done: [...done].sort(), dispatch, waiting: waiting.sort(byTask), mergeWaiting: mergeWaiting.sort(byTask),
    scopeWaiting: scopeWaiting.sort(byTask),
    attention: attention.sort((a, b) => `${a.task}${a.kind}`.localeCompare(`${b.task}${b.kind}`)),
    blocked: blocked.sort(byTask), capacity,
  };
}
