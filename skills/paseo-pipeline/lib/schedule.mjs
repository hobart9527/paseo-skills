// Pure scheduling model for the frozen DAG. No fs, no process, no clock, no randomness:
// every number here is an expectation, so two runs on the same contract are identical.

export const DEFAULT_MODEL = {
  redMin: 20, implMin: { S: 15, M: 25, L: 45 },
  reviewMin: { strict: 30, standard: 25, deferred: 0, mechanical: 0 },
  reworkMin: 20, mergeMin: 5, regressionMinPerTask: 2, reviewerCap: 4, writerCap: 6,
  reworkRate: { strict: 0.35, standard: 0.2, deferred: 0.2, mechanical: 0 },
  minSpeedup: 1.8,
};

export const MIN_WIDE_SPEEDUP = 1.6;
export const CONCURRENCY_POLICY = {
  light: { minTasks: 2, minWidth: 2, minSerialMin: 30, minNetSpeedup: 1.35, overheadBaseMin: 5, perTaskOverheadMin: 1.5 },
  full: { minTasks: 4, minWidth: 2, minSerialMin: 60, minNetSpeedup: 1.25, overheadBaseMin: 25, perTaskOverheadMin: 2 },
  contextHygiene: { minNetSpeedup: 1.2, minDiffLines: 400, minTotalWeight: 7.5 },
};
export const LIVE_MODEL = {
  redMin: 0,
  reviewMin: { strict: 0, standard: 0, deferred: 0, mechanical: 0 },
  reworkRate: { strict: 0, standard: 0, deferred: 0, mechanical: 0 },
};

export function resolveModel(model = {}) {
  return {
    ...DEFAULT_MODEL, ...model,
    implMin: { ...DEFAULT_MODEL.implMin, ...(model.implMin || {}) },
    reviewMin: { ...DEFAULT_MODEL.reviewMin, ...(model.reviewMin || {}) },
    reworkRate: { ...DEFAULT_MODEL.reworkRate, ...(model.reworkRate || {}) },
  };
}

const byId = (tasks) => new Map(tasks.map((task) => [task.id, task]));
const estOf = (task) => (['S', 'M', 'L'].includes(task.est) ? task.est : 'M');
const reviewOf = (task) => (task.kind === 'skeleton' ? 'mechanical' : task.review || 'standard');

export function taskWeight(task) {
  return { S: 1, M: 2.5, L: 5 }[estOf(task)];
}

/** Dispatch readiness edges: explicit Depends on plus the skeleton ancestors of every Uses target. */
export function dispatchDeps(task, tasks) {
  const known = byId(tasks);
  const out = new Set(task.depends || []);
  for (const target of task.uses || []) {
    const stack = [target];
    const seen = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      const node = known.get(id);
      if (!node) continue;
      if (node.kind === 'skeleton') out.add(id);
      for (const next of [...(node.depends || []), ...(node.uses || [])]) stack.push(next);
    }
  }
  out.delete(task.id);
  return [...out];
}

/** Merge gate edges: a Uses target's implementation must be merged before the consumer. */
export function mergeDeps(task) {
  return [...new Set([...(task.depends || []), ...(task.uses || [])])];
}

/** Paths a Verify leg may name: Write scope plus read-only anchors. Reads never authorise edits. */
export function verifyScope(task) {
  return [...new Set([...(task.scope || []), ...(task.reads || [])])];
}

export function nodeCost(task, model) {
  const resolved = resolveModel(model);
  const review = reviewOf(task);
  const impl = resolved.implMin[estOf(task)] ?? resolved.implMin.M;
  // `Review: mechanical` has no Red commit, in either policy (see simulate's activate()).
  // Charging redMin here made the critical path disagree with the simulated makespan for
  // the same DAG and overstated a skeleton's cost by redMin.
  const red = review === 'mechanical' ? 0 : resolved.redMin;
  const inlineReview = resolved.reviewMin[review] ?? 0;
  const rework = (resolved.reworkRate[review] ?? 0) * resolved.reworkMin;
  return red + impl + inlineReview + rework;
}

function criticalPath(tasks, depFn, model) {
  const resolved = resolveModel(model);
  const known = byId(tasks);
  const [memo, visiting] = [new Map(), new Set()];
  const solve = (task) => {
    if (memo.has(task.id)) return memo.get(task.id);
    if (visiting.has(task.id)) return { minutes: nodeCost(task, resolved), chain: [task.id] };
    visiting.add(task.id);
    let best = { minutes: 0, chain: [] };
    for (const dep of depFn(task, tasks)) {
      const node = known.get(dep);
      if (node && node.id !== task.id) {
        const sub = solve(node);
        if (sub.minutes > best.minutes) best = sub;
      }
    }
    visiting.delete(task.id);
    const result = { minutes: best.minutes + nodeCost(task, resolved), chain: [...best.chain, task.id] };
    memo.set(task.id, result);
    return result;
  };
  let best = { minutes: 0, chain: [] };
  for (const task of tasks) {
    const r = solve(task);
    if (r.minutes > best.minutes) best = r;
  }
  return best;
}

