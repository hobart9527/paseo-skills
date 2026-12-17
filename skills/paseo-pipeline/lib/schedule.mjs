// Pure scheduling model for the frozen DAG: memoized critical path, Net-ROI evaluator & simulator.
import { pathsOverlap } from './hook-core.mjs';

export const pathWithin = pathsOverlap;
export const DEFAULT_MODEL = {
  redMin: 20, implMin: { S: 15, M: 25, L: 45 },
  reviewMin: { strict: 30, standard: 25, adversarial: 25, deferred: 0, mechanical: 0 },
  reworkMin: 20, mergeMin: 5, regressionMinPerTask: 2, reviewerCap: 4, writerCap: 6,
  reworkRate: { strict: 0.35, standard: 0.2, adversarial: 0.25, deferred: 0.2, mechanical: 0 },
  minSpeedup: 1.8,
};
export const MIN_WIDE_SPEEDUP = 1.6;
export const CONCURRENCY_POLICY = {
  light: { minTasks: 2, minWidth: 2, minSerialMin: 30, minNetSpeedup: 1.35, overheadBaseMin: 5, perTaskOverheadMin: 1.5 },
  full: { minTasks: 4, minWidth: 2, minSerialMin: 60, minNetSpeedup: 1.25, overheadBaseMin: 25, perTaskOverheadMin: 2 },
  lean: { minTasks: 4, minWidth: 2, minSerialMin: 60, minNetSpeedup: 1.25, overheadBaseMin: 8, perTaskOverheadMin: 1.5 },
  contextHygiene: { minNetSpeedup: 1.2, minDiffLines: 400, minTotalWeight: 7.5 },
};
export const LIVE_MODEL = {
  redMin: 0,
  reviewMin: { strict: 0, standard: 0, adversarial: 0, deferred: 0, mechanical: 0 },
  reworkRate: { strict: 0, standard: 0, adversarial: 0, deferred: 0, mechanical: 0 },
};
// Tier 3 v2 (lean contract) live model: single-owner inline TDD costs one short red slice;
// serial `Review: strict` carries the full ceshi -> implementer cold-handoff penalty, while
// `standard` and parallel `adversarial` stay in one hot worker context.
export const LEAN_MODEL = {
  redMin: 6,
  reviewMin: { strict: 30, standard: 0, adversarial: 0, deferred: 0, mechanical: 0 },
  reworkRate: { strict: 0.35, standard: 0.1, adversarial: 0.15, deferred: 0.2, mechanical: 0 },
};

export function resolveModel(model = {}) {
  return {
    ...DEFAULT_MODEL, ...model,
    implMin: { ...DEFAULT_MODEL.implMin, ...(model.implMin || {}) },
    reviewMin: { ...DEFAULT_MODEL.reviewMin, ...(model.reviewMin || {}) },
    reworkRate: { ...DEFAULT_MODEL.reworkRate, ...(model.reworkRate || {}) },
  };
}

const byId = (tasks) => new Map(tasks.map((t) => [t.id, t]));
const estOf = (t) => (['S', 'M', 'L'].includes(t.est) ? t.est : 'M');
const reviewOf = (t) => (t.kind === 'skeleton' ? 'mechanical' : t.review || 'standard');
export const taskWeight = (t) => ({ S: 1, M: 2.5, L: 5 }[estOf(t)]);
export const mergeDeps = (t) => [...new Set([...(t.depends || []), ...(t.uses || [])])];
export const verifyScope = (t) => [...new Set([...(t.scope || []), ...(t.reads || [])])];

