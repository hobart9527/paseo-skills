// Pure Diamond-DAG wave compiler and CLI entry for OpenSpec tasks.md scheduling.
import fs from 'node:fs';
import path from 'node:path';
import { emitOut } from './cli.mjs';
import { repoTopLevel } from './git.mjs';
import { emitTelemetry } from './hook-core.mjs';
import { findOpenSpecChange, parseTier2Tasks } from './openspec.mjs';
import { normalizeRelPath, pathsOverlap } from './paths.mjs';
import { fail, parseOrFail } from './worktree-ops.mjs';

const EMPTY_DEP_RE = /^(?:none|-|—|n\/a)$/i;
const slugOf = (id) => String(id || '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
const depsOf = (t) => [...new Set((Array.isArray(t?.dependsOnList) ? t.dependsOnList : String(t?.dependsOn || '').split(','))
  .map((s) => String(s || '').trim().toUpperCase()).filter((s) => s && !EMPTY_DEP_RE.test(s)))];
const scopesOverlap = (a, b) => a.some((sa) => b.some((sb) => pathsOverlap(sa, sb)));
const layerBucket = (raw) => {
  const s = String(raw || '').trim().replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
  if (!s || /^(?:docs?|openspec)\//i.test(s) || /\.(?:md|mdx)$/i.test(s)) return null;
  const pkg = s.match(/^(?:packages|apps|services|modules)\/([^/]+)\//);
  return pkg ? pkg[0].slice(0, -1) : (s.match(/^(server|backend|api|web|client|frontend|ui)\//)?.[1] ?? null);
};

export function compileWavePlan(tasks, { includeCompleted = false } = {}) {
  const normAll = (Array.isArray(tasks) ? tasks : []).map((raw, idx) => ({
    raw, idx, id: String(raw?.id || '').trim().toUpperCase(), deps: depsOf(raw),
    writeScope: [...new Set((Array.isArray(raw?.writeScope) ? raw.writeScope : []).map((s) => normalizeRelPath(s)).filter(Boolean))],
  }));
  const errors = [], advisories = [], idCounts = new Map();
  for (const t of normAll) idCounts.set(t.id, (idCounts.get(t.id) || 0) + 1);
  const dups = [...idCounts].filter(([, n]) => n > 1).map(([id]) => id).sort();
  if (dups.length) errors.push({ code: 'ERR_DAG_DUPLICATE_ID', scenarios: [], message: `Duplicate task IDs in tasks.md: ${dups.join(', ')}` });

  const active = includeCompleted ? normAll : normAll.filter((t) => !t.raw?.checked && !t.raw?.deferred);
  const activeById = new Map();
  for (const t of active) if (!activeById.has(t.id)) activeById.set(t.id, t);
  const activeUnique = [...activeById.values()];
  for (const t of active) for (const d of t.deps) {
    if (!idCounts.has(d)) errors.push({ code: 'ERR_DAG_DANGLING_DEP', scenarios: [], message: `Task ${t.id} depends on unknown task ${d}` });
  }

  const activeDepsMap = new Map(), childrenMap = new Map(activeUnique.map((t) => [t.id, []])), inDegree = new Map();
  for (const t of activeUnique) {
    const ad = t.deps.filter((d) => activeById.has(d));
    activeDepsMap.set(t.id, ad); inDegree.set(t.id, ad.length);
    for (const d of ad) childrenMap.get(d).push(t.id);
  }
  const queue = activeUnique.filter((t) => inDegree.get(t.id) === 0).map((t) => t.id), topo = [];
  for (let qi = 0; qi < queue.length; qi += 1) {
    const id = queue[qi]; topo.push(id);
    for (const c of childrenMap.get(id)) { const next = inDegree.get(c) - 1; inDegree.set(c, next); if (next === 0) queue.push(c); }
  }
  const isAcyclic = topo.length === activeUnique.length;
  if (!isAcyclic) {
    const topoSet = new Set(topo);
    errors.push({ code: 'ERR_DAG_CYCLE', scenarios: [], message: `Dependency cycle involving tasks: ${activeUnique.map((t) => t.id).filter((id) => !topoSet.has(id)).join(', ')}` });
  }

  const ancestors = new Map(activeUnique.map((t) => [t.id, new Set()]));
  const descendants = new Map(activeUnique.map((t) => [t.id, new Set()]));
  if (isAcyclic) {
    for (const id of topo) for (const d of activeDepsMap.get(id)) { ancestors.get(id).add(d); for (const a of ancestors.get(d)) ancestors.get(id).add(a); }
    for (let i = topo.length - 1; i >= 0; i -= 1) for (const c of childrenMap.get(topo[i])) { descendants.get(topo[i]).add(c); for (const k of descendants.get(c)) descendants.get(topo[i]).add(k); }
  } else {
    for (const t of activeUnique) {
      const seen = ancestors.get(t.id);
      for (const stack = [...activeDepsMap.get(t.id)]; stack.length;) {
        const cur = stack.pop(); if (seen.has(cur)) continue; seen.add(cur); stack.push(...(activeDepsMap.get(cur) || []));
      }
    }
    for (const [id, ancs] of ancestors) for (const a of ancs) descendants.get(a)?.add(id);
  }

  const implicitConflicts = [], conflicts = new Map(activeUnique.map((t) => [t.id, new Set()])), hotspotSet = new Set();
  for (let i = 0; i < activeUnique.length; i += 1) {
    for (let j = i + 1; j < activeUnique.length; j += 1) {
      const [a, b] = [activeUnique[i], activeUnique[j]];
      if (ancestors.get(a.id).has(b.id) || ancestors.get(b.id).has(a.id)) continue;
      const files = [...new Set([...a.writeScope.filter((sa) => b.writeScope.some((sb) => pathsOverlap(sa, sb))), ...b.writeScope.filter((sb) => a.writeScope.some((sa) => pathsOverlap(sa, sb)))])].sort();
      if (!files.length) continue;
      implicitConflicts.push({ a: a.id, b: b.id, files });
      conflicts.get(a.id).add(b.id); conflicts.get(b.id).add(a.id);
      for (const f of files) hotspotSet.add(f);
    }
  }
  const hotspotFiles = [...hotspotSet].sort();

  const level = new Map(), cpd = new Map(), simWaveById = new Map(), simulatedWaves = [];
  let maxParallelWidth = 0, speedupRatio = 0;
  if (isAcyclic) {
    for (const id of topo) level.set(id, activeDepsMap.get(id).length ? 1 + Math.max(...activeDepsMap.get(id).map((d) => level.get(d))) : 0);
    for (let i = topo.length - 1; i >= 0; i -= 1) cpd.set(topo[i], childrenMap.get(topo[i]).length ? 1 + Math.max(...childrenMap.get(topo[i]).map((c) => cpd.get(c))) : 1);
    const unscheduled = new Set(activeUnique.map((t) => t.id)), scheduled = new Set();
    while (unscheduled.size > 0) {
      const ready = [...unscheduled].filter((id) => activeDepsMap.get(id).every((d) => scheduled.has(d)))
        .sort((a, b) => (cpd.get(b) - cpd.get(a)) || (descendants.get(b).size - descendants.get(a).size) || (activeById.get(a).idx - activeById.get(b).idx));
      const taskIds = [];
      for (const id of ready) if (taskIds.every((w) => !conflicts.get(id).has(w))) taskIds.push(id);
      const wave = simulatedWaves.length; simulatedWaves.push({ wave, taskIds });
      for (const id of taskIds) { unscheduled.delete(id); scheduled.add(id); simWaveById.set(id, wave); }
    }
    maxParallelWidth = simulatedWaves.reduce((m, w) => Math.max(m, w.taskIds.length), 0);
    speedupRatio = activeUnique.length ? Number((activeUnique.length / Math.max(1, simulatedWaves.length)).toFixed(2)) : 0;
  }

  for (const b of activeUnique) {
    const bucketsB = new Set(b.writeScope.map(layerBucket).filter(Boolean));
    if (!bucketsB.size) continue;
    for (const depId of activeDepsMap.get(b.id)) {
      const a = activeById.get(depId);
      if (!a?.writeScope.length || (a.writeScope.length <= 2 && a.raw?.wave === 0) || scopesOverlap(a.writeScope, b.writeScope)) continue;
      const bucketsA = new Set(a.writeScope.map(layerBucket).filter(Boolean));
      if (bucketsA.size && [...bucketsA].every((x) => !bucketsB.has(x))) {
        advisories.push(`ADVISORY_FALSE_SERIALIZATION: ${b.id} depends on ${a.id} across disjoint layers (${[...bucketsA].sort().join(',')} vs ${[...bucketsB].sort().join(',')}) with zero file overlap; consider parallelizing or extracting a thin Wave 0 contract`);
      }
    }
  }
  if (hotspotFiles.length) advisories.push(`ADVISORY_HOTSPOT_BOTTLENECK: ${hotspotFiles.join(', ')} shared by >=2 independent tasks; extract shared edits into a thin Wave 2 wiring task`);
  if (activeUnique.length >= 3 && maxParallelWidth === 1) advisories.push(`ADVISORY_HORIZONTAL_SINGLE_LAYER: ${activeUnique.length} active tasks serialize to width 1; consider vertical slicing by feature`);

  const taskSummaries = activeUnique.map((t) => ({ id: t.id, title: t.raw?.title || '', wave: t.raw?.wave ?? simWaveById.get(t.id) ?? 0, level: level.get(t.id) ?? null, simulatedWave: simWaveById.get(t.id) ?? null, criticalPathDepth: cpd.get(t.id) ?? 1, downstreamCount: descendants.get(t.id).size, role: t.raw?.role || 'gongbu', dependsOn: activeDepsMap.get(t.id), writeScope: t.writeScope }));
  const dispatchTasks = activeUnique.map((t) => ({ slug: slugOf(t.id), task: t.id, goal: t.raw?.title || '', scope: t.writeScope, role: t.raw?.role || 'gongbu', dependsOn: activeDepsMap.get(t.id).map(slugOf), verify: t.raw?.verifyWith ? [t.raw.verifyWith] : [], wave: t.raw?.wave ?? simWaveById.get(t.id) ?? 0, criticalPathDepth: cpd.get(t.id) ?? 1, downstreamCount: descendants.get(t.id).size }));
  return { ok: errors.length === 0, errors, advisories, simulatedWaves, maxParallelWidth, speedupRatio, hotspotFiles, implicitConflicts, tasks: taskSummaries, dispatchTasks };
}

export function runPlanWave(argv = []) {
  const parsed = parseOrFail({ cwd: 'value', 'include-completed': 'boolean', json: 'boolean' }, argv);
  if (parsed.positional.length > 1) fail('Usage: pipeline-run.mjs plan-wave [<change>] [--cwd <dir>] [--include-completed] [--json]', 2);
  const cwd = path.resolve(parsed.options.cwd || process.cwd());
  const found = findOpenSpecChange({ cwd, root: repoTopLevel(cwd) || cwd, change: parsed.positional[0] || null });
  if (found?.error) fail(found.error, 2);
  if (!found || found.mode === 'none') fail('no OpenSpec change found for plan-wave', 2);
  const tasksPath = path.join(found.dir, 'tasks.md');
  if (!fs.existsSync(tasksPath)) fail(`missing tasks.md in OpenSpec change ${found.name}`, 2);
  const plan = compileWavePlan(parseTier2Tasks(fs.readFileSync(tasksPath, 'utf8')), { includeCompleted: Boolean(parsed.options['include-completed']) });
  emitTelemetry({ event: 'plan_wave', ok: plan.ok, change: found.name, waves: plan.simulatedWaves.length, maxWidth: plan.maxParallelWidth, speedupRatio: plan.speedupRatio, cwd });
  emitOut(parsed.options.json, { change: found.name, ...plan }, () => {
    console.log(`[plan-wave] ${found.name}: ${plan.ok ? 'PASS' : 'FAIL'} waves=${plan.simulatedWaves.length} maxWidth=${plan.maxParallelWidth} speedup=${plan.speedupRatio}x`);
    for (const w of plan.simulatedWaves) console.log(`  Wave ${w.wave}: ${w.taskIds.join(', ')}`);
    for (const e of plan.errors) console.error(`FAIL: ${e.code}: ${e.message}`);
    for (const a of plan.advisories) console.log(`ADVISE: ${a}`);
  });
  return plan.ok ? 0 : 1;
}