export const weightedCriticalPath = (tasks, model) => criticalPath(tasks, dispatchDeps, model);

export function weightedSpeedup(tasks, model) {
  const resolved = resolveModel(model);
  const serial = tasks.reduce((sum, task) => sum + nodeCost(task, resolved), 0);
  const path = weightedCriticalPath(tasks, resolved).minutes;
  return path > 0 ? Number((serial / path).toFixed(2)) : 0;
}

function dispatchWaveMaxWidth(tasks) {
  const known = byId(tasks);
  const memo = new Map();
  const visiting = new Set();
  const depthOf = (task) => {
    if (memo.has(task.id)) return memo.get(task.id);
    if (visiting.has(task.id)) return 1;
    visiting.add(task.id);
    let maxParent = 0;
    for (const depId of dispatchDeps(task, tasks)) {
      const parent = known.get(depId);
      if (parent && parent.id !== task.id) maxParent = Math.max(maxParent, depthOf(parent));
    }
    visiting.delete(task.id);
    const d = maxParent + 1;
    memo.set(task.id, d);
    return d;
  };
  const counts = new Map();
  for (const task of tasks) {
    const w = depthOf(task);
    counts.set(w, (counts.get(w) || 0) + 1);
  }
  return counts.size ? Math.max(...counts.values()) : 0;
}

/**
 * Orthogonal concurrency ROI evaluator (ADR-0012):
 * Accounts for fixed + per-task orchestration overhead (`netSpeedup`) and context-hygiene splitting
 * (preventing single-session compaction on heavy multi-slice changes), independent of OpenSpec ceremony.
 */
export function assessConcurrency(tasks, { mode = 'light', model = LIVE_MODEL, estimatedDiffLines = null } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const pol = CONCURRENCY_POLICY[mode === 'full' ? 'full' : 'light'];
  const ch = CONCURRENCY_POLICY.contextHygiene;
  const resolved = resolveModel(model);
  const serialMin = Number(list.reduce((sum, task) => sum + nodeCost(task, resolved), 0).toFixed(2));
  const criticalMin = Number(weightedCriticalPath(list, resolved).minutes.toFixed(2));
  const rawSpeedup = criticalMin > 0 ? Number((serialMin / criticalMin).toFixed(2)) : 0;
  const maxWidth = dispatchWaveMaxWidth(list);
  const overheadMin = list.length ? Number((pol.overheadBaseMin + list.length * pol.perTaskOverheadMin).toFixed(2)) : 0;
  const netSpeedup = (criticalMin + overheadMin) > 0 ? Number((serialMin / (criticalMin + overheadMin)).toFixed(2)) : 0;
  const totalWeight = Number(list.reduce((sum, task) => sum + taskWeight(task), 0).toFixed(2));

  // Detect unordered scope overlaps that would serialize parallel workers.
  // Match `dispatchDeps` semantics: `Uses` waits only on skeleton ancestors, NOT non-skeleton producers,
  // so two non-skeleton tasks sharing a write scope connected only by `Uses` will clash at dispatch.
  const known = byId(list);
  const dispatchReaches = (fromId, targetId) => {
    const start = known.get(fromId);
    const stack = start ? [...dispatchDeps(start, list)] : [];
    const seen = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (id === targetId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const node = known.get(id);
      if (node) stack.push(...dispatchDeps(node, list));
    }
    return false;
  };
  const scopeConflicts = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const [a, b] = [list[i], list[j]];
      if (dispatchReaches(a.id, b.id) || dispatchReaches(b.id, a.id)) continue;
      const overlap = (a.scope || []).some((sa) => (b.scope || []).some((sb) => pathWithin(sa, sb)));
      if (overlap) scopeConflicts.push(`${a.id} <-> ${b.id}`);
    }
  }

  const contextHygiene = list.length >= pol.minTasks
    && maxWidth >= pol.minWidth
    && scopeConflicts.length === 0
    && netSpeedup >= ch.minNetSpeedup
    && ((typeof estimatedDiffLines === 'number' && Number.isFinite(estimatedDiffLines) && estimatedDiffLines >= ch.minDiffLines)
      || totalWeight >= ch.minTotalWeight);

  let recommend = 'serial';
  let reason = 'below_net_speedup';
  if (list.length < pol.minTasks) reason = 'insufficient_tasks';
  else if (maxWidth < pol.minWidth) reason = 'insufficient_width';
  else if (scopeConflicts.length > 0) reason = 'scope_conflict';
  else if (serialMin < pol.minSerialMin) reason = 'below_min_serial';
  else if (netSpeedup >= pol.minNetSpeedup) {
    recommend = 'parallel';
    reason = 'net_speedup_met';
  } else if (contextHygiene) {
    recommend = 'parallel';
    reason = 'context_hygiene_override';
  }

  return {
    mode: mode === 'full' ? 'full' : 'light',
    recommend,
    reason,
    tasks: list.length,
    maxWidth,
    serialMin,
    criticalMin,
    overheadMin,
    rawSpeedup,
    netSpeedup,
    totalWeight,
    contextHygiene,
    scopeConflicts,
    thresholds: { ...pol },
  };
}