function dispatchDepsWithMap(task, known) {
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

export const dispatchDeps = (task, tasks) => dispatchDepsWithMap(task, byId(tasks));

export function nodeCost(task, model) {
  const r = resolveModel(model);
  const review = reviewOf(task);
  return (review === 'mechanical' ? 0 : r.redMin)
    + (r.implMin[estOf(task)] ?? r.implMin.M)
    + (r.reviewMin[review] ?? 0)
    + (r.reworkRate[review] ?? 0) * r.reworkMin;
}

function precomputeDispatchMap(tasks, known) {
  return new Map(tasks.map((t) => [t.id, dispatchDepsWithMap(t, known)]));
}

function criticalPath(tasks, depFor, model, known = byId(tasks)) {
  const resolved = resolveModel(model);
  const [memo, visiting] = [new Map(), new Set()];
  const solve = (task) => {
    if (memo.has(task.id)) return memo.get(task.id);
    if (visiting.has(task.id)) return { minutes: nodeCost(task, resolved), chain: [task.id] };
    visiting.add(task.id);
    let best = { minutes: 0, chain: [] };
    for (const dep of depFor(task)) {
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

export function weightedCriticalPath(tasks, model) {
  const known = byId(tasks);
  const deps = precomputeDispatchMap(tasks, known);
  return criticalPath(tasks, (t) => deps.get(t.id) || [], model, known);
}

export function weightedSpeedup(tasks, model) {
  const resolved = resolveModel(model);
  const serial = tasks.reduce((sum, t) => sum + nodeCost(t, resolved), 0);
  const cp = weightedCriticalPath(tasks, resolved).minutes;
  return cp > 0 ? Number((serial / cp).toFixed(2)) : 0;
}

/** Memoized O(N^2) concurrency ROI evaluator (replaces unmemoized O(N^4) reachability walk). */
export function assessConcurrency(tasks, { mode = 'light', model = LIVE_MODEL, estimatedDiffLines = null } = {}) {
  const list = Array.isArray(tasks) ? tasks : [];
  const pol = CONCURRENCY_POLICY[mode === 'full' || mode === 'lean' ? mode : 'light'];
  const ch = CONCURRENCY_POLICY.contextHygiene;
  const resolved = resolveModel(model);
  const known = byId(list);
  const depsMap = precomputeDispatchMap(list, known);

  const serialMin = Number(list.reduce((sum, t) => sum + nodeCost(t, resolved), 0).toFixed(2));
  const criticalMin = Number(criticalPath(list, (t) => depsMap.get(t.id) || [], resolved, known).minutes.toFixed(2));
  const rawSpeedup = criticalMin > 0 ? Number((serialMin / criticalMin).toFixed(2)) : 0;

  // Single memoized pass for wave depth & transitive ancestor sets.
  const depthMemo = new Map();
  const ancestorsMemo = new Map();
  const visiting = new Set();
  const computeNode = (id) => {
    if (depthMemo.has(id)) return { depth: depthMemo.get(id), ancestors: ancestorsMemo.get(id) };
    if (visiting.has(id)) return { depth: 1, ancestors: new Set() };
    visiting.add(id);
    let maxParent = 0;
    const anc = new Set();
    for (const depId of depsMap.get(id) || []) {
      if (depId === id || !known.has(depId)) continue;
      anc.add(depId);
      const sub = computeNode(depId);
      if (sub.depth > maxParent) maxParent = sub.depth;
      for (const a of sub.ancestors) anc.add(a);
    }
    visiting.delete(id);
    const depth = maxParent + 1;
    depthMemo.set(id, depth);
    ancestorsMemo.set(id, anc);
    return { depth, ancestors: anc };
  };
  const waveCounts = new Map();
  for (const t of list) {
    const { depth } = computeNode(t.id);
    waveCounts.set(depth, (waveCounts.get(depth) || 0) + 1);
  }
  const maxWidth = waveCounts.size ? Math.max(...waveCounts.values()) : 0;
  const overheadMin = list.length ? Number((pol.overheadBaseMin + list.length * pol.perTaskOverheadMin).toFixed(2)) : 0;
  const netSpeedup = (criticalMin + overheadMin) > 0 ? Number((serialMin / (criticalMin + overheadMin)).toFixed(2)) : 0;
  const totalWeight = Number(list.reduce((sum, t) => sum + taskWeight(t), 0).toFixed(2));

  const scopeConflicts = [];
  for (let i = 0; i < list.length; i += 1) {
    const a = list[i];
    const ancA = ancestorsMemo.get(a.id);
    for (let j = i + 1; j < list.length; j += 1) {
      const b = list[j];
      if (ancA.has(b.id) || ancestorsMemo.get(b.id).has(a.id)) continue;
      if ((a.scope || []).some((sa) => (b.scope || []).some((sb) => pathWithin(sa, sb)))) {
        scopeConflicts.push(`${a.id} <-> ${b.id}`);
      }
    }
  }

  const contextHygiene = list.length >= pol.minTasks && maxWidth >= pol.minWidth && scopeConflicts.length === 0
    && netSpeedup >= ch.minNetSpeedup
    && ((typeof estimatedDiffLines === 'number' && Number.isFinite(estimatedDiffLines) && estimatedDiffLines >= ch.minDiffLines)
      || totalWeight >= ch.minTotalWeight);

  let recommend = 'serial';
  let reason = 'below_net_speedup';
  if (list.length < pol.minTasks) reason = 'insufficient_tasks';
  else if (maxWidth < pol.minWidth) reason = 'insufficient_width';
  else if (scopeConflicts.length > 0) reason = 'scope_conflict';
  else if (serialMin < pol.minSerialMin) reason = 'below_min_serial';
  else if (netSpeedup >= pol.minNetSpeedup) { recommend = 'parallel'; reason = 'net_speedup_met'; }
  else if (contextHygiene) { recommend = 'parallel'; reason = 'context_hygiene_override'; }

  return {
    mode: mode === 'full' ? 'full' : 'light', recommend, reason, tasks: list.length, maxWidth,
    serialMin, criticalMin, overheadMin, rawSpeedup, netSpeedup, totalWeight, contextHygiene, scopeConflicts,
    thresholds: { ...pol },
  };
}

function remainingWeights(tasks, depFor, model, done = new Set(), known = byId(tasks)) {
  const resolved = resolveModel(model);
  const dependents = new Map(tasks.map((t) => [t.id, []]));
  for (const t of tasks) {
    if (!done.has(t.id)) for (const dep of depFor(t)) if (!done.has(dep) && dependents.has(dep)) dependents.get(dep).push(t.id);
  }
  const [memo, visiting] = [new Map(), new Set()];
  const remaining = (id) => {
    if (memo.has(id)) return memo.get(id);
    if (visiting.has(id)) return 0;
    visiting.add(id);
    let downstream = 0;
    for (const next of dependents.get(id) || []) downstream = Math.max(downstream, remaining(next));
    visiting.delete(id);
    const val = nodeCost(known.get(id), resolved) + downstream;
    memo.set(id, val);
    return val;
  };
  return new Map(tasks.map((t) => [t.id, remaining(t.id)]));
}

export function readyIds(tasks, doneIds, model) {
  const done = new Set(doneIds);
  const known = byId(tasks);
  const deps = precomputeDispatchMap(tasks, known);
  const remaining = remainingWeights(tasks, (t) => deps.get(t.id) || [], model, done, known);
  return tasks
    .filter((t) => !done.has(t.id) && (deps.get(t.id) || []).every((dep) => !known.has(dep) || done.has(dep)))
    .sort((a, b) => (remaining.get(b.id) - remaining.get(a.id)) || (a.kind === 'skeleton' ? -1 : b.kind === 'skeleton' ? 1 : 0) || a.id.localeCompare(b.id))
    .map((t) => t.id);
}

export function regressionReplays(task, doneTasks, changedFiles = null) {
  const surfaces = [...new Set([...(changedFiles ?? task.scope ?? []), ...(task.reads || [])])].filter(Boolean);
  if (!surfaces.length) return [];
  return doneTasks
    .filter((prior) => prior.id !== task.id && verifyScope(prior).some((a) => surfaces.some((b) => pathWithin(a, b))))
    .map((prior) => prior.id);
}

export function readsOnlyEdges(tasks) {
  const known = byId(tasks);
  const sinks = new Set(tasks.filter((t) => !tasks.some((o) => (o.depends || []).includes(t.id) || (o.uses || []).includes(t.id))).map((t) => t.id));
  const out = [];
  for (const task of tasks) {
    for (const depId of task.depends || []) {
      const dep = known.get(depId);
      if (!dep || sinks.has(task.id) || (task.scope || []).some((a) => (dep.scope || []).some((b) => pathWithin(a, b)))) continue;
      const shared = (task.reads || []).filter((r) => (dep.reads || []).some((o) => pathWithin(r, o)));
      if (shared.length) out.push({ task: task.id, dep: dep.id, shared });
    }
  }
  return out;
}

export function simulate(tasks, { policy = 'legacy', model } = {}) {
  const resolved = resolveModel(model);
  const converged = policy === 'converged';
  const known = byId(tasks);
  const depsMap = converged ? precomputeDispatchMap(tasks, known) : null;
  const depFor = converged ? (t) => depsMap.get(t.id) || [] : (t) => t.depends || [];
  const mergeDepFor = converged ? mergeDeps : (t) => t.depends || [];
  const [writerCap, reviewerCap] = converged ? [resolved.writerCap, resolved.reviewerCap] : [4, 2];
  const remaining = remainingWeights(tasks, depFor, resolved, new Set(), known);
  const [done, activated, finalBatch] = [new Set(), new Set(), new Set()];
  const [workQ, reviewQ, mergeQ, phases, running] = [[], [], [], [], []];
  const busy = { writer: 0, reviewer: 0 };
  let [mergeFreeAt, now, seq] = [0, 0, 0];

  const depsReady = (fn, t) => fn(t).every((d) => !known.has(d) || done.has(d));
  const prio = (id) => (converged && known.get(id)?.kind === 'skeleton' ? -1 : 0);
  const byPrio = (a, b) => (prio(a.id ?? a) - prio(b.id ?? b)) || (remaining.get(b.id ?? b) - remaining.get(a.id ?? a)) || (a.id ?? a).localeCompare(b.id ?? b);
  const enqueue = (resource, id, phase, mins, onZero) => {
    if (mins <= 0) return onZero(id, phase);
    phases.push({ at: now, id, phase });
    busy[resource] += 1;
    running.push({ seq: seq++, id, phase, resource, endAt: now + mins });
  };
  const enqueueMerge = (id) => { if (converged && ['standard', 'deferred'].includes(reviewOf(known.get(id)))) finalBatch.add(id); mergeQ.push(id); };
  const afterReview = (id) => { const rw = (resolved.reworkRate[reviewOf(known.get(id))] ?? 0) * resolved.reworkMin; if (rw > 0) workQ.push({ id, stage: 'rework', minutes: rw }); else enqueueMerge(id); };
  const afterImpl = (id) => {
    const rev = reviewOf(known.get(id));
    const mins = resolved.reviewMin[rev] ?? 0;
    if ((!converged && mins > 0) || (converged && rev === 'strict')) reviewQ.push({ id, minutes: mins });
    else afterReview(id);
  };
  const finish = (id, stage) => {
    if (stage === 'red') workQ.push({ id, stage: 'impl', minutes: resolved.implMin[estOf(known.get(id))] ?? resolved.implMin.M });
    else if (stage === 'impl') afterImpl(id);
    else if (stage === 'rework') enqueueMerge(id);
    else afterReview(id);
  };
  const activate = () => {
    for (const t of tasks) {
      if (activated.has(t.id) || !depsReady(depFor, t)) continue;
      activated.add(t.id);
      const first = reviewOf(t) === 'mechanical' ? 'impl' : 'red';
      workQ.push({ id: t.id, stage: first, minutes: first === 'red' ? resolved.redMin : (resolved.implMin[estOf(t)] ?? resolved.implMin.M) });
    }
  };
  const pump = (q, cap, res, phaseOf, onZero) => { while (busy[res] < cap && q.length) { const e = q.sort(byPrio).shift(); enqueue(res, e.id, phaseOf(e), e.minutes, onZero); } };

  activate();
  for (;;) {
    pump(workQ, writerCap, 'writer', (e) => e.stage, finish);
    pump(reviewQ, reviewerCap, 'reviewer', () => 'review', (x) => afterReview(x));
    if (!running.some((e) => e.resource === 'merge')) {
      const ready = mergeQ.filter((id) => depsReady(mergeDepFor, known.get(id)));
      if (ready.length) {
        const id = ready.sort(byPrio)[0];
        mergeQ.splice(mergeQ.indexOf(id), 1);
        const start = Math.max(now, mergeFreeAt);
        const regs = regressionReplays(known.get(id), [...done].map((d) => known.get(d)).filter(Boolean)).length;
        mergeFreeAt = start + resolved.mergeMin + resolved.regressionMinPerTask * regs;
        phases.push({ at: start, id, phase: 'merge' });
        running.push({ seq: seq++, id, phase: 'merge', resource: 'merge', endAt: mergeFreeAt });
      }
    }
    if (!running.length) break;
    now = Math.min(...running.map((e) => e.endAt));
    for (const ev of running.filter((e) => e.endAt === now).sort((a, b) => a.seq - b.seq)) {
      running.splice(running.indexOf(ev), 1);
      if (ev.resource !== 'merge') busy[ev.resource] -= 1;
      if (ev.phase === 'merge') done.add(ev.id); else finish(ev.id, ev.phase);
    }
    activate();
  }
  let makespan = now;
  if (converged && finalBatch.size) {
    const finalRev = Math.max(...[...finalBatch].map((id) => resolved.reviewMin[reviewOf(known.get(id))] ?? 0));
    if (finalRev > 0) { phases.push({ at: makespan, id: 'FINAL', phase: 'review' }); makespan += finalRev; }
  }
  phases.sort((a, b) => (a.at - b.at) || a.id.localeCompare(b.id) || a.phase.localeCompare(b.phase));
  return { makespan: Number(makespan.toFixed(2)), phases, criticalChain: criticalPath(tasks, depFor, resolved, known).chain };
}
