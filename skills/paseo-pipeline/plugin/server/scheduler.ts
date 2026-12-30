import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";
import {
  emitTelemetry, filterDirtyPorcelainText, inspectWorktreeFast, isProviderCoolingDown, leaseScopesOverlap, profilePair,
  readBoundChange, realOr, resolveHealthyFallback, resolveIsolatedReconMode, resolveProfileForRole, resolveReadOnlyModeForProvider, writeAgentGuardFile,
  type ProfileEntry, type WorktreeInspection,
} from "./config";
import type { ControlStateStore, QueuedWaveTask, TrackedReviewRecord } from "./state";

const FAMILY_RULES: Array<[RegExp, string]> = [
  [/^(?:codex|openai)\/|\/(?:gpt|codex|o[134])(?:[-_.\d]|$)/i, "openai"],
  [/^(?:claude|anthropic)\/(?:opus|sonnet|haiku|claude)/i, "anthropic"],
  [/^(?:antigravity|google)\/.*gemini|\/gemini/i, "google"],
  [/\/(?:glm|chatglm|zhipu)/i, "zhipu"],
  [/\/(?:kimi|moonshot)/i, "moonshot"],
  [/\/(?:meta|llama)/i, "meta"],
];

export function providerFamily(pair: string | null | undefined): string {
  const s = String(pair || "").trim().toLowerCase();
  if (!s) return "unknown";
  for (const [re, fam] of FAMILY_RULES) if (re.test(s)) return fam;
  return s.split("/")[0] || "unknown";
}

export function classifyOrchestrationRoute(fileCount: number): { mode: "fast_path_inline" | "delegated_wave"; maxFilesInline: number; reason: string } {
  const n = Math.max(0, Math.floor(Number(fileCount) || 0));
  return n <= 3 ? { mode: "fast_path_inline", maxFilesInline: 3, reason: `${n} file(s) <= 3: inline mechanical fix fast path` } : { mode: "delegated_wave", maxFilesInline: 3, reason: `${n} file(s) >= 4: default delegated single-writer or disjoint wave` };
}