// Longest path starting at each task over a dependency function, used to order the ready frontier
// (longest downstream first) without re-walking the graph per comparison.
function remainingWeights(tasks, depFn, model, done = new Set()) {
  const resolved = resolveModel(model);
  const known = byId(tasks);
  const dependents = new Map(tasks.map((task) => [task.id, []]));
  for (const task of tasks) {
    if (!done.has(task.id)) for (const dep of depFn(task, tasks)) if (!done.has(dep) && dependents.has(dep)) dependents.get(dep).push(task.id);
  }
  const [memo, visiting] = [new Map(), new Set()];
  const remaining = (id) => {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let downstream = 0;
    for (const next of dependents.get(id) || []) downstream = Math.max(downstream, remaining(next));
    visiting.delete(id);
    const value = nodeCost(known.get(id), resolved) + downstream;
    memo.set(id, value);
    return value;
  };
  return new Map(tasks.map((task) => [task.id, remaining(task.id)]));
}

export function readyIds(tasks, doneIds, model) {
  const done = new Set(doneIds);
  const known = byId(tasks);
  const remaining = remainingWeights(tasks, dispatchDeps, model, done);
  return tasks
    .filter((task) => !done.has(task.id) && dispatchDeps(task, tasks).every((dep) => !known.has(dep) || done.has(dep)))
    .sort((a, b) => (remaining.get(b.id) - remaining.get(a.id))
      || (a.kind === 'skeleton' ? -1 : b.kind === 'skeleton' ? 1 : 0)
      || a.id.localeCompare(b.id))
    .map((task) => task.id);
}

export const pathWithin = (a, b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

export function regressionReplays(task, doneTasks, changedFiles = null) {
  const surfaces = [...new Set([...(changedFiles ?? task.scope ?? []), ...(task.reads || [])])].filter(Boolean);
  if (!surfaces.length) return [];
  return doneTasks
    .filter((prior) => prior.id !== task.id && verifyScope(prior).some((a) => surfaces.some((b) => pathWithin(a, b))))
    .map((prior) => prior.id);
}

export function readsOnlyEdges(tasks) {
  const known = byId(tasks);
  const sinks = new Set(tasks
    .filter((task) => !tasks.some((other) => (other.depends || []).includes(task.id) || (other.uses || []).includes(task.id)))
    .map((task) => task.id));
  const out = [];
  for (const task of tasks) {
    for (const depId of task.depends || []) {
      const dep = known.get(depId);
      if (!dep || sinks.has(task.id)) continue;
      if ((task.scope || []).some((a) => (dep.scope || []).some((b) => pathWithin(a, b)))) continue;
      const shared = (task.reads || []).filter((read) => (dep.reads || []).some((other) => pathWithin(read, other)));
      if (shared.length) out.push({ task: task.id, dep: dep.id, shared });
    }
  }
  return out;
}

export function simulate(tasks, { policy = 'legacy', model } = {}) {
  const resolved = resolveModel(model);
  const converged = policy === 'converged';
  const known = byId(tasks);
  const depFn = converged ? dispatchDeps : (task) => task.depends || [];
  const mergeDepFn = converged ? mergeDeps : (task) => task.depends || [];
  const writerCap = converged ? resolved.writerCap : 4;
  const reviewerCap = converged ? resolved.reviewerCap : 2;
  const remaining = remainingWeights(tasks, depFn, resolved);
  const [done, activated, finalBatch] = [new Set(), new Set(), new Set()];
  const [workQueue, reviewQueue, mergeQueue, phases, running] = [[], [], [], [], []];
  const busy = { writer: 0, reviewer: 0 };
  let [mergeFreeAt, now, seq] = [0, 0, 0];

  const depsReady = (fn, task) => fn(task, tasks).every((dep) => !known.has(dep) || done.has(dep));
  const priority = (id) => (converged && known.get(id)?.kind === 'skeleton' ? -1 : 0);
  const byPriority = (a, b) => (priority(a.id ?? a) - priority(b.id ?? b))
    || (remaining.get(b.id ?? b) - remaining.get(a.id ?? a))
    || (a.id ?? a).localeCompare(b.id ?? b);

  const reworkMinutes = (task) => (resolved.reworkRate[reviewOf(task)] ?? 0) * resolved.reworkMin;
  const enqueue = (resource, id, phase, minutes, onZero) => {
    if (minutes <= 0) return onZero(id, phase);
    phases.push({ at: now, id, phase });
    busy[resource] += 1;
    running.push({ seq: seq++, id, phase, resource, endAt: now + minutes });
  };
  const enqueueMerge = (id) => {
    if (converged && ['standard', 'deferred'].includes(reviewOf(known.get(id)))) finalBatch.add(id);
    mergeQueue.push(id);
  };
  const afterReview = (id) => {
    const rw = reworkMinutes(known.get(id));
    if (rw > 0) workQueue.push({ id, stage: 'rework', minutes: rw });
    else enqueueMerge(id);
  };
  const afterImpl = (id) => {
    const review = reviewOf(known.get(id));
    const reviewMinutes = resolved.reviewMin[review] ?? 0;
    if ((!converged && reviewMinutes > 0) || (converged && review === 'strict')) reviewQueue.push({ id, minutes: reviewMinutes });
    else afterReview(id);
  };
  const finishStage = (id, stage) => {
    if (stage === 'red') workQueue.push({ id, stage: 'impl', minutes: resolved.implMin[estOf(known.get(id))] ?? resolved.implMin.M });
    else if (stage === 'impl') afterImpl(id);
    else if (stage === 'rework') enqueueMerge(id);
    else afterReview(id);
  };
  const activate = () => {
    for (const task of tasks) {
      if (activated.has(task.id) || !depsReady(depFn, task)) continue;
      activated.add(task.id);
      const first = reviewOf(task) === 'mechanical' ? 'impl' : 'red';
      workQueue.push({ id: task.id, stage: first, minutes: first === 'red' ? resolved.redMin : (resolved.implMin[estOf(task)] ?? resolved.implMin.M) });
    }
  };
  const pumpQueue = (queue, cap, resource, phaseOf, onZero) => {
    while (busy[resource] < cap && queue.length) {
      const entry = queue.sort(byPriority).shift();
      enqueue(resource, entry.id, phaseOf(entry), entry.minutes, onZero);
    }
  };
  const mergeCost = (task) => {
    // `merge-task` replays already-Done tasks whose Verify can observe a file this merge
    // writes, under either policy (the code has no policy branch). The model charges the
    // same set through `regressionReplays`, so the two cannot drift.
    const regressions = regressionReplays(task, [...done].map((id) => known.get(id)).filter(Boolean)).length;
    return resolved.mergeMin + resolved.regressionMinPerTask * regressions;
  };
  const pumpMerges = () => {
    if (running.some((event) => event.resource === 'merge')) return;
    const ready = mergeQueue.filter((id) => depsReady(mergeDepFn, known.get(id)));
    if (!ready.length) return;
    const id = ready.sort(byPriority)[0];
    mergeQueue.splice(mergeQueue.indexOf(id), 1);
    const start = Math.max(now, mergeFreeAt);
    mergeFreeAt = start + mergeCost(known.get(id));
    phases.push({ at: start, id, phase: 'merge' });
    running.push({ seq: seq++, id, phase: 'merge', resource: 'merge', endAt: mergeFreeAt });
  };

  activate();
  while (true) {
    pumpQueue(workQueue, writerCap, 'writer', (e) => e.stage, finishStage);
    pumpQueue(reviewQueue, reviewerCap, 'reviewer', () => 'review', (x) => afterReview(x));
    pumpMerges();
    if (!running.length) break;
    now = Math.min(...running.map((event) => event.endAt));
    const finished = running.filter((event) => event.endAt === now).sort((a, b) => a.seq - b.seq);
    for (const event of finished) {
      running.splice(running.indexOf(event), 1);
      if (event.resource !== 'merge') busy[event.resource] -= 1;
      if (event.phase === 'merge') done.add(event.id);
      else finishStage(event.id, event.phase);
    }
    activate();
  }

  let makespan = now;
  if (converged && finalBatch.size) {
    const finalReview = Math.max(...[...finalBatch].map((id) => resolved.reviewMin[reviewOf(known.get(id))] ?? 0));
    if (finalReview > 0) {
      phases.push({ at: makespan, id: 'FINAL', phase: 'review' });
      makespan += finalReview;
    }
  }
  phases.sort((a, b) => (a.at - b.at) || a.id.localeCompare(b.id) || a.phase.localeCompare(b.phase));
  return {
    makespan: Number(makespan.toFixed(2)),
    phases,
    criticalChain: criticalPath(tasks, depFn, resolved).chain,
  };
}