export function assessSingleWriterOverload(scopes: readonly string[], role: string): { overloaded: boolean; reasons: string[]; fileCount: number; buckets: string[] } {
  if (role === "ceshi") return { overloaded: false, reasons: [], fileCount: scopes.length, buckets: [] };
  const fileCount = scopes.length, bucketSet = new Set<string>();
  for (const raw of scopes) {
    const s = String(raw || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
    if (!s || /^(?:docs?|openspec)\//i.test(s) || /\.(?:md|mdx)$/i.test(s)) continue;
    const pkg = s.match(/^(?:packages|apps|services|modules)\/([^/]+)\//);
    if (pkg) { bucketSet.add(pkg[0].slice(0, -1)); continue; }
    const layer = s.match(/^(server|backend|api|web|client|frontend|ui)\//);
    if (layer) bucketSet.add(layer[1]);
  }
  const buckets = [...bucketSet].sort(), reasons: string[] = [];
  if (fileCount >= 8) reasons.push(`fileCount ${fileCount} >= 8`);
  if (buckets.length >= 2) reasons.push(`cross-layer buckets: ${buckets.join(" + ")}`);
  return { overloaded: reasons.length > 0, reasons, fileCount, buckets };
}

export interface DagTaskNode { slug: string; dependsOn?: readonly string[]; scopes?: readonly string[]; }
export interface DagMetric { criticalPathDepth: number; downstreamCount: number; priority: number; }
export type DagValidationResult =
  | { ok: true; metrics: Record<string, DagMetric>; normalizedDeps: Record<string, string[]> }
  | { ok: false; reasonCode: "DAG_DUPLICATE_SLUG" | "DAG_DANGLING_DEPENDENCY" | "DAG_CYCLE_DETECTED"; error: string };

const scopesConflict = (a?: readonly string[], b?: readonly string[]): boolean =>
  Boolean(a?.length && b?.length && leaseScopesOverlap(a, b).length > 0);

function computeDagMetrics(tasks: ReadonlyArray<{ slug: string; dependsOn?: readonly string[] }>, normalizedDeps?: Record<string, string[]>): { metrics: Record<string, DagMetric>; hasCycle: boolean; cycleNodes: string[] } {
  const byLower = new Map<string, string>();
  const children = new Map<string, string[]>();
  const inDeg = new Map<string, number>();
  for (const t of tasks) {
    byLower.set(t.slug.toLowerCase(), t.slug);
    children.set(t.slug, []);
    inDeg.set(t.slug, 0);
  }
  for (const t of tasks) {
    const seen = new Set<string>();
    const rawDeps = normalizedDeps?.[t.slug] ?? t.dependsOn ?? [];
    for (const d of rawDeps) {
      const dep = byLower.get(d.trim().toLowerCase());
      if (!dep || seen.has(dep)) continue;
      seen.add(dep);
      children.get(dep)!.push(t.slug);
      inDeg.set(t.slug, (inDeg.get(t.slug) ?? 0) + 1);
    }
  }
  const queue = [...inDeg.entries()].filter(([, d]) => d === 0).map(([s]) => s); const topo: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!; topo.push(u);
    for (const c of children.get(u)!) { const nd = (inDeg.get(c) ?? 1) - 1; inDeg.set(c, nd); if (nd === 0) queue.push(c); }
  }
  const metrics: Record<string, DagMetric> = {};
  if (topo.length < tasks.length) {
    const inTopo = new Set(topo);
    for (const t of tasks) metrics[t.slug] = { criticalPathDepth: 1, downstreamCount: 0, priority: 100 };
    return { metrics, hasCycle: true, cycleNodes: tasks.filter((t) => !inTopo.has(t.slug)).map((t) => t.slug) };
  }
  const downstream = new Map<string, Set<string>>();
  for (let i = topo.length - 1; i >= 0; i -= 1) {
    const u = topo[i]; const ch = children.get(u)!; const ds = new Set<string>(); let maxChild = 0;
    for (const c of ch) { ds.add(c); for (const x of downstream.get(c)!) ds.add(x); maxChild = Math.max(maxChild, metrics[c].criticalPathDepth); }
    downstream.set(u, ds); const depth = ch.length ? 1 + maxChild : 1;
    metrics[u] = { criticalPathDepth: depth, downstreamCount: ds.size, priority: depth * 100 + ds.size };
  }
  return { metrics, hasCycle: false, cycleNodes: [] };
}

export function validateWaveDag(tasks: ReadonlyArray<DagTaskNode>, doneSlugs: ReadonlySet<string> = new Set()): DagValidationResult {
  const batchByLower = new Map<string, string>();
  for (const t of tasks) {
    const lower = t.slug.trim().toLowerCase();
    if (batchByLower.has(lower)) return { ok: false, reasonCode: "DAG_DUPLICATE_SLUG", error: `Duplicate task slug "${t.slug}" in wave batch.` };
    batchByLower.set(lower, t.slug);
  }
  const doneByLower = new Map<string, string>(); for (const s of doneSlugs) doneByLower.set(s.trim().toLowerCase(), s);
  const normalizedDeps: Record<string, string[]> = {};
  for (const t of tasks) {
    const seen = new Set<string>(); const out: string[] = [];
    for (const raw of t.dependsOn ?? []) {
      const lower = raw.trim().toLowerCase(); if (!lower) continue;
      const canonical = batchByLower.get(lower) ?? doneByLower.get(lower);
      if (!canonical) return { ok: false, reasonCode: "DAG_DANGLING_DEPENDENCY", error: `Task "${t.slug}" depends on unknown slug "${raw}".` };
      if (!seen.has(canonical)) { seen.add(canonical); out.push(canonical); }
    }
    normalizedDeps[t.slug] = out;
  }
  const { metrics, hasCycle, cycleNodes } = computeDagMetrics(tasks, normalizedDeps);
  return hasCycle ? { ok: false, reasonCode: "DAG_CYCLE_DETECTED", error: `Cycle detected in wave DAG involving: ${cycleNodes.join(", ")}.` } : { ok: true, metrics, normalizedDeps };
}

function maxDisjointWaveSize(items: ReadonlyArray<{ scopes?: readonly string[] }>): number {
  const picked: Array<{ scopes?: readonly string[] }> = [];
  for (const item of items) if (!picked.some((p) => scopesConflict(item.scopes, p.scopes))) picked.push(item);
  return picked.length;
}

export function isWaveConcurrentReady(
  tasks: ReadonlyArray<{ slug?: string; scopes?: readonly string[]; dependsOn?: readonly string[] }>,
): boolean {
  if (tasks.length < 2) return false;
  if (!tasks.every((t) => Boolean(t.slug?.trim()))) {
    const groups = new Map<string, Array<{ scopes?: readonly string[] }>>();
    for (const t of tasks) {
      const sig = [...new Set((t.dependsOn ?? []).map((d) => d.trim().toLowerCase()).filter(Boolean))].sort().join("\0");
      const list = groups.get(sig) ?? [];
      list.push(t);
      groups.set(sig, list);
    }
    return [...groups.values()].some((g) => g.length >= 2 && maxDisjointWaveSize(g) >= 2);
  }
  const slugs = new Set(tasks.map((t) => t.slug!.trim().toLowerCase()));
  const done = new Set<string>();
  const pending = tasks.map((t) => ({
    key: t.slug!.trim().toLowerCase(),
    scopes: t.scopes,
    deps: [...new Set((t.dependsOn ?? []).map((d) => d.trim().toLowerCase()).filter((d) => slugs.has(d)))],
  }));
  while (pending.length > 0) {
    const ready = pending.filter((t) => t.deps.every((d) => done.has(d)));
    if (ready.length === 0) return false;
    const wave: typeof pending = [];
    for (const t of ready) if (!wave.some((w) => scopesConflict(t.scopes, w.scopes))) wave.push(t);
    if (wave.length >= 2) return true;
    for (const w of wave) {
      done.add(w.key);
      pending.splice(pending.indexOf(w), 1);
    }
  }
  return false;
}

export function assessWaveOverload(tasks: ReadonlyArray<{ slug?: string; scopes: readonly string[]; role: string; dependsOn?: readonly string[] }>): { overloaded: boolean; reasons: string[]; fileCount: number; buckets: string[]; serialChain?: boolean; taskSlug?: string } {
  if (tasks.length === 1) return assessSingleWriterOverload(tasks[0].scopes, tasks[0].role);
  if (tasks.length >= 2 && !isWaveConcurrentReady(tasks)) {
    let worst: { slug?: string; fileCount: number; buckets: string[]; reasons: string[] } | null = null;
    for (const t of tasks) {
      const res = assessSingleWriterOverload(t.scopes, t.role);
      if (res.overloaded && (!worst || res.fileCount > worst.fileCount)) worst = { ...res, slug: t.slug };
    }
    if (worst) {
      return { overloaded: true, reasons: worst.reasons, fileCount: worst.fileCount, buckets: worst.buckets, serialChain: true, taskSlug: worst.slug };
    }
  }
  return { overloaded: false, reasons: [], fileCount: 0, buckets: [] };
}

export function isConstrainedModuleGlob(scope: string): { ok: boolean; reason?: string } {
  if (!scope.includes("*") && !scope.includes("?")) return { ok: true };
  const parts = scope.split("/").filter(Boolean);
  let staticPrefix = 0;
  for (const part of parts) {
    if (part.includes("*") || part.includes("?")) break;
    staticPrefix += 1;
  }
  if (staticPrefix < 2) {
    return {
      ok: false,
      reason: `Overly broad glob scope rejected: "${scope}". Use a constrained module glob with at least 2 directory segments before wildcards (e.g. "src/components/modal/*" or "packages/web/src/foo/**"), not "*", "**", or "src/**".`,
    };
  }
  return { ok: true };
}

export interface ProviderSelection {
  pair: string; family: string; profile: ProfileEntry | null; modeId?: string;
  thinkingOptionId?: string; remainingPct?: number | null; source: "sdk" | "fallback" | "primary";
}

export interface ImmediateLeaseReservation {
  id: string;
  repoRoot: string;
  worktree: string;
  slug: string;
  scopes: string[];
}

const immediateReservations = new Map<string, ImmediateLeaseReservation>();
let reservationSeq = 0;

export function listImmediateReservations(repoRoot?: string | null): ImmediateLeaseReservation[] {
  const norm = repoRoot ? realOr(repoRoot) : null;
  return [...immediateReservations.values()].filter((r) => !norm || realOr(r.repoRoot) === norm);
}

export function reserveImmediateLease(opts: Omit<ImmediateLeaseReservation, "id">): string {
  const id = `res-${Date.now()}-${++reservationSeq}`;
  immediateReservations.set(id, { ...opts, id, repoRoot: realOr(opts.repoRoot), worktree: realOr(opts.worktree), scopes: [...opts.scopes] });
  return id;
}

export function releaseImmediateLease(id: string | null | undefined): void {
  if (id) immediateReservations.delete(id);
}

function minWindowRemainingPct(windows: unknown): number | null {
  if (!Array.isArray(windows)) return null;
  let minRem: number | null = null;
  for (const w of windows as Array<Record<string, unknown>>) {
    if (!w || typeof w !== "object") continue;
    const rem = typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)
      ? w.remainingPct
      : typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
        ? Math.max(0, 100 - w.usedPct)
        : null;
    if (rem === null) continue;
    if (minRem === null || rem < minRem) minRem = rem;
  }
  return minRem;
}

async function readSdkSignals(paseo: PaseoApi | null | undefined, candidateProviders: readonly string[] = []) {
  const usage = new Map<string, { remainingPct: number | null; exhausted: boolean }>(), unavailable = new Set<string>();
  const providers = (paseo as {
    providers?: {
      listAvailable?: () => Promise<{ providers?: Array<{ provider?: string; available?: boolean; error?: string | null }> }>;
      listUsage?: () => Promise<{ providers?: Array<{ providerId?: string; status?: string; windows?: unknown[] }> }>;
      diagnostic?: (provider: string) => Promise<{ provider?: string; diagnostic?: string }>;
    };
  } | null)?.providers;
  if (!providers) return { usage, unavailable };
  if (typeof providers.listAvailable === "function") try {
    const res = await providers.listAvailable();
    for (const item of Array.isArray(res?.providers) ? res.providers : []) { const id = String(item?.provider || "").trim().toLowerCase(); if (id && item?.available === false) unavailable.add(id); }
  } catch {}
  else if (typeof providers.diagnostic === "function" && candidateProviders.length > 0) {
    for (const prov of [...new Set(candidateProviders.map((p) => p.trim().toLowerCase()).filter(Boolean))]) {
      try {
        const res = await providers.diagnostic(prov);
        if (typeof res?.diagnostic === "string" && /(?:not available|unavailable|not installed|missing binary|error:)/i.test(res.diagnostic)) unavailable.add(prov);
      } catch {}
    }
  }
  if (typeof providers.listUsage === "function") try {
    const res = await providers.listUsage();
    for (const item of Array.isArray(res?.providers) ? res.providers : []) {
      const id = String(item?.providerId || "").trim().toLowerCase();
      if (!id) continue;
      // Usage status "unavailable" only means no usage source exists — NEVER mark the provider offline for it.
      const rem = minWindowRemainingPct(item?.windows);
      if (rem !== null) usage.set(id, { remainingPct: rem, exhausted: rem <= 5 });
    }
  } catch {}
  return { usage, unavailable };
}

export async function selectProviderPair(opts: { paseo?: PaseoApi | null; role: string; excludedPairs?: readonly string[]; requireHeterogeneousFrom?: readonly string[]; preferDifferentFrom?: readonly string[]; fallbackPair?: string }): Promise<ProviderSelection | null> {
  const excluded = new Set((opts.excludedPairs || []).map((p) => p.trim()).filter(Boolean));
  const forbiddenFamilies = new Set((opts.requireHeterogeneousFrom || []).map(providerFamily).filter((f) => f && f !== "unknown"));
  const preferredAvoid = new Set((opts.preferDifferentFrom || []).map((p) => p.trim()).filter(Boolean));
  const primaryProf = resolveProfileForRole(opts.role);
  const candidates: Array<{ pair: string; profile: ProfileEntry | null; source: "primary" | "fallback" }> = [];
  const seen = new Set<string>();
  const push = (pair: string | null, profile: ProfileEntry | null, source: "primary" | "fallback") => { if (pair && !seen.has(pair)) { seen.add(pair); candidates.push({ pair, profile, source }); } };
  push(profilePair(primaryProf) || opts.fallbackPair || null, primaryProf, "primary");
  const tried: string[] = [];
  for (let i = 0, fb = resolveHealthyFallback(opts.role, []); i < 6 && fb; i += 1, fb = resolveHealthyFallback(opts.role, tried)) { push(fb.pair, fb.profile, "fallback"); tried.push(fb.pair); }
  const signals = await readSdkSignals(opts.paseo, candidates.map((c) => c.pair.split("/")[0] || ""));
  const provOf = (p: string) => p.split("/")[0]?.trim().toLowerCase() || "";
  const eligible: ProviderSelection[] = []; let healthyPrimary: ProviderSelection | null = null;
  for (const cand of candidates) {
    if (excluded.has(cand.pair) || isProviderCoolingDown(cand.pair)) continue;
    const fam = providerFamily(cand.pair);
    if (forbiddenFamilies.size > 0 && forbiddenFamilies.has(fam)) continue;
    const full = cand.pair.toLowerCase(); const bare = full.split("/")[0] || full;
    if (signals.unavailable.has(full) || signals.unavailable.has(bare)) continue;
    const u = signals.usage.get(full) ?? signals.usage.get(bare);
    if (u?.exhausted) continue;
    const sel: ProviderSelection = { pair: cand.pair, family: fam, profile: cand.profile, modeId: cand.profile?.modeId ?? primaryProf?.modeId, thinkingOptionId: cand.profile?.thinkingOptionId ?? primaryProf?.thinkingOptionId, remainingPct: u?.remainingPct ?? null, source: u?.remainingPct != null ? "sdk" : cand.source };
    if (cand.source === "primary" && (sel.remainingPct == null || sel.remainingPct > 20)) { healthyPrimary = sel; if (!preferredAvoid.has(cand.pair)) return sel; }
    eligible.push(sel);
  }
  if (!eligible.length) return null;
  const preferred = preferredAvoid.size > 0 ? eligible.filter((s) => !preferredAvoid.has(s.pair) && (s.remainingPct == null || s.remainingPct > 20)) : [];
  if (healthyPrimary && preferred.length > 0 && !preferred.some((s) => provOf(s.pair) !== provOf(healthyPrimary!.pair))) return healthyPrimary;
  const pool = preferred.length > 0 ? preferred : eligible;
  return pool.reduce((best, sel) => ((sel.remainingPct ?? 50) > (best.remainingPct ?? 50) ? sel : best));
}

export const sortBlockedReviewsNewestFirst = (reviews: readonly TrackedReviewRecord[]): TrackedReviewRecord[] =>
  [...reviews].sort((a, b) => ((b.round ?? 0) - (a.round ?? 0)) || ((b.result?.completedAt ?? b.createdAt ?? 0) - (a.result?.completedAt ?? a.createdAt ?? 0)));

export const getWarmReviewer = (store: ControlStateStore, repoRoot: string, branch: string, tip: string, excludedSet: Set<string>): TrackedReviewRecord | null => {
  const excludedFamilies = new Set([...excludedSet].map(providerFamily).filter((f) => f && f !== "unknown"));
  return sortBlockedReviewsNewestFirst(store.listReviews(repoRoot, true)).find((r) =>
    r.branch === branch && r.status === "completed" && r.verdict === "BLOCKED" && r.sha && r.sha !== tip
    && Boolean(r.agentId && r.providerPair) && !isProviderCoolingDown(r.providerPair!)
    && !excludedSet.has(r.providerPair!) && !excludedFamilies.has(providerFamily(r.providerPair!)),
  ) || null;
};

export async function isProviderHealthyForReuse(paseo: PaseoApi | null | undefined, pair: string | null | undefined): Promise<boolean> {
  if (!pair || isProviderCoolingDown(pair)) return false;
  const full = pair.toLowerCase(); const bare = full.split("/")[0] || full;
  const signals = await readSdkSignals(paseo, [bare]);
  if (signals.unavailable.has(full) || signals.unavailable.has(bare)) return false;
  return !(signals.usage.get(full) ?? signals.usage.get(bare))?.exhausted;
}

export async function archiveWorkspaceSafe(paseo: PaseoApi | null | undefined, workspaceId: string | null | undefined): Promise<boolean> {
  try {
    const refFn = (paseo?.workspaces as { ref?: (id: string) => { archive?: () => Promise<unknown> } } | undefined)?.ref;
    if (workspaceId && typeof refFn === "function") { await refFn.call(paseo!.workspaces, workspaceId).archive?.(); return true; }
  } catch {}
  return false;
}

export async function openOrCreateWorktreeWorkspace(paseo: PaseoApi, opts: { wtRoot: string; primaryRoot: string; title?: string; background?: boolean }): Promise<Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>> {
  type Entry = { id?: string; workspaceDirectory?: string | null; projectRootPath?: string | null; status?: string | null; archivingAt?: unknown; archivedAt?: unknown };
  const ws = paseo?.workspaces as unknown as { list?: (o?: { includeBackground?: boolean }) => Promise<{ entries?: Entry[] }>; ref?: (id: string) => Promise<Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>> | Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>; create?: (o: Record<string, unknown>) => Promise<Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>>; open?: (input: string) => Promise<Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>> } | undefined;
  const target = realOr(opts.wtRoot), list = ws?.list, ref = ws?.ref, create = ws?.create;
  if (typeof list === "function" && typeof ref === "function") try {
    const hit = ((await list.call(ws, { includeBackground: true }))?.entries ?? []).find((e) => e && !e.archivingAt && !e.archivedAt && e.status !== "archived" && Boolean(e.workspaceDirectory || e.projectRootPath) && realOr(String(e.workspaceDirectory || e.projectRootPath)) === target);
    if (hit?.id) return await ref.call(ws, hit.id);
  } catch {}
  let projectId: string | undefined; try {
    const projects = await (paseo as unknown as { projects?: { list?: () => Promise<{ projects?: Array<{ projectId?: string; projectRootPath?: string | null }> }> } })?.projects?.list?.();
    projectId = (projects?.projects ?? []).find((p) => p && p.projectRootPath && realOr(p.projectRootPath) === realOr(opts.primaryRoot))?.projectId;
  } catch {}
  if (projectId && typeof create === "function") {
    const base = { source: { kind: "directory", path: opts.wtRoot, projectId }, ...(opts.title ? { title: opts.title } : {}) };
    try { return await create.call(ws, { ...base, ...(opts.background ? { background: true } : {}) }); }
    catch { if (opts.background) try { return await create.call(ws, base); } catch {} }
  }
  return typeof ws?.open === "function" ? ws.open(opts.wtRoot) : paseo.workspaces.open(opts.wtRoot);
}

export function cascadeBlockDependents(store: ControlStateStore, wtRoot: string, failedSlug: string): string[] {
  const root = failedSlug.trim(); if (!root) return [];
  const queue = [root], visited = new Set([root.toLowerCase()]), newlyBlocked: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!, curLower = cur.toLowerCase();
    for (const task of store.listQueuedTasks(wtRoot, true)) {
      if (task.status !== "queued" && task.status !== "blocked") continue;
      if (!(task.dependsOn || []).some((d) => d.trim().toLowerCase() === curLower)) continue;
      const blockedBy = [...new Set([...(task.blockedBy || []), cur])];
      if (task.status === "blocked") { if (blockedBy.length !== (task.blockedBy?.length ?? 0)) store.updateQueuedTask(task.key, { blockedBy }); continue; }
      store.updateQueuedTask(task.key, { status: "blocked", blockedBy });
      newlyBlocked.push(task.slug);
      const sl = task.slug.toLowerCase();
      if (!visited.has(sl)) { visited.add(sl); queue.push(task.slug); }
    }
  }
  return newlyBlocked;
}

export function pickReadyQueuedTasksForRepo(store: ControlStateStore, repoRoot: string, availableSlots: number, onlyWorktree?: string): QueuedWaveTask[] {
  if (availableSlots <= 0) return [];
  const normRepo = realOr(repoRoot);
  const normOnly = onlyWorktree ? realOr(onlyWorktree) : null;
  const allRepoTasks = store.listQueuedTasks(null, true).filter((t) => realOr(t.repoRoot) === normRepo);
  const allRepoLeases = store.listLeases(null, true).filter((l) => realOr(l.repoRoot) === normRepo);
  const doneByWt = new Map<string, Set<string>>();
  const reservedByWt = new Map<string, string[][]>();
  const activeCountByWt = new Map<string, number>();
  const ensureSet = (wt: string) => { const k = realOr(wt); let s = doneByWt.get(k); if (!s) { s = new Set(); doneByWt.set(k, s); } return s; };
  const ensureScopes = (wt: string) => { const k = realOr(wt); let a = reservedByWt.get(k); if (!a) { a = []; reservedByWt.set(k, a); } return a; };
  const bumpActive = (wt: string) => { const k = realOr(wt); activeCountByWt.set(k, (activeCountByWt.get(k) ?? 0) + 1); };
  for (const r of listImmediateReservations(repoRoot)) { ensureScopes(r.worktree).push(r.scopes); bumpActive(r.worktree); }
  for (const t of allRepoTasks) {
    if (t.status === "completed") ensureSet(t.worktree).add(t.slug.toLowerCase());
    else if (t.status === "dispatched") { ensureScopes(t.worktree).push(t.scopes); bumpActive(t.worktree); }
  }
  for (const l of allRepoLeases) {
    if (l.status === "completed") ensureSet(l.worktree).add(l.slug.toLowerCase());
    else if (l.status === "running") { ensureScopes(l.worktree).push(l.scopes); bumpActive(l.worktree); }
  }
  const remaining = allRepoTasks.filter((t) => t.status === "queued" && (!normOnly || realOr(t.worktree) === normOnly));
  const metricsByWt = new Map<string, Record<string, DagMetric>>();
  const grouped = new Map<string, QueuedWaveTask[]>();
  for (const t of remaining) {
    const k = realOr(t.worktree);
    const list = grouped.get(k) ?? [];
    list.push(t);
    grouped.set(k, list);
  }
  for (const [wtKey, list] of grouped) metricsByWt.set(wtKey, computeDagMetrics(list).metrics);

  const picked: QueuedWaveTask[] = [];
  while (picked.length < availableSlots && remaining.length > 0) {
    const ready = remaining.filter((task) => {
      const wtKey = realOr(task.worktree);
      const doneIds = ensureSet(wtKey);
      if ((task.dependsOn || []).some((d) => !doneIds.has(d.toLowerCase()))) return false;
      return !ensureScopes(wtKey).some((rs) => leaseScopesOverlap(task.scopes, rs).length > 0);
    });
    if (ready.length === 0) break;
    ready.sort((a, b) => {
      const wa = realOr(a.worktree); const wb = realOr(b.worktree);
      const fair = ((activeCountByWt.get(wa) ?? 0) === 0 ? 0 : 1) - ((activeCountByWt.get(wb) ?? 0) === 0 ? 0 : 1);
      if (fair !== 0) return fair;
      const ma = metricsByWt.get(wa)?.[a.slug] ?? { criticalPathDepth: 1, downstreamCount: 0, priority: 100 };
      const mb = metricsByWt.get(wb)?.[b.slug] ?? { criticalPathDepth: 1, downstreamCount: 0, priority: 100 };
      return (mb.criticalPathDepth - ma.criticalPathDepth) || (mb.downstreamCount - ma.downstreamCount) || (b.scopes.length - a.scopes.length) || (a.enqueuedAt - b.enqueuedAt);
    });
    const task = ready[0];
    remaining.splice(remaining.indexOf(task), 1);
    // Synchronously reserve before any async create call to prevent duplicate dispatch under concurrent completions.
    const claimed = store.updateQueuedTask(task.key, { status: "dispatched", dispatchedAt: Date.now() });
    if (!claimed) continue;
    picked.push(claimed);
    ensureScopes(claimed.worktree).push(claimed.scopes);
    bumpActive(claimed.worktree);
  }
  return picked;
}

export const activeReaderBatchLaunches = new Set<string>();
export const deferredReaderSettles = new Map<string, () => Promise<boolean>>();
export async function removeReconSnapshot(sourceRoot: string, snapDir: string, opts?: { paseo?: PaseoApi; workspaceId?: string | null }): Promise<boolean> {
  const target = realOr(snapDir);
  const tmpRoots = [...new Set([os.tmpdir(), "/tmp", "/private/tmp"].map((p) => realOr(p).replace(/\/+$/, "")))];
  if (!tmpRoots.some((t) => target === t || target.startsWith(`${t}/`)) || !path.basename(target).startsWith("paseo-recon-")) return false;
  await archiveWorkspaceSafe(opts?.paseo, opts?.workspaceId);
  try {
    const branch = inspectWorktreeFast(target)?.branch;
    await execCommand("git", ["worktree", "remove", ...(branch ? [] : ["--force"]), target], { cwd: sourceRoot, timeout: 10_000 });
    return true;
  } catch { try { fs.rmSync(target, { recursive: true, force: true }); await execCommand("git", ["worktree", "prune"], { cwd: sourceRoot, timeout: 5_000 }); return true; } catch { return false; } }
}

export async function createReconSnapshot(wt: WorktreeInspection, batchId: string): Promise<{ snapDir: string; snapGitDir: string; reconSha: string; reconBranch: string } | null> {
  const reconSha = await execCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: wt.wtRoot, timeout: 5_000 }).then((r) => r.stdout.trim()).catch(() => "");
  if (!reconSha) return null;
  const snapDir = path.join(os.tmpdir(), `paseo-recon-${crypto.randomBytes(3).toString("hex")}`);
  try {
    await execCommand("git", ["worktree", "add", "--detach", snapDir, "HEAD"], { cwd: wt.wtRoot, timeout: 20_000 });
    const snap = inspectWorktreeFast(snapDir);
    if (!snap?.gitDir) { await removeReconSnapshot(wt.wtRoot, snapDir); return null; }
    const reconBranch = wt.branch || "HEAD";
    fs.writeFileSync(path.join(snap.gitDir, "paseo-task-guard.json"), `${JSON.stringify({ version: 1, taskId: `recon:${batchId}`, role: "chanpin", readOnly: true, reconBranch, reconSha, createdAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
    return { snapDir: realOr(snapDir), snapGitDir: snap.gitDir, reconSha, reconBranch };
  } catch { await removeReconSnapshot(wt.wtRoot, snapDir); return null; }
}

export async function captureDirtyBaseline(wtRoot: string): Promise<{ dirty: string[]; hashes: Record<string, string | null> }> {
  const dirty: string[] = []; const hashes: Record<string, string | null> = {};
  try {
    const { stdout } = await execCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: wtRoot, timeout: 5_000 });
    for (const line of filterDirtyPorcelainText(stdout).realDirtyLines) {
      let rel = line.slice(3).trim();
      if (rel.includes(" -> ")) rel = rel.split(" -> ").at(-1)!.trim();
      if (rel.startsWith('"') && rel.endsWith('"') && rel.length >= 2) rel = rel.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      rel = rel.replace(/\\/g, "/"); if (!rel) continue;
      dirty.push(rel);
      try { const abs = path.join(wtRoot, rel); const st = fs.lstatSync(abs); hashes[rel] = st.isFile() ? crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex") : (st.isSymbolicLink() ? `symlink:${fs.readlinkSync(abs)}` : null); } catch { hashes[rel] = null; }
    }
  } catch {}
  return { dirty: [...new Set(dirty)].sort(), hashes };
}

async function prepareWorkerSession(opts: { paseo: PaseoApi; role: string; slug: string; wtRoot: string; primaryRoot?: string; readOnly?: boolean; isolatedMode?: boolean; ws?: Awaited<ReturnType<PaseoApi["workspaces"]["open"]>> | null; preferDifferentFrom?: readonly string[]; preselectedProvider?: ProviderSelection | null }): Promise<{ ok: true; pair: string; modeId?: string; thinkingOptionId?: string; ws: Awaited<ReturnType<PaseoApi["workspaces"]["open"]>> } | { ok: false; stage: string; error: string }> {
  let selected = opts.preselectedProvider;
  if (selected === undefined) {
    try { selected = await selectProviderPair({ paseo: opts.paseo, role: opts.role, fallbackPair: "claude/flash", preferDifferentFrom: opts.preferDifferentFrom }); }
    catch (err) { return { ok: false, stage: "provider-unavailable", error: `Provider selection failed for \`${opts.role}\`: ${err instanceof Error ? err.message : String(err)}` }; }
  }
  if (!selected) return { ok: false, stage: "provider-unavailable", error: `No healthy provider available for role \`${opts.role}\` (all candidates cooling down, unavailable, or quota-exhausted).` };
  const prof = resolveProfileForRole(opts.role);
  const modeBase = selected.modeId ?? prof?.modeId;
  const modeId = opts.isolatedMode ? resolveIsolatedReconMode(selected.pair, modeBase) : opts.readOnly ? resolveReadOnlyModeForProvider(selected.pair, modeBase) : modeBase;
  try { return { ok: true, pair: selected.pair, modeId, thinkingOptionId: selected.thinkingOptionId ?? prof?.thinkingOptionId, ws: opts.ws ?? await openOrCreateWorktreeWorkspace(opts.paseo, { wtRoot: opts.wtRoot, primaryRoot: opts.primaryRoot || inspectWorktreeFast(opts.wtRoot)?.primaryRoot || opts.wtRoot }) }; }
  catch (err) { return { ok: false, stage: "workspace-open", error: `Failed to open workspace for \`${opts.slug}\`: ${err instanceof Error ? err.message : String(err)}` }; }
}

export async function dispatchLeasedWorker(opts: {
  store: ControlStateStore; paseo: PaseoApi; parentAgentId: string; wt: WorktreeInspection; bound: ReturnType<typeof readBoundChange>;
  item: { slug: string; goal: string; scopes: string[]; role: "gongbu" | "gaogong" | "jiangzuo" | "ceshi"; verify?: string[]; change: string | null; task?: string | null; dependsOn?: string[] };
  enqueuedAt: number; queueKey?: string; precomputedBaseline?: { dirty: string[]; hashes: Record<string, string | null> }; preferDifferentFrom?: readonly string[]; preselectedProvider?: ProviderSelection | null;
}): Promise<Record<string, unknown> & { ok: boolean; error?: string }> {
  const { store, paseo, parentAgentId, wt, bound, item, enqueuedAt, queueKey } = opts;
  const branch = wt.branch || "HEAD";
  const baseline = opts.precomputedBaseline ?? await captureDirtyBaseline(wt.wtRoot);
  const prep = await prepareWorkerSession({ paseo, role: item.role, slug: item.slug, wtRoot: wt.wtRoot, primaryRoot: wt.primaryRoot, preferDifferentFrom: opts.preferDifferentFrom, preselectedProvider: opts.preselectedProvider });
  if (!prep.ok) { if (queueKey) store.updateQueuedTask(queueKey, { status: "failed" }); return prep; }
  const { pair, modeId, thinkingOptionId, ws } = prep;
  const prompt = [
    `# Same-Worktree File-Lease Task: ${item.slug}`, "", "## Goal", item.goal, "", "## File Lease Rules (ADR-0019/0021)",
    `- Worktree: \`${wt.wtRoot}\` (branch: \`${branch}\`)`, `- Leased Write scope (ONLY edit these files): ${item.scopes.join(", ")}`,
    "- **Do NOT run `git commit`, `git reset`, `git rebase`, `git checkout --`, `git clean`, or `git restore`.**",
    "- Concurrent sibling workers may share this worktree on disjoint leases. Report changed files + test output; the parent integrates and commits.",
    ...(item.change ? [`- OpenSpec change: \`${item.change}\`${item.task ? ` (task \`${item.task}\`)` : ""}`] : []),
    ...(item.verify?.length ? [`- Verify commands:\n${item.verify.map((v) => `  - \`${v}\``).join("\n")}`] : []),
  ].join("\n");
  let created: { id: string; workspaceId?: string | null };
  try {
    created = await ws.agents.create({
      config: { provider: pair, ...(modeId ? { modeId } : {}), ...(thinkingOptionId ? { thinkingOptionId } : {}) },
      parent: parentAgentId, title: `[Lease] ${item.role} ${item.slug}`.slice(0, 60), prompt,
      labels: { "pipeline.role": item.role, "pipeline.lease": item.scopes.join(","), "pipeline.lease-slug": item.slug, ...(item.change ? { "openspec.change": item.change } : {}), ...(item.task ? { "openspec.task": item.task } : {}) },
      metadata: { "pipeline.control": { via: "wave_dispatch", managed: true, leaseSlug: item.slug, role: item.role, access: "writer", isOrchestrator: false, parentAgentId, providerPair: pair, repoRoot: wt.primaryRoot, wtRoot: wt.wtRoot, branch, writeScope: item.scopes } },
    });
  } catch (err) {
    if (queueKey) store.updateQueuedTask(queueKey, { status: "failed" });
    return { ok: false, stage: "agent-create", error: `Failed to create leased worker for \`${item.slug}\`: ${err instanceof Error ? err.message : String(err)}` };
  }
  const now = Date.now(); const queueWaitMs = Math.max(0, now - enqueuedAt);
  const guardPath = writeAgentGuardFile(wt.gitDir, created.id, { taskId: `lease:${item.slug}`, role: item.role, ...(item.change ? { change: item.change } : {}), sharedWorktree: true, scopes: item.scopes, immutablePaths: item.role !== "ceshi" && bound?.immutableTests ? [...bound.immutableTests] : [] });
  const key = store.leaseKey(wt.wtRoot, created.id);
  store.upsertLease({ key, slug: item.slug, repoRoot: wt.primaryRoot, worktree: wt.wtRoot, gitDir: wt.gitDir, branch, role: item.role, agentId: created.id, parentAgentId, scopes: item.scopes, baselineHashes: baseline.hashes, baselineDirty: baseline.dirty, status: "running", createdAt: now, updatedAt: now });
  if (queueKey) store.updateQueuedTask(queueKey, { status: "dispatched", dispatchedAt: now, queueWaitMs, agentId: created.id });
  emitTelemetry({ event: "tool_guard", action: "allow", reasonCode: "same_worktree_lease_admitted", dispatchMode: queueKey ? "queued_dag" : "direct_lease", delegated: true, queueWaitMs, cwd: wt.wtRoot, scopeCount: item.scopes.length, activeLeases: store.listLeases(wt.wtRoot, false).length });
  return { ok: true, leaseKey: key, slug: item.slug, role: item.role, branch, worktree: wt.wtRoot, agentId: created.id, provider: pair, scopes: item.scopes, guardPath, change: item.change, queueWaitMs };
}

export async function dispatchReadOnlyWorker(opts: {
  store: ControlStateStore; paseo: PaseoApi; parentAgentId: string; wt: WorktreeInspection;
  item: { slug: string; goal: string; verify?: string[]; change: string | null; task?: string | null }; batchId: string;
  snapshotDir?: string; snapshotWorkspaceId?: string | null; isolatedMode?: boolean;
  baseline?: { dirty: string[]; hashes: Record<string, string | null> };
}): Promise<Record<string, unknown> & { ok: boolean; error?: string }> {
  const { store, paseo, parentAgentId, wt, item, batchId } = opts;
  const branch = wt.branch || "HEAD";
  const isolated = Boolean(opts.isolatedMode && opts.snapshotDir);
  const runRoot = isolated ? opts.snapshotDir! : wt.wtRoot;
  let snapWs: Awaited<ReturnType<PaseoApi["workspaces"]["open"]>> | null = null;
  if (isolated) {
    if (opts.snapshotWorkspaceId) try {
      const ref = (paseo?.workspaces as { ref?: (id: string) => unknown })?.ref;
      const handle = typeof ref === "function" ? await ref.call(paseo.workspaces, opts.snapshotWorkspaceId) : null;
      if (handle && (handle as { agents?: { create?: unknown } }).agents?.create) snapWs = handle as Awaited<ReturnType<PaseoApi["workspaces"]["open"]>>;
    } catch {}
    if (!snapWs) try { snapWs = await openOrCreateWorktreeWorkspace(paseo, { wtRoot: runRoot, primaryRoot: wt.primaryRoot, title: `[Recon] ${branch}`, background: true }); } catch {}
    if (!snapWs) return { ok: false, stage: "workspace-open", error: `Failed to open recon snapshot workspace for \`${runRoot}\`.` };
  }
  const prep = await prepareWorkerSession({ paseo, role: "chanpin", slug: item.slug, wtRoot: runRoot, primaryRoot: wt.primaryRoot, readOnly: true, isolatedMode: isolated, ws: snapWs });
  if (!prep.ok) return prep;
  const { pair, modeId, thinkingOptionId, ws } = prep;
  const prompt = [
    `# Read-Only Recon Task: ${item.slug}`, "", "## Goal", item.goal, "", "## Read-Only Rules",
    `- Worktree: \`${runRoot}\` (branch: \`${branch}\`)`, "- Strictly read-only: do NOT edit, create, delete, or commit files.",
    "- Prefer native read/search tools (read_file/Read/Grep/Glob) over multi-line cat or shell loops.",
    "- Return concise findings with exact `path:line` evidence for the parent coordinator.",
    ...(item.change ? [`- OpenSpec change: \`${item.change}\`${item.task ? ` (task \`${item.task}\`)` : ""}`] : []),
  ].join("\n");
  let created: { id: string; workspaceId?: string | null };
  try {
    created = await ws.agents.create({
      config: { provider: pair, ...(modeId ? { modeId } : {}), ...(thinkingOptionId ? { thinkingOptionId } : {}) },
      parent: parentAgentId, title: `[Recon] chanpin ${item.slug}`.slice(0, 60), prompt,
      labels: { "pipeline.role": "chanpin", "pipeline.reader-slug": item.slug, "pipeline.reader-batch": batchId, ...(item.change ? { "openspec.change": item.change } : {}), ...(item.task ? { "openspec.task": item.task } : {}) },
      metadata: { "pipeline.control": { via: "wave_dispatch", managed: true, readerSlug: item.slug, readerBatchId: batchId, role: "chanpin", access: "reader", isOrchestrator: false, parentAgentId, providerPair: pair, repoRoot: wt.primaryRoot, wtRoot: runRoot, branch, writeScope: [] } },
    });
  } catch (err) {
    return { ok: false, stage: "agent-create", error: `Failed to create read-only chanpin agent for \`${item.slug}\`: ${err instanceof Error ? err.message : String(err)}` };
  }
  const now = Date.now();
  const snapWsId = opts.snapshotWorkspaceId ?? ws.id ?? null;
  store.upsertAgent({
    agentId: created.id, parentAgentId, workspaceId: created.workspaceId ?? snapWsId, cwd: runRoot, repoRoot: wt.primaryRoot, wtRoot: runRoot, branch, role: "chanpin", access: "reader", isOrchestrator: false, managed: true, providerPair: pair,
    title: `[Recon] chanpin ${item.slug}`.slice(0, 60), writeScope: [], readerBatchId: batchId, readerSlug: item.slug, startedAt: now, lastActivityAt: now, inTurn: true, stallHandled: false,
    ...(isolated ? { readerSnapshotWorktree: runRoot, readerSnapshotWorkspaceId: snapWsId, readerSourceWorktree: wt.wtRoot } : {}),
    ...(opts.baseline ? { readerBaselineHashes: opts.baseline.hashes, readerBaselineDirty: opts.baseline.dirty } : {}),
  });
  emitTelemetry({ event: "wave_dispatch", action: "allow", reasonCode: "readonly_reader_admitted", dispatchMode: "parallel_reader", delegated: true, cwd: wt.wtRoot, role: "chanpin", slug: item.slug });
  return { ok: true, slug: item.slug, role: "chanpin", access: "reader", batchId, branch, worktree: runRoot, agentId: created.id, provider: pair, modeId, scopes: [], snapshotMode: isolated ? "isolated" : "shared", ...(isolated ? { snapshotDir: runRoot, snapshotWorkspaceId: snapWsId } : {}) };
}
