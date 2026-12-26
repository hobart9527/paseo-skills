import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineAgentTool, execCommand, type AgentToolDefinition, type PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  REVIEW_BUDGET_CONVERGED_HARD_CAP, TASK_BRANCH_RE, canAllowNextReviewRound, countActiveBlockedReviews,
  getActiveBlockedReviewState, emitTelemetry, filterDirtyPorcelainText, inspectWorktreeFast, isProviderCoolingDown,
  isReviewSatisfiedAtSha, leaseScopesOverlap, listPassReviewShas, maxConcurrentWriters, normalizeLeaseScope,
  profilePair, readBoundChange, readChangeWorkflow, readJsonObject, readProviderHealth, readSharedAgentActiveWorktree,
  readTasksSummary, readIncrementalVerifyReceipt, readVerifyReceipt, realOr, resolvePipelineHome,
  resolveProfileForRole, resolveProviderPair, runPipelineJson, writeAgentGuardFile, writeChangeWorkflow,
} from "./config";
import {
  activeReaderBatchLaunches, archiveWorkspaceSafe, assessWaveOverload, captureDirtyBaseline, cascadeBlockDependents, classifyOrchestrationRoute,
  createReconSnapshot, dispatchLeasedWorker, dispatchReadOnlyWorker, getWarmReviewer, isConstrainedModuleGlob, isProviderHealthyForReuse,
  isWaveConcurrentReady, listImmediateReservations, openOrCreateWorktreeWorkspace, pickReadyQueuedTasksForRepo, providerFamily, releaseImmediateLease,
  removeReconSnapshot, reserveImmediateLease, selectProviderPair, validateWaveDag, type DagMetric, type ProviderSelection,
} from "./scheduler";
import { maybeWakeReaderBatchComplete } from "./watchdog";
import type { ControlStateStore } from "./state";

const DEFAULT_BRANCHES = new Set(["main", "master"]);
const failTool = (text: string, structuredContent?: Record<string, unknown>) =>
  ({ isError: true as const, text, ...(structuredContent ? { structuredContent } : {}) });
const gitOut = async (cwd: string, args: string[], timeout = 5_000): Promise<string> =>
  (await execCommand("git", args, { cwd, timeout })).stdout.trim();
const isAncestor = async (cwd: string, anc: string, desc: string): Promise<boolean> => {
  try { await execCommand("git", ["merge-base", "--is-ancestor", anc, desc], { cwd, timeout: 5_000 }); return true; }
  catch { return false; }
};
const activeReviewError = (branch: string, r: { agentId: string | null; sha: string; reviewWorktree: string }) =>
  failTool(`A review is already running for \`${branch}\` @ \`${r.sha.slice(0, 7)}\` (agentId=${r.agentId ?? "unknown"}). Wait for it to finish or cancel it before retrying slice_review.`, { ok: false, stage: "review-in-progress", agentId: r.agentId, sha: r.sha, reviewWorktree: r.reviewWorktree });

async function releaseSnapshotWorktree(sourceRoot: string, reviewWorktree: string, opts?: { paseo?: Parameters<typeof archiveWorkspaceSafe>[0]; workspaceId?: string | null }): Promise<boolean> {
  await archiveWorkspaceSafe(opts?.paseo, opts?.workspaceId);
  try { await execCommand("git", ["worktree", "remove", reviewWorktree], { cwd: sourceRoot, timeout: 10_000 }); return true; } catch { return false; }
}

async function findWorktreeForBranch(repoRoot: string, branch: string): Promise<string | null> {
  try {
    const { stdout } = await execCommand("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot, timeout: 5_000 });
    let curPath: string | null = null;
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith("worktree ")) curPath = line.slice(9).trim();
      else if (line === `branch refs/heads/${branch}` && curPath) return curPath;
      else if (!line.trim()) curPath = null;
    }
  } catch {}
  return null;
}

async function resolveDefaultBaseBranch(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execCommand("git", ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], {
      cwd: repoRoot,
      timeout: 5_000,
    });
    const ref = stdout.trim().replace(/^origin\//, "");
    if (ref) return ref;
  } catch {}
  for (const candidate of ["main", "master"]) {
    try {
      await execCommand("git", ["rev-parse", "--verify", "--quiet", `${candidate}^{commit}`], {
        cwd: repoRoot,
        timeout: 5_000,
      });
      return candidate;
    } catch {}
  }
  return null;
}

const isTestFilePath = (rel: string): boolean =>
  /(?:^|\/)(?:test|tests|__tests__|spec|e2e|fixtures?|testdata|__snapshots__)(?:\/|$)/i.test(rel) ||
  /(?:^|\/)test_[^/]*\.py$/i.test(rel) ||
  /(?:\.|_)(?:test|spec|e2e)\.[^.]+$/i.test(rel);

async function collectImplementerPairs(
  store: ControlStateStore,
  repoRoot: string,
  wtRoot: string,
  branchName: string,
  baseRef: string | null,
  caller: PluginHookAgent,
): Promise<string[]> {
  const excluded = new Set<string>();
  const addPair = (pair: string | null | undefined) => {
    if (pair && pair.trim()) excluded.add(pair.trim());
  };

  for (const lease of store.listLeases(wtRoot, true)) {
    if (lease.branch !== branchName) continue;
    addPair(profilePair(resolveProfileForRole(lease.role)));
    addPair(store.getAgent(lease.agentId)?.providerPair);
  }

  for (const tracked of store.listActiveAgents(repoRoot)) {
    if (tracked.branch === branchName || (tracked.branch && TASK_BRANCH_RE.test(tracked.branch))) {
      // Include direct-worktree writers AND shangshu when operating directly on the branch (ADR-0019).
      if (tracked.access === "writer" || (!DEFAULT_BRANCHES.has(branchName) && tracked.isOrchestrator && tracked.wtRoot && realOr(tracked.wtRoot) === realOr(wtRoot))) {
        addPair(tracked.providerPair);
      }
    }
  }

  const callerTracked = store.getAgent(caller.id);
  const callerWt = caller.cwd ? inspectWorktreeFast(caller.cwd) : null;
  const callerBranch = callerTracked?.branch ?? callerWt?.branch ?? null;
  if (callerBranch === branchName && !DEFAULT_BRANCHES.has(branchName)) {
    if (callerTracked?.access === "writer" || callerTracked?.isOrchestrator) {
      addPair(callerTracked?.providerPair);
      if (caller.provider) {
        const model = (caller as { model?: string }).model;
        addPair(resolveProviderPair(caller.provider, model, callerTracked?.role));
      }
    }
  }

  if (baseRef) {
    try {
      const { stdout } = await execCommand("git", ["log", "--format=%(trailers:key=Pipeline-Role,valueonly=true)", `${baseRef}..HEAD`], {
        cwd: wtRoot,
        timeout: 5_000,
      });
      for (const line of stdout.split(/\r?\n/)) {
        const role = line.trim().toLowerCase();
        if (role) addPair(profilePair(resolveProfileForRole(role)));
      }
    } catch {}
  }

  return [...excluded];
}

export function createPipelineTools(store: ControlStateStore): AgentToolDefinition[] {
  const inFlightReviews = new Set<string>();

  const validateLeaseScopePaths = (
    wtRoot: string,
    bound: ReturnType<typeof readBoundChange>,
    rawScope: string[],
    opts: { slug: string; role: "gongbu" | "gaogong" | "jiangzuo" | "ceshi"; effectiveChange: string | null; toolName: string; fieldLabel?: string },
  ): { ok: true; scopes: string[] } | { ok: false; res: { isError: true; text: string; structuredContent?: Record<string, unknown> } } => {
    const field = opts.fieldLabel || "scope";
    const scopes = normalizeLeaseScope(rawScope);
    if (!scopes.length) return { ok: false, res: { isError: true, text: `${opts.toolName} requires valid relative file paths or constrained module globs in ${field} for \`${opts.slug}\`.` } };
    if (rawScope.some((raw) => raw.trim().endsWith("/"))) {
      return { ok: false, res: { isError: true, text: `${opts.toolName} requires explicit file paths or constrained module globs (no trailing '/').` } };
    }
    for (const s of scopes) {
      if (s.startsWith("..") || path.isAbsolute(s)) {
        return { ok: false, res: { isError: true, text: `Invalid lease scope path (must stay inside worktree): ${s}` } };
      }
      const globCheck = isConstrainedModuleGlob(s);
      if (!globCheck.ok) {
        return { ok: false, res: { isError: true, text: globCheck.reason!, structuredContent: { ok: false, stage: "validate", reasonCode: "OVERBROAD_GLOB_SCOPE", scope: s } } };
      }
      if (!s.includes("*") && !s.includes("?")) {
        try {
          if (fs.existsSync(path.join(wtRoot, s)) && fs.statSync(path.join(wtRoot, s)).isDirectory()) {
            return { ok: false, res: { isError: true, text: `${opts.toolName} requires explicit file paths or constrained module globs, not directory: ${s}` } };
          }
        } catch {}
      }
    }
    if (opts.role === "ceshi") {
      const nonTest = scopes.filter((s) => !isTestFilePath(s));
      if (nonTest.length > 0) return { ok: false, res: { isError: true, text: `ceshi lease may only scope test files; rejected: ${nonTest.join(", ")}` } };
    }
    if (opts.role !== "ceshi" && bound?.mode === "openspec" && Array.isArray(bound.immutableTests) && bound.immutableTests.length > 0) {
      const overlapImm = leaseScopesOverlap(scopes, bound.immutableTests);
      if (overlapImm.length > 0) {
        return { ok: false, res: { isError: true, text: `IMMUTABLE_TEST_IN_SCOPE: ${field} overlaps locked immutable Red test(s): ${overlapImm.join(", ")}.`, structuredContent: { ok: false, reasonCode: "IMMUTABLE_TEST_IN_SCOPE", overlap: overlapImm } } };
      }
    }
    if (opts.effectiveChange) {
      const frozenDir = `openspec/changes/${opts.effectiveChange}`;
      const overlapFrozen = leaseScopesOverlap(scopes, [frozenDir]);
      if (overlapFrozen.length > 0) return { ok: false, res: { isError: true, text: `FROZEN_CONTRACT_IN_SCOPE: ${field} overlaps frozen OpenSpec change directory \`${frozenDir}\` (${overlapFrozen.join(", ")}). Edit contracts in the coordinator before dispatching workers.`, structuredContent: { ok: false, stage: "validate", reasonCode: "FROZEN_CONTRACT_IN_SCOPE", overlap: overlapFrozen } } };
    }
    return { ok: true, scopes };
  };

  const changeStartTool = defineAgentTool({
    name: "change_start",
    title: "Start Direct-Worktree Change (ADR-0019 Step 1)",
    description:
      "Primary Step 1 entry point (ADR-0019): atomically creates a clean feat/<slug> linked worktree from the default branch (blocks accidental stacking on unmerged fix/* branches), hydrates node_modules, scaffolds/binds the contract (size='lite' -> bind-change --none; size='spec' -> prepare-author --scaffold), opens its Paseo workspace, and pins activeWorktree on the caller session.",
    input: z.strictObject({
      slug: z.string().min(1).max(48).describe("Short kebab-case feature/change identifier"),
      goal: z.string().min(1).describe("One-sentence user-visible outcome for this Change"),
      size: z.enum(["lite", "spec"]).optional().describe("lite: <=5 files / bugfix (auto bind-change --none); spec: multi-module / behavior change (prepare-author scaffold)"),
      change: z.string().optional().describe("Optional OpenSpec change name (defaults to slug)"),
      base: z.string().optional().describe("Base branch (defaults to repo default branch main/master)"),
      continuous: z.boolean().optional().describe("Set true for intermediate Changes in a user-authorized continuous multi-Change plan; final machine PASS returns auto_ship_local_and_continue instead of pausing for delivery confirmation"),
      allowNonDefaultBase: z.boolean().optional().describe("Set true only when intentionally stacking on a non-default branch"),
      path: z.string().optional().describe("Optional explicit worktree path"),
      cwd: z.string().optional().describe("Repository directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent, paseo, signal }) {
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      if (!wt) return { isError: true, text: `Not a git repository: ${targetCwd}` };
      const primaryRoot = realOr(wt.primaryRoot);
      const defBranch = (await resolveDefaultBaseBranch(primaryRoot)) || "main";
      const baseBranch = input.base || defBranch;
      if (baseBranch !== defBranch && !input.allowNonDefaultBase) return failTool(`Refusing to branch feat/${input.slug} off non-default branch "${baseBranch}" without allowNonDefaultBase: true (default: "${defBranch}").`, { ok: false, stage: "validate", defaultBranch: defBranch, requestedBase: baseBranch });
      const cleanSlug = input.slug.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!cleanSlug) return failTool(`Invalid slug: ${input.slug}`);
      const size = input.size || "spec";
      const changeName = (input.change || cleanSlug).trim();
      if (size !== "lite" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(changeName)) return failTool(`Invalid change name "${input.change}": must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ (no spaces or path separators).`, { ok: false, stage: "validate", change: input.change ?? null });
      const branch = `feat/${cleanSlug}`;
      const existingWtPath = await findWorktreeForBranch(primaryRoot, branch);
      const targetWt = existingWtPath ? realOr(existingWtPath) : path.resolve(input.path || path.join(path.dirname(primaryRoot), `${path.basename(primaryRoot)}-wt-${cleanSlug}`));
      if (!existingWtPath) {
        try { await execCommand("git", ["worktree", "add", "-q", "-b", branch, targetWt, baseBranch], { cwd: primaryRoot, timeout: 15_000 }); }
        catch (err) { return failTool(`git worktree add failed for ${branch}: ${err instanceof Error ? err.message : String(err)}`, { ok: false, stage: "worktree" }); }
      }
      const realWt = realOr(targetWt);
      const realWtInfo = inspectWorktreeFast(realWt);
      const hydrateRes = await runPipelineJson(["hydrate", realWt, "--json"], { cwd: realWt, timeout: 120_000, signal });
      let contractInfo: Record<string, unknown>;
      if (size === "lite") {
        const bindRes = await runPipelineJson(["bind-change", "--none", input.goal, "--cwd", realWt, "--json"], { cwd: realWt, timeout: 30_000, signal });
        contractInfo = { mode: "none", ok: bindRes.status === 0, reason: input.goal };
      } else {
        const prepRes = await runPipelineJson(["prepare-author", `openspec/changes/${changeName}`, "--repo", realWt, "--schema", "paseo-tier2", "--scaffold", "--json"], { cwd: realWt, timeout: 60_000, signal });
        const existingBinding = realWtInfo?.gitDir ? readBoundChange(realWtInfo.gitDir) : null;
        // Only an already-validated binding for this exact change skips pending init.
        const existingBound = Boolean(existingBinding && existingBinding.mode === "openspec" && existingBinding.change === changeName && existingBinding.pendingSpec !== true && existingBinding.specFrozen === true);
        let pendingEstablished = existingBound;
        if (!existingBound) {
          const bindRes = await runPipelineJson(["bind-change", changeName, "--pending", "--cwd", realWt, "--json"], { cwd: realWt, timeout: 30_000, signal });
          const persisted = realWtInfo?.gitDir ? readBoundChange(realWtInfo.gitDir) : null;
          pendingEstablished = Boolean(bindRes.status === 0 && persisted && persisted.mode === "openspec" && persisted.change === changeName && persisted.pendingSpec === true);
          if (!pendingEstablished) return failTool(`Failed to establish pendingSpec contract lock for "${changeName}" (bind-change --pending exited ${bindRes.status}). Refusing to report an unlocked worktree.`, { ok: false, stage: "bind", change: changeName, bindStatus: bindRes.status, worktree: realWt });
        }
        contractInfo = {
          mode: "openspec", change: changeName, pendingSpec: !existingBound ? pendingEstablished : false, ok: prepRes.status === 0,
          baselineFactsPath: prepRes.data?.baselineFactsPath ?? null,
          nextStep: `Fill ## Verified Code Facts in openspec/changes/${changeName}/baseline-facts.md, edit specs/tasks if needed, then run \`pipeline-run.mjs bind-change ${changeName} --cwd ${JSON.stringify(realWt)}\`. Non-openspec edits are locked until bind-change passes.`,
        };
      }
      if (input.continuous !== undefined && realWtInfo?.gitDir) {
        writeChangeWorkflow(realWtInfo.gitDir, { continuous: input.continuous });
      }
      let workspaceId: string | null = null;
      try { workspaceId = (await openOrCreateWorktreeWorkspace(paseo, { wtRoot: realWt, primaryRoot, title: branch, background: false })).id; } catch {}

      const startedSet = new Set(store.getAgent(agent.id)?.changesStartedBranches ?? []);
      startedSet.add(branch);
      const changesStartedBranches = [...startedSet];
      const sessionChangesCount = changesStartedBranches.length;
      const sessionHygieneWarning = sessionChangesCount >= 2
        ? `Session hygiene warning: this orchestrator session has now started ${sessionChangesCount} distinct feature branches (${changesStartedBranches.join(", ")}). Reset/start a fresh session between independent Changes to avoid context snowballing.`
        : undefined;
      store.touchAgent(agent.id, { activeWorktree: realWt, activeWorktreeUpdatedAt: Date.now(), hasLocalEdits: false, changesStartedBranches });
      const routing = classifyOrchestrationRoute(size === "lite" ? 3 : 4);
      const continuous = Boolean(input.continuous);
      emitTelemetry({ event: "change_start", verdict: size, ok: true, branch, base: baseBranch, continuous, dispatchMode: routing.mode, sessionChangesCount, cwd: realWt });

      return {
        text: `Started Change \`${branch}\` (base \`${baseBranch}\`) at \`${realWt}\` [${size}]${continuous ? " [continuous]" : ""}${hydrateRes.data?.ok ? " (hydrated)" : ""} [route: ${routing.mode}].${size === "spec" ? ` Next: ${String(contractInfo.nextStep)}` : " Bound as Tier 2-Lite; ready to build and verify."}${sessionHygieneWarning ? `\n\n⚠️ ${sessionHygieneWarning}` : ""}`,
        structuredContent: { ok: true, branch, base: baseBranch, worktree: realWt, workspaceId, size, continuous, routing, hydrated: hydrateRes.data ?? null, contract: contractInfo, sessionChangesCount, ...(sessionHygieneWarning ? { sessionHygieneWarning } : {}) },
      };
    },
  });

  const LeaseTaskSchema = z.strictObject({
    slug: z.string().min(1).max(48).describe("Short kebab-case lease or recon identifier"),
    goal: z.string().min(1).describe("Concrete objective for the worker or read-only chanpin agent"),
    scope: z.array(z.string().min(1)).optional().describe("Explicit non-overlapping relative file paths or constrained module globs (e.g. src/components/modal/*, packages/web/src/foo/**; rejects *, **, src/**, and bare directories). Omit or pass [] for role='chanpin'."),
    role: z.enum(["gongbu", "gaogong", "jiangzuo", "ceshi", "chanpin"]).optional().describe("Worker role (default: gongbu; use chanpin for parallel read-only recon without writer slots or file leases)"),
    verify: z.array(z.string().min(1)).optional().describe("Targeted verification command(s) for the worker to run"),
    change: z.string().optional().describe("Optional bound OpenSpec change name"),
    task: z.string().optional().describe("Optional task ID inside the OpenSpec change"),
    dependsOn: z.array(z.string().min(1)).optional().describe("Optional prerequisite task slugs in this wave"),
    singleWriterReason: z.string().min(10).optional().describe("Explicit coupling rationale (>=10 chars) required only when intentionally dispatching a single writer across >=8 files or >=2 top-level packages/layers (e.g. packages/server + packages/web)"),
  });

  const waveDispatchTool = defineAgentTool({
    name: "wave_dispatch",
    title: "Dispatch Same-Worktree File-Lease Writer / DAG Wave (ADR-0019/0021)",
    description:
      "Primary scheduling primitive: dispatch one worker or a batch DAG wave directly into the current feat/* worktree with disjoint file leases (explicit files or constrained module globs like `src/components/modal/*` or `packages/web/src/foo/**`; bare directories and overly broad globs like `*`, `**`, `src/**` are rejected). Also supports parallel read-only `role: \"chanpin\"` recon tasks (omit/empty `scope`, zero writer slot/lease/guard usage, batch wake when finished). Queues writer tasks automatically behind maxConcurrentWriters or dependsOn prerequisites and drains ready tasks on slot release.",
    input: z.strictObject({
      slug: z.string().min(1).max(48).optional().describe("Short kebab-case lease or recon identifier (single-task mode)"),
      goal: z.string().min(1).optional().describe("Concrete objective for the leased worker or read-only chanpin agent (single-task mode)"),
      scope: z.array(z.string().min(1)).optional().describe("Explicit non-overlapping relative file paths or constrained module globs (e.g. src/components/modal/*, packages/web/src/foo/**). Omit or pass [] for role='chanpin'."),
      role: z.enum(["gongbu", "gaogong", "jiangzuo", "ceshi", "chanpin"]).optional().describe("Worker role (default: gongbu; use chanpin for read-only recon)"),
      verify: z.array(z.string().min(1)).optional().describe("Targeted verification command(s)"),
      change: z.string().optional().describe("Optional bound OpenSpec change name"),
      task: z.string().optional().describe("Optional task ID inside the OpenSpec change"),
      dependsOn: z.array(z.string().min(1)).optional().describe("Optional prerequisite task slugs"),
      singleWriterReason: z.string().min(10).optional().describe("Explicit coupling rationale (>=10 chars) required only when intentionally dispatching a single writer across >=8 files or >=2 top-level packages/layers (e.g. packages/server + packages/web)"),
      tasks: z.array(LeaseTaskSchema).min(1).optional().describe("Optional batch DAG tasks (writers and/or read-only chanpin) sharing this worktree"),
      fromTasks: z.boolean().optional().describe("Compile dispatchable wave tasks from bound tasks.md via plan-wave --json when tasks is omitted"),
      cwd: z.string().optional().describe("Target feature worktree directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent, paseo }) {
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      if (!wt) return { isError: true, text: `Not a git repository: ${targetCwd}` };

      let rawTasks = input.tasks?.length
        ? input.tasks
        : (input.slug && input.goal && (input.role === "chanpin" || input.scope?.length)
            ? [{ slug: input.slug, goal: input.goal, scope: input.scope, role: input.role, verify: input.verify, change: input.change, task: input.task, dependsOn: input.dependsOn, singleWriterReason: input.singleWriterReason }]
            : []);
      let fromTasksBatch = false;
      if (input.fromTasks === true && !input.tasks?.length && !input.slug) {
        const planRes = await runPipelineJson(["plan-wave", ...(input.change ? [input.change] : []), "--cwd", wt.wtRoot, "--json"], { cwd: wt.wtRoot, timeout: 15_000 });
        const planTasks = Array.isArray(planRes.data?.dispatchTasks) ? planRes.data.dispatchTasks : [];
        if (planRes.status !== 0 || !planRes.data?.ok || !planTasks.length) {
          const errMsg = (typeof planRes.data?.error === "string" && planRes.data.error) || planRes.stderr.trim() || "plan-wave returned no dispatchable tasks.";
          return failTool(`plan-wave failed: ${errMsg}`, { ok: false, stage: "plan-wave", code: planRes.status, data: planRes.data ?? null });
        }
        rawTasks = planTasks.map((t: Record<string, unknown>) => ({ ...t, ...(input.change && !t.change ? { change: input.change } : {}) })) as typeof rawTasks;
        fromTasksBatch = true;
      }
      if (!rawTasks.length) {
        return { isError: true, text: "wave_dispatch requires either { slug, goal, scope } (or role: 'chanpin' with omitted scope), { tasks: [...] }, or { fromTasks: true }." };
      }

      const bound = readBoundChange(wt.gitDir);
      const isBatch = Boolean(input.tasks?.length || fromTasksBatch);
      type ValidatedWriterTask = { slug: string; goal: string; scopes: string[]; role: "gongbu" | "gaogong" | "jiangzuo" | "ceshi"; verify?: string[]; change: string | null; task?: string; dependsOn: string[]; singleWriterReason?: string };
      type ValidatedReaderTask = { slug: string; goal: string; role: "chanpin"; verify?: string[]; change: string | null; task?: string };
      const validated: ValidatedWriterTask[] = [];
      const readerTasks: ValidatedReaderTask[] = [];
      for (const t of rawTasks) {
        const role = t.role || "gongbu";
        const effectiveChange = t.change || (bound?.mode === "openspec" ? bound.change : null);
        if (role === "chanpin") {
          readerTasks.push({ slug: t.slug, goal: t.goal, role: "chanpin", verify: t.verify, change: effectiveChange, task: t.task });
          continue;
        }
        const checked = validateLeaseScopePaths(wt.wtRoot, bound, t.scope ?? [], { slug: t.slug, role, effectiveChange, toolName: "wave_dispatch" });
        if (!checked.ok) return checked.res;
        validated.push({ slug: t.slug, goal: t.goal, scopes: checked.scopes, role, verify: t.verify, change: effectiveChange, task: t.task, dependsOn: t.dependsOn ?? [], singleWriterReason: t.singleWriterReason });
      }

      if (validated.length > 0 && (!wt.branch || DEFAULT_BRANCHES.has(wt.branch))) {
        return { isError: true, text: `wave_dispatch requires a non-default feature branch worktree (got ${wt.branch || "detached"}).` };
      }

      const doneSlugs = new Set([
        ...store.listQueuedTasks(wt.wtRoot, true).filter((q) => q.status === "completed").map((q) => q.slug),
        ...store.listLeases(wt.wtRoot, true).filter((l) => l.status === "completed").map((l) => l.slug),
      ]);
      const knownSlugs = new Set([
        ...doneSlugs,
        ...store.listLeases(wt.wtRoot, false).map((l) => l.slug),
        ...store.listQueuedTasks(wt.wtRoot, false).map((q) => q.slug),
      ]);
      let dagMetrics: Record<string, DagMetric> = {};
      if (validated.length > 0) {
        const dag = validateWaveDag(validated, knownSlugs);
        if (!dag.ok) return failTool(dag.error, { ok: false, stage: "validate-dag", reasonCode: dag.reasonCode });
        dagMetrics = dag.metrics;
        for (const item of validated) item.dependsOn = dag.normalizedDeps[item.slug] ?? item.dependsOn;
      }

      const overload = validated.length > 0
        ? assessWaveOverload(validated)
        : { overloaded: false, reasons: [] as string[], fileCount: 0, buckets: [] as string[] };
      const singleWriterReasonText = (validated[0]?.singleWriterReason || input.singleWriterReason || validated.find((t) => t.singleWriterReason)?.singleWriterReason || "").trim();
      if (overload.overloaded && singleWriterReasonText.length < 10) {
        const guidance = "Split into a multi-task Wave DAG via tasks: [...] (freeze shared contracts in Wave 0, then dispatch disjoint modules/packages concurrently in Wave 1 with dependsOn), OR pass singleWriterReason (>=10 chars) explaining tight coupling to proceed with a single writer.";
        emitTelemetry({ event: "wave_plan", verdict: "guidance_requested", taskCount: validated.length, concurrentReady: false, singleWriterOverload: true, crossLayer: overload.buckets.length >= 2, maxScopeCount: overload.fileCount, branch: wt.branch || "HEAD", cwd: wt.wtRoot });
        const targetSlug = overload.taskSlug || validated[0].slug;
        return failTool(`Single-writer overload guidance for \`${targetSlug}\` (${overload.reasons.join("; ")}). ${guidance}`, { ok: false, stage: "wave-plan-guidance", reasonCode: "SINGLE_WRITER_OVERLOAD_GUIDANCE", fileCount: overload.fileCount, buckets: overload.buckets, reasons: overload.reasons, guidance });
      }

      const dispatched: Array<Record<string, unknown>> = [];
      const queued: Array<Record<string, unknown>> = [];
      let readerMeta: { snapshotMode: string; worktree: string } | null = null;

      // Dispatch parallel read-only chanpin recon tasks immediately (no writer slots, no leases, no write guards).
      if (readerTasks.length > 0) {
        const batchId = `recon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        let clean = false;
        try { const st = await execCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: wt.wtRoot, timeout: 5_000 }); clean = filterDirtyPorcelainText(st.stdout).realDirtyLines.length === 0; } catch {}
        let snapshot: Awaited<ReturnType<typeof createReconSnapshot>> = null;
        let snapshotWsId: string | null = null;
        if (clean) {
          snapshot = await createReconSnapshot(wt, batchId);
          if (snapshot) {
            try { snapshotWsId = (await openOrCreateWorktreeWorkspace(paseo, { wtRoot: snapshot.snapDir, primaryRoot: wt.primaryRoot, title: `[Recon] ${wt.branch || "HEAD"}`, background: true }))?.id || null; } catch {}
            if (!snapshotWsId) { await removeReconSnapshot(wt.primaryRoot, snapshot.snapDir); snapshot = null; }
          }
        }
        const isolatedMode = Boolean(snapshot && snapshotWsId);
        const baseline = isolatedMode ? undefined : await captureDirtyBaseline(wt.wtRoot);
        activeReaderBatchLaunches.add(batchId);
        let readerResults: Array<Record<string, unknown> & { ok: boolean; error?: string }>;
        try {
          readerResults = await Promise.all(readerTasks.map((item) => dispatchReadOnlyWorker({
            store, paseo, parentAgentId: agent.id, wt, item, batchId,
            ...(isolatedMode && snapshot ? { snapshotDir: snapshot.snapDir, snapshotWorkspaceId: snapshotWsId, isolatedMode: true } : {}),
            ...(baseline ? { baseline } : {}),
          })));
        } finally { activeReaderBatchLaunches.delete(batchId); }
        let readerOk = 0;
        for (let i = 0; i < readerResults.length; i += 1) {
          const res = readerResults[i];
          if (res.ok) { readerOk += 1; dispatched.push(res); }
          else {
            if (!isBatch && validated.length === 0 && readerTasks.length === 1) {
              if (isolatedMode && snapshot) await removeReconSnapshot(wt.primaryRoot, snapshot.snapDir, { paseo, workspaceId: snapshotWsId });
              return { isError: true, text: res.error || "Failed to dispatch read-only chanpin agent.", structuredContent: res };
            }
            queued.push({ slug: readerTasks[i].slug, status: "failed", error: res.error });
          }
        }
        if (isolatedMode && snapshot && readerOk === 0) await removeReconSnapshot(wt.primaryRoot, snapshot.snapDir, { paseo, workspaceId: snapshotWsId });
        else if (readerOk > 0) {
          const peers = store.listActiveAgents(wt.primaryRoot).filter((a) => a.access === "reader" && a.role === "chanpin" && a.readerBatchId === batchId && a.parentAgentId === agent.id);
          if (!peers.some((a) => a.inTurn)) {
            if (peers[0]) await maybeWakeReaderBatchComplete(peers[0], { kind: "completed" }, paseo, store);
            else if (isolatedMode && snapshot) await removeReconSnapshot(wt.primaryRoot, snapshot.snapDir, { paseo, workspaceId: snapshotWsId });
          }
        }
        readerMeta = isolatedMode && snapshot ? { snapshotMode: "isolated", worktree: snapshot.snapDir } : { snapshotMode: "shared", worktree: wt.wtRoot };
      }

      const cap = maxConcurrentWriters();
      const normRepo = realOr(wt.primaryRoot);
      const normWt = realOr(wt.wtRoot);
      const activeLeases = store.listLeases(wt.wtRoot, false);
      const activeReservedHere = listImmediateReservations(wt.primaryRoot).filter((r) => realOr(r.worktree) === normWt);
      if (!isBatch && validated.length === 1 && validated[0].dependsOn.length === 0) {
        for (const existing of [...activeLeases, ...activeReservedHere]) {
          const hits = leaseScopesOverlap(validated[0].scopes, existing.scopes);
          if (hits.length > 0) {
            return {
              isError: true,
              text: `File-lease overlap with active lease \`${existing.slug}\`: ${hits.join(", ")}. Choose disjoint file paths or wait for completion.`,
              structuredContent: { ok: false, stage: "lease-overlap", conflictWith: existing.slug, hits },
            };
          }
        }
      }

      const now = Date.now();
      const doneSlugsLower = new Set([...doneSlugs].map((s) => s.toLowerCase()));
      if (validated.length > 0) {
        // Synchronously evaluate Wave 0 AND acquire all reservations before any await.
        const activeWriters = store.countActiveWritersForRepo(wt.primaryRoot);
        const repoActiveLeases = store.listLeases(null, false).filter((l) => realOr(l.repoRoot) === normRepo);
        const repoReserved = listImmediateReservations(wt.primaryRoot);
        const repoDispatched = store.listQueuedTasks(null, false).filter((q) => realOr(q.repoRoot) === normRepo && q.status === "dispatched");
        const unmaterialized = repoDispatched.filter((q) => !repoActiveLeases.some((l) => realOr(l.worktree) === realOr(q.worktree) && l.slug === q.slug));
        const activeCount = Math.max(activeWriters.length, repoActiveLeases.length + unmaterialized.length + repoReserved.length);
        const availSlots = Math.max(0, cap - activeCount);
        const curActiveScopes: string[][] = [
          ...repoActiveLeases.filter((l) => realOr(l.worktree) === normWt).map((l) => l.scopes),
          ...repoReserved.filter((r) => realOr(r.worktree) === normWt).map((r) => r.scopes),
        ];

        const readyItems = validated
          .filter((item) => item.dependsOn.every((dep) => doneSlugsLower.has(dep.toLowerCase())))
          .sort((a, b) => {
            const ma = dagMetrics[a.slug] ?? { criticalPathDepth: 1, downstreamCount: 0, priority: 100 };
            const mb = dagMetrics[b.slug] ?? { criticalPathDepth: 1, downstreamCount: 0, priority: 100 };
            return (mb.criticalPathDepth - ma.criticalPathDepth) || (mb.downstreamCount - ma.downstreamCount) || (b.scopes.length - a.scopes.length);
          });

        const wave0: ValidatedWriterTask[] = [];
        const wave0Set = new Set<ValidatedWriterTask>();
        for (const item of readyItems) {
          if (wave0.length >= availSlots) break;
          if (curActiveScopes.some((sc) => leaseScopesOverlap(item.scopes, sc).length > 0)) continue;
          wave0.push(item);
          wave0Set.add(item);
          curActiveScopes.push(item.scopes);
        }

        const reservations = wave0.map((item) => ({
          item,
          resId: reserveImmediateLease({ repoRoot: wt.primaryRoot, worktree: wt.wtRoot, slug: item.slug, scopes: item.scopes }),
        }));

        for (const item of validated) {
          if (wave0Set.has(item)) continue;
          const depsReady = item.dependsOn.every((dep) => doneSlugsLower.has(dep.toLowerCase()));
          const qKey = store.queueKey(wt.wtRoot, item.slug);
          store.upsertQueuedTask({
            key: qKey, slug: item.slug, repoRoot: wt.primaryRoot, worktree: wt.wtRoot, gitDir: wt.gitDir,
            branch: wt.branch || "HEAD", role: item.role, goal: item.goal, scopes: item.scopes,
            verify: item.verify, change: item.change, task: item.task ?? null, dependsOn: item.dependsOn,
            priority: dagMetrics[item.slug]?.priority ?? 0, parentAgentId: agent.id,
            status: "queued", enqueuedAt: now, updatedAt: now,
          });
          queued.push({ slug: item.slug, queueKey: qKey, status: "queued", dependsOn: item.dependsOn, reason: !depsReady ? "dependencies" : (wave0.length >= availSlots ? "backpressure" : "scope-wait") });
          emitTelemetry({ event: "wave_dispatch", dispatchMode: "queued_dag", delegated: true, queueWaitMs: 0, slug: item.slug, cwd: wt.wtRoot });
        }

        if (reservations.length > 0) {
          const usedPairs: string[] = [];
          const pickBatchProviders = async (items: Array<{ role: string }>) => {
            const out: Array<ProviderSelection | null | undefined> = [];
            for (const it of items) {
              let sel: ProviderSelection | null | undefined;
              try { sel = await selectProviderPair({ paseo, role: it.role, fallbackPair: "claude/flash", preferDifferentFrom: usedPairs }); }
              catch { sel = undefined; }
              if (sel) usedPairs.push(sel.pair);
              out.push(sel);
            }
            return out;
          };
          const recordFailure = (slug: string, error: string | undefined) => {
            const blocked = cascadeBlockDependents(store, wt.wtRoot, slug);
            for (const bSlug of blocked) { const e = queued.find((q) => q.slug === bSlug && q.status === "queued"); if (e) e.status = "blocked"; }
            queued.push({ slug, status: "failed", error, ...(blocked.length ? { blocked } : {}) });
          };
          let precomputedBaseline: { dirty: string[]; hashes: Record<string, string | null> } | undefined;
          let hadWaveFailure = false;
          try {
            precomputedBaseline = await captureDirtyBaseline(wt.wtRoot);
            const selectedProviders = await pickBatchProviders(reservations.map((r) => r.item));
            const wave0Results = await Promise.all(reservations.map(async ({ item, resId }, idx) => {
              try { return await dispatchLeasedWorker({ store, paseo, parentAgentId: agent.id, wt, bound, item, enqueuedAt: now, precomputedBaseline, preselectedProvider: selectedProviders[idx] }); }
              finally { releaseImmediateLease(resId); }
            }));
            for (let i = 0; i < wave0Results.length; i += 1) {
              const res = wave0Results[i], item = reservations[i].item;
              if (!res.ok) {
                if (!isBatch) { cascadeBlockDependents(store, wt.wtRoot, item.slug); return { isError: true, text: res.error || "Failed to dispatch leased worker.", structuredContent: res }; }
                hadWaveFailure = true; recordFailure(item.slug, res.error);
              } else dispatched.push(res);
            }
          } finally { for (const r of reservations) releaseImmediateLease(r.resId); }
          // Backfill freed slots immediately if any Wave 0 worker failed creation so independent queued tasks never strand.
          while (hadWaveFailure && isBatch) {
            const curLeases = store.listLeases(null, false).filter((l) => realOr(l.repoRoot) === normRepo);
            const curDisp = store.listQueuedTasks(null, false).filter((q) => realOr(q.repoRoot) === normRepo && q.status === "dispatched");
            const curUnmat = curDisp.filter((q) => !curLeases.some((l) => realOr(l.worktree) === realOr(q.worktree) && l.slug === q.slug));
            const curFree = Math.max(0, cap - Math.max(store.countActiveWritersForRepo(wt.primaryRoot).length, curLeases.length + curUnmat.length + listImmediateReservations(wt.primaryRoot).length));
            const backfill = pickReadyQueuedTasksForRepo(store, wt.primaryRoot, curFree, wt.wtRoot);
            if (!backfill.length) break;
            const bfProviders = await pickBatchProviders(backfill);
            const bfResults = await Promise.all(backfill.map((q, idx) =>
              dispatchLeasedWorker({ store, paseo, parentAgentId: q.parentAgentId, wt, bound, item: { slug: q.slug, goal: q.goal, scopes: q.scopes, role: q.role, verify: q.verify, change: q.change ?? null, task: q.task ?? null, dependsOn: q.dependsOn }, enqueuedAt: q.enqueuedAt, queueKey: q.key, precomputedBaseline, preselectedProvider: bfProviders[idx] }),
            ));
            hadWaveFailure = false;
            for (let i = 0; i < bfResults.length; i += 1) {
              const res = bfResults[i], q = backfill[i];
              const qIdx = queued.findIndex((x) => x.slug === q.slug);
              if (qIdx >= 0) queued.splice(qIdx, 1);
              if (!res.ok) { hadWaveFailure = true; recordFailure(q.slug, res.error); } else dispatched.push(res);
            }
          }
        }
      }

      if (validated.length >= 1 && (dispatched.some((d) => d.role !== "chanpin") || queued.some((q) => q.status === "queued"))) {
        emitTelemetry({ event: "wave_plan", verdict: "scheduled", taskCount: validated.length, concurrentReady: isWaveConcurrentReady(validated), singleWriterOverload: overload.overloaded, singleWriterReasonProvided: Boolean(singleWriterReasonText), crossLayer: overload.buckets.length >= 2, maxScopeCount: Math.max(...validated.map((t) => t.scopes.length)), branch: wt.branch || "HEAD", cwd: wt.wtRoot });
      }

      const waveHandoffGuidance = "When no independent work remains, end your turn without sleeping or polling. Automatic wake resumes the task when the wave completes; no user input required.";
      const waveHandoff = { nextAction: "yield_turn" as const, resume: "automatic" as const, requiresUserInput: false, guidance: waveHandoffGuidance };
      if (!isBatch && dispatched.length === 1) {
        const d = dispatched[0];
        const msg = d.role === "chanpin"
          ? `Dispatched read-only chanpin recon \`${String(d.slug)}\` on \`${wt.branch || "HEAD"}\` (${String(d.provider)}, mode=${String(d.modeId || "plan")}), agentId=${String(d.agentId)}. No writer slot or file lease used; coordinator will be woken on completion. ${waveHandoffGuidance}`
          : `Dispatched same-worktree file lease \`${String(d.slug)}\` on \`${wt.branch}\` (${(d.scopes as string[]).join(", ")}) to ${String(d.role)} (${String(d.provider)}), agentId=${String(d.agentId)}. Coordinator will be woken when the wave completes. ${waveHandoffGuidance}`;
        return { text: msg, structuredContent: { ...d, ...waveHandoff } };
      }
      const totalQueue = store.listQueuedTasks(wt.wtRoot, false).filter((t) => t.status === "queued").length;
      const displayBranch = wt.branch || "HEAD";
      const hasScheduledWork = dispatched.length > 0 || store.listLeases(wt.wtRoot, false).length > 0;
      if (isBatch && !hasScheduledWork && queued.some((q) => q.status === "failed")) {
        const failedItems = queued.filter((q) => q.status === "failed");
        const errDetail = failedItems.map((q) => `${String(q.slug)}: ${String(q.error || "failed")}`).join("; ").slice(0, 300);
        return failTool(`Batch wave dispatch failed on \`${displayBranch}\`: 0 dispatched, ${totalQueue} queued, ${failedItems.length} failed (${errDetail}).`, { ok: false, stage: "batch-dispatch-failed", branch: displayBranch, worktree: wt.wtRoot, dispatched, queued, queueDepth: totalQueue, failedCount: failedItems.length });
      }
      return { text: `Wave scheduled on \`${displayBranch}\`: dispatched=${dispatched.length}, queued=${queued.length} (queueDepth=${totalQueue}, cap=${cap}). Ready queued tasks drain automatically on slot release.${hasScheduledWork ? ` ${waveHandoffGuidance}` : ""}`, structuredContent: { ok: true, branch: displayBranch, worktree: readerMeta?.worktree || wt.wtRoot, ...(readerMeta || {}), dispatched, queued, queueDepth: totalQueue, dispatchMode: queued.length > 0 ? "queued_dag" : "direct_lease", ...(hasScheduledWork ? waveHandoff : {}) } };
    },
  });

  const waveExtendLeaseTool = defineAgentTool({
    name: "wave_extend_lease",
    title: "Atomically Extend Active Child File Lease",
    description:
      "Atomically append validated, disjoint file path(s) or constrained module glob(s) to a running owned child lease in both ControlStateStore and paseo-task-guards/<agentId>.json (plus tracked agent writeScope).",
    input: z.strictObject({
      agentId: z.string().min(1).optional().describe("Target leased worker agentId"),
      slug: z.string().min(1).optional().describe("Target leased worker slug"),
      addScope: z.array(z.string().min(1)).min(1).describe("Additional relative file paths or constrained module globs"),
      cwd: z.string().optional().describe("Target feature worktree directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent }) {
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      if (!wt) return { isError: true, text: `Not a git repository: ${targetCwd}` };
      if (!input.agentId && !input.slug) {
        return { isError: true, text: "wave_extend_lease requires `agentId` or `slug` to identify the running lease." };
      }
      const runningLeases = store.listLeases(wt.wtRoot, false);
      const lease = runningLeases.find((l) =>
        l.parentAgentId === agent.id &&
        ((input.agentId && l.agentId === input.agentId) || (input.slug && l.slug === input.slug)),
      );
      if (!lease) {
        return {
          isError: true,
          text: `No running owned lease found in ${wt.wtRoot} matching ${input.agentId ? `agentId=${input.agentId}` : `slug=${input.slug}`}.`,
          structuredContent: { ok: false, stage: "lookup" },
        };
      }
      const bound = readBoundChange(lease.gitDir);
      const existingGuard = readJsonObject<Record<string, unknown>>(
        path.join(lease.gitDir, "paseo-task-guards", `${String(lease.agentId).trim().replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 128)}.json`),
      ) || {};
      const effectiveChange = (typeof existingGuard.change === "string" && existingGuard.change)
        ? existingGuard.change
        : (bound?.mode === "openspec" ? bound.change : null);
      const role = (["gongbu", "gaogong", "jiangzuo", "ceshi"].includes(lease.role) ? lease.role : "gongbu") as "gongbu" | "gaogong" | "jiangzuo" | "ceshi";

      const checkedAdd = validateLeaseScopePaths(wt.wtRoot, bound, input.addScope, {
        slug: lease.slug,
        role,
        effectiveChange,
        toolName: "wave_extend_lease",
        fieldLabel: "addScope",
      });
      if (!checkedAdd.ok) return checkedAdd.res;
      const addScopes = checkedAdd.scopes;

      const normWt = realOr(wt.wtRoot);
      const siblingReservations = listImmediateReservations(wt.primaryRoot).filter((r) => realOr(r.worktree) === normWt);
      const otherLeases = runningLeases.filter((l) => l.key !== lease.key);
      for (const other of [...otherLeases, ...siblingReservations]) {
        const hits = leaseScopesOverlap(addScopes, other.scopes);
        if (hits.length > 0) {
          return {
            isError: true,
            text: `File-lease overlap with active sibling \`${other.slug}\`: ${hits.join(", ")}. Choose disjoint file paths.`,
            structuredContent: { ok: false, stage: "lease-overlap", conflictWith: other.slug, hits },
          };
        }
      }

      const mergedScopes = normalizeLeaseScope([...lease.scopes, ...addScopes]);
      const guardPath = writeAgentGuardFile(lease.gitDir, lease.agentId, {
        ...existingGuard,
        taskId: typeof existingGuard.taskId === "string" ? existingGuard.taskId : `lease:${lease.slug}`,
        role: typeof existingGuard.role === "string" ? existingGuard.role : lease.role,
        ...(effectiveChange ? { change: effectiveChange } : {}),
        immutablePaths: Array.isArray(existingGuard.immutablePaths)
          ? (existingGuard.immutablePaths as string[])
          : (role !== "ceshi" && bound?.immutableTests ? [...bound.immutableTests] : []),
        sharedWorktree: true,
        scopes: mergedScopes,
      });
      if (!guardPath) {
        return { isError: true, text: `Failed to update agent guard file for lease \`${lease.slug}\`.`, structuredContent: { ok: false, stage: "guard-write" } };
      }
      store.updateLease(lease.key, { scopes: mergedScopes });
      store.touchAgent(lease.agentId, { writeScope: mergedScopes });
      return {
        text: `Extended lease \`${lease.slug}\` (${lease.agentId.slice(0, 8)}) atomically to: ${mergedScopes.join(", ")}.`,
        structuredContent: { ok: true, leaseKey: lease.key, slug: lease.slug, agentId: lease.agentId, role: lease.role, addedScopes: addScopes, scopes: mergedScopes, guardPath },
      };
    },
  });

  const sliceReviewTool = defineAgentTool({
    name: "slice_review",
    title: "Dispatch Async Tier 2 Review",
    description:
      "Prepare a read-only detached review snapshot and dispatch an independent anchasi reviewer in 1 hop. Enforces clean committed HEAD, ordered pre-review checks (tasks.md closure + tier2-verify receipt on bound changes for final review), watermarked incremental deltas, and the 1+1 review budget before snapshot creation; auto-records verdict and notifies caller on completion.",
    input: z.strictObject({
      branch: z.string().min(1).optional().describe("Source branch to review (default: target worktree branch)"),
      base: z.string().min(1).optional().describe("Base branch or commit ref (default: repo default branch)"),
      sha: z.string().min(1).optional().describe("Commit SHA to review (default: clean HEAD)"),
      change: z.string().min(1).optional().describe("OpenSpec change name for spec/scenario verification"),
      extraRound: z.boolean().optional().describe("User-authorized +1 delta review round on a new repair SHA after 2 BLOCKED verdicts"),
      incremental: z.boolean().optional().describe("Mid-intent Phase checkpoint review: records PASS watermark without counting as final merge signoff and skips final tasks.md/tier2-verify closure checks"),
      sinceSha: z.string().min(1).optional().describe("Optional prior PASS watermark SHA to scope incremental delta (auto-detected from review ledger when omitted)"),
      cwd: z.string().min(1).optional().describe("Repository or worktree directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent, paseo, signal }) {
      const targetCwd = input.cwd || agent.cwd;
      const initialWt = inspectWorktreeFast(targetCwd);
      if (!initialWt) return { isError: true, text: `Not a git repository: ${targetCwd}` };

      const targetBranch = input.branch || initialWt.branch;
      if (!targetBranch) return failTool(`Review snapshot requires a committed named branch (HEAD is detached in ${initialWt.wtRoot}).`, { ok: false, stage: "validate" });

      const branchReservationKey = `${realOr(initialWt.primaryRoot)}::${targetBranch}`;
      if (inFlightReviews.has(branchReservationKey)) return failTool(`A review dispatch is already in progress for \`${targetBranch}\`. Wait for it to finish before retrying slice_review.`, { ok: false, stage: "review-in-progress", branch: targetBranch });
      const existingActiveReview = store.listReviews(initialWt.primaryRoot, false).find((r) => r.status === "running" && r.branch === targetBranch);
      if (existingActiveReview) return activeReviewError(targetBranch, existingActiveReview);

      inFlightReviews.add(branchReservationKey);
      try {
      let sourceWt = initialWt;
      if (input.branch && initialWt.branch !== input.branch) {
        const matchPath = await findWorktreeForBranch(initialWt.primaryRoot, input.branch);
        const matchWt = matchPath ? inspectWorktreeFast(matchPath) : null;
        if (!matchWt) return failTool(`Branch \`${input.branch}\` is not checked out in any worktree of ${initialWt.primaryRoot}.`, { ok: false, stage: "validate" });
        sourceWt = matchWt;
      }
      const branchName = targetBranch;
      let statusOut = "";
      try { statusOut = (await execCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout; }
      catch (err) { return failTool(`Failed to inspect git status in ${sourceWt.wtRoot}: ${err instanceof Error ? err.message : String(err)}`, { ok: false, stage: "validate" }); }
      const dirtyState = filterDirtyPorcelainText(statusOut);
      if (dirtyState.realDirtyLines.length > 0) return failTool(`Worktree ${sourceWt.wtRoot} is dirty (${dirtyState.realDirtyLines.length} file(s)). Commit or clean changes before dispatching slice_review.`, { ok: false, stage: "dirty-worktree", files: dirtyState.realDirtyLines.slice(0, 8) });

      let headSha = "", tip = "";
      try {
        headSha = await gitOut(sourceWt.wtRoot, ["rev-parse", "--verify", "HEAD^{commit}"]);
        tip = input.sha ? await gitOut(sourceWt.wtRoot, ["rev-parse", "--verify", `${input.sha}^{commit}`]) : headSha;
      } catch (err) { return failTool(`Cannot resolve review commit ${input.sha || "HEAD"} in ${sourceWt.wtRoot}: ${err instanceof Error ? err.message : String(err)}`, { ok: false, stage: "validate" }); }
      if (tip !== headSha) return failTool(`Review snapshot requires HEAD (${headSha.slice(0, 7)}) to match requested sha (${tip.slice(0, 7)}) on \`${branchName}\`.`, { ok: false, stage: "sha-mismatch", headSha, sha: tip });

      const candidateReviewKey = store.reviewKey(sourceWt.primaryRoot, branchName, tip);
      const activeReview = store.listReviews(sourceWt.primaryRoot, false).find((r) => r.status === "running" && (r.key === candidateReviewKey || r.branch === branchName));
      if (activeReview) return activeReviewError(branchName, activeReview);

      const baseRef = input.base || (await resolveDefaultBaseBranch(sourceWt.primaryRoot));
      if (!baseRef) return failTool(`Cannot determine default base branch for ${sourceWt.primaryRoot}; pass \`base\` explicitly.`, { ok: false, stage: "validate" });
      let baseSha = "";
      try { baseSha = await gitOut(sourceWt.wtRoot, ["rev-parse", "--verify", `${baseRef}^{commit}`]); }
      catch { return failTool(`Cannot resolve base ref \`${baseRef}\` in ${sourceWt.wtRoot}.`, { ok: false, stage: "validate" }); }

      const blockedState = getActiveBlockedReviewState({ ...sourceWt, branch: branchName }, "tier2");
      const blockedRounds = blockedState.count;
      const reviewRound = blockedRounds + 1;
      const roundCheck = canAllowNextReviewRound(blockedState, { sha: tip, extraRound: input.extraRound === true });
      const allowExtra = roundCheck.mode === "extra";
      if (!roundCheck.allowed) {
        const msg = blockedRounds >= REVIEW_BUDGET_CONVERGED_HARD_CAP
          ? `Tier 2 review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached on \`${branchName}\` (${blockedRounds} recorded BLOCKED verdicts). Ask the user to choose Accept (HUMAN_ACCEPT with explicit --reason) or Abort/re-scope.`
          : input.extraRound === true
            ? `Cannot run extra review round on \`${branchName}\` @ \`${tip.slice(0, 7)}\`: requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits (active BLOCKED=${blockedRounds}). Ask the user to choose Accept (HUMAN_ACCEPT with explicit --reason) or Abort.`
            : `Tier 2 review budget exhausted on \`${branchName}\` (${blockedRounds} recorded BLOCKED verdicts; not strictly converging to 0 P0 and <=1 P1). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason quoting user approval), (B) +1 extra review round on a new repair SHA (extraRound: true), or (C) Abort.`;
        return failTool(msg, { ok: false, stage: "review-budget", branch: branchName, blockedRounds, converging: blockedState.converging, effectiveMax: blockedState.effectiveMax });
      }

      const excludedPairs = await collectImplementerPairs(store, sourceWt.primaryRoot, sourceWt.wtRoot, branchName, baseRef, agent);
      const excludedSet = new Set(excludedPairs);
      const selectedReviewer = await selectProviderPair({ paseo, role: "anchasi", excludedPairs, requireHeterogeneousFrom: excludedPairs, fallbackPair: "codex/gpt-5" });
      if (!selectedReviewer) return failTool(`No healthy heterogeneous reviewer provider available for \`${branchName}\` (excluded implementer pairs: ${excludedPairs.join(", ") || "none"}).`, { ok: false, stage: "heterogeneity", excludedPairs });
      let { pair, modeId, thinkingOptionId } = selectedReviewer;
      const priorBlockedReview = blockedRounds > 0
        ? getWarmReviewer(store, sourceWt.primaryRoot, branchName, tip, excludedSet) ||
          store.listReviews(sourceWt.primaryRoot, true).find((r) => r.branch === branchName && r.status === "completed" && r.verdict === "BLOCKED" && r.sha && r.sha !== tip) || null
        : null;
      const priorFindings = (priorBlockedReview?.findings ?? []).filter((f) => f.severity === "P0" || f.severity === "P1");
      const priorFindingsText = priorFindings.length > 0
        ? priorFindings.map((f) => `- [${f.severity}]${f.location ? ` ${f.location}` : ""}: ${f.summary}`).join("\n")
        : priorBlockedReview?.findingsReportSummary || priorBlockedReview?.result?.report?.slice(0, 2000) || "";
      const prevBlockedSha = priorBlockedReview?.sha ?? null;

      const isIncremental = input.incremental === true;
      const bound = readBoundChange(sourceWt.gitDir);
      const effectiveChange = input.change || (bound?.mode === "openspec" ? bound.change : null);
      if (!isIncremental && effectiveChange) {
        const tasksSummary = readTasksSummary(sourceWt.wtRoot, effectiveChange);
        if (tasksSummary && !tasksSummary.allChecked) {
          return failTool(`Unchecked task(s) remain in \`openspec/changes/${effectiveChange}/tasks.md\`: ${tasksSummary.unchecked.join(", ")}. Mark completed tasks [x] and commit before final slice_review (so HEAD does not drift after PASS), or pass \`incremental: true\` for a mid-intent Phase checkpoint review.`, { ok: false, stage: "pre-review-tasks", uncheckedTasks: tasksSummary.unchecked });
        }
        const ccRes = await runPipelineJson(["contract-check", "--change", effectiveChange, "--base", baseRef, "--closure", "--cwd", sourceWt.wtRoot, "--json"], { cwd: sourceWt.wtRoot, timeout: 15_000, signal });
        const closureObj = ccRes.data?.closure && typeof ccRes.data.closure === "object" ? (ccRes.data.closure as { ok?: boolean; untracedScenarios?: unknown; missingUiAcceptance?: boolean; error?: string }) : null;
        const untraced = Array.isArray(closureObj?.untracedScenarios) ? (closureObj!.untracedScenarios as string[]) : [];
        if (ccRes.status !== 0 || ccRes.data?.ok !== true || !closureObj || closureObj.ok !== true) {
          return failTool(`Static closure check failed before slice_review: ${closureObj?.error || String(ccRes.stderr || ccRes.stdout).slice(0, 300) || "contract-check --closure failed"}. Complete test SCEN traceability, tasks closure, and UI acceptance evidence/waiver (committed cleanly) and re-run tier2-verify --closure before dispatching anchasi.`, { ok: false, stage: "pre-review-closure", untracedScenarios: untraced, missingUiAcceptance: Boolean(closureObj?.missingUiAcceptance) });
        }
      }
      if (!isIncremental && bound) {
        const receipt = readVerifyReceipt(sourceWt.gitDir);
        const headTreeSha = await gitOut(sourceWt.wtRoot, ["rev-parse", "--verify", `${tip}^{tree}`]).catch(() => "");
        const fullClosurePass = Boolean(receipt && receipt.allVerifyPassed === true && (bound.mode !== "openspec" || (receipt.closureRequested === true && receipt.closureOk === true)));
        let receiptMatchesHead = fullClosurePass && (receipt!.tip === tip || (Boolean(headTreeSha) && receipt!.treeSha === headTreeSha));
        let hasAncestorFullClosure = false;
        if (!receiptMatchesHead && blockedRounds > 0 && fullClosurePass && receipt?.tip && await isAncestor(sourceWt.wtRoot, receipt.tip, tip)) {
          hasAncestorFullClosure = true;
          const incReceipt = readIncrementalVerifyReceipt(sourceWt.gitDir);
          if (incReceipt && incReceipt.allVerifyPassed === true && (incReceipt.tip === tip || (Boolean(headTreeSha) && incReceipt.treeSha === headTreeSha))) receiptMatchesHead = true;
        }
        if (!receiptMatchesHead) {
          const hint = hasAncestorFullClosure
            ? `An ancestor full closure PASS receipt exists at \`${receipt!.tip!.slice(0, 7)}\`: for R${reviewRound} recheck acceleration run \`pipeline-run.mjs tier2-verify ${baseRef} --auto-verify --incremental --cwd "${sourceWt.wtRoot}"\` (full \`--closure\` remains required before \`tier2-ship\` into main).`
            : `Run \`pipeline-run.mjs tier2-verify ${baseRef} --auto-verify --closure --cwd "${sourceWt.wtRoot}"\` before dispatching final slice_review, or pass \`incremental: true\` for a Phase checkpoint review.`;
          return failTool(`Verify-before-review gate: HEAD \`${tip.slice(0, 7)}\` on \`${branchName}\` has no matching \`tier2-verify\` PASS receipt. ${hint}`, { ok: false, stage: "pre-review-verify", sha: tip, base: baseRef });
        }
      }

      let watermarkSha: string | null = null;
      if (input.sinceSha) {
        const resolvedSince = await gitOut(sourceWt.wtRoot, ["rev-parse", "--verify", `${input.sinceSha}^{commit}`]).catch(() => "");
        if (!resolvedSince) return failTool(`Cannot resolve sinceSha \`${input.sinceSha}\` in ${sourceWt.wtRoot}.`, { ok: false, stage: "validate" });
        if (resolvedSince !== tip && resolvedSince !== baseSha) {
          if (!await isAncestor(sourceWt.wtRoot, resolvedSince, tip)) return failTool(`sinceSha \`${resolvedSince.slice(0, 7)}\` is not an ancestor of \`${tip.slice(0, 7)}\`.`, { ok: false, stage: "validate" });
          watermarkSha = resolvedSince;
        }
      } else {
        const candidates = listPassReviewShas({ ...sourceWt, branch: branchName }, "tier2");
        for (let i = candidates.length - 1; i >= 0; i -= 1) {
          const fullCand = await gitOut(sourceWt.wtRoot, ["rev-parse", "--verify", `${candidates[i]}^{commit}`]).catch(() => "");
          if (!fullCand || fullCand === tip || fullCand === baseSha) continue;
          if (await isAncestor(sourceWt.wtRoot, fullCand, tip) && (!baseSha || await isAncestor(sourceWt.wtRoot, baseSha, fullCand))) { watermarkSha = fullCand; break; }
        }
      }

      const reviewKey = store.reviewKey(sourceWt.primaryRoot, branchName, tip);
      let reviewWorktree = "";
      let prompt = "";
      let resolvedTip = tip;
      let baseShaOut: string | null = baseSha || null;
      let workspaceId: string | null = null;
      let reusedAgentId: string | null = null;
      let reviewerReused = false;
      let warmFallbackReason: string | null = null;

      // Attempt IN-PLACE warm reuse of prior anchasi & its retained snapshot BEFORE creating a second snapshot.
      const excludedFamilies = new Set(excludedPairs.map(providerFamily).filter((f) => f && f !== "unknown"));
      const priorSnapDir = priorBlockedReview?.reviewWorktree || "";
      const warmEligible =
        Boolean(prevBlockedSha && priorBlockedReview?.agentId && priorBlockedReview.providerPair && priorSnapDir)
        && fs.existsSync(priorSnapDir)
        && !excludedSet.has(priorBlockedReview!.providerPair!)
        && !excludedFamilies.has(providerFamily(priorBlockedReview!.providerPair!))
        && await isProviderHealthyForReuse(paseo, priorBlockedReview!.providerPair!)
        && typeof paseo.agents?.ref === "function";

      if (warmEligible && prevBlockedSha && priorBlockedReview?.agentId && priorBlockedReview.providerPair) {
        try {
          const snapStatus = (await execCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], { cwd: priorSnapDir, timeout: 5_000 })).stdout;
          if (filterDirtyPorcelainText(snapStatus).realDirtyLines.length > 0) throw new Error("prior snapshot dirty");
          const prevRef = paseo.agents.ref(priorBlockedReview.agentId);
          const refreshed = await prevRef.refresh();
          const st = refreshed?.agent?.status;
          const archived = Boolean((refreshed?.agent as { archivedAt?: unknown } | undefined)?.archivedAt);
          if (!st || st === "closed" || st === "error" || archived || typeof prevRef.send !== "function") throw new Error(`prior reviewer unavailable (${st || "missing"})`);
          await execCommand("git", ["checkout", "--detach", tip], { cwd: priorSnapDir, timeout: 10_000 });
          if (await gitOut(priorSnapDir, ["rev-parse", "--verify", "HEAD^{commit}"]) !== tip) throw new Error("detached checkout HEAD mismatch");
          const snapWtInfo = inspectWorktreeFast(priorSnapDir);
          if (snapWtInfo?.gitDir) {
            const guardPath = path.join(snapWtInfo.gitDir, "paseo-task-guard.json");
            const existingGuard = readJsonObject<Record<string, unknown>>(guardPath) || {};
            const nextGuard: Record<string, unknown> = { ...existingGuard, version: 1, readOnly: true, role: "anchasi", taskId: `review:${tip}`, reviewBranch: branchName, reviewSource: existingGuard.reviewSource || sourceWt.wtRoot, reviewSha: tip, scopes: [], ...(allowExtra ? { extraRound: true } : {}), updatedAt: new Date().toISOString() };
            if (!allowExtra) delete nextGuard.extraRound;
            fs.writeFileSync(guardPath, `${JSON.stringify(nextGuard, null, 2)}\n`, "utf8");
          }
          const fixDiff = (await gitOut(sourceWt.wtRoot, ["diff", "--unified=3", `${prevBlockedSha}..${tip}`], 10_000).catch(() => "")).slice(0, 12_000);
          const deltaPrompt = [
            `Read-only detached snapshot (ROUND ${reviewRound} DELTA RECHECK): ${priorSnapDir}`,
            `HEAD: ${tip} (previous BLOCKED SHA: ${prevBlockedSha.slice(0, 7)})`,
            `MANDATORY: Check ONLY the prior P0/P1 findings below and regressions inside \`${prevBlockedSha.slice(0, 7)}..${tip.slice(0, 7)}\`. Do NOT re-audit unrelated unchanged code. Do not switch refs or edit files.`,
            ...(priorFindingsText ? ["", "### Prior P0/P1 Findings", priorFindingsText] : []),
            ...(fixDiff ? ["", "### Fix Diff (prevSha..HEAD)", "```diff", fixDiff, "```"] : []),
            "", "First line: `PASS` | `BLOCKED` | `INCOMPLETE`",
            "Second line: `Advisory evidence for the human's merge decision, not an autonomous loop; an unresolved BLOCKED verdict requires explicit human acceptance or fix before merge.`",
            "Third line: `Counts: P0=<n> P1=<n> P2=<n>`",
          ].join("\n");
          await prevRef.send(deltaPrompt, { activeTurnBehavior: "queue" });
          reusedAgentId = priorBlockedReview.agentId;
          pair = priorBlockedReview.providerPair;
          reviewWorktree = priorSnapDir;
          workspaceId = priorBlockedReview.workspaceId;
          reviewerReused = true;
        } catch (err) {
          warmFallbackReason = err instanceof Error ? err.message : String(err);
          console.error("[pipeline-control] warm reviewer reuse fallback to cold start", { branch: branchName, priorAgentId: priorBlockedReview.agentId, providerPair: priorBlockedReview.providerPair, error: warmFallbackReason });
          reusedAgentId = null; reviewerReused = false;
        }
      }

      if (!reusedAgentId) {
        if (priorSnapDir && priorBlockedReview) await releaseSnapshotWorktree(sourceWt.wtRoot, priorSnapDir, { paseo, workspaceId: priorBlockedReview.workspaceId });
        let priorFindingsFile: string | null = null;
        if (prevBlockedSha && priorFindingsText) {
          try { priorFindingsFile = path.join((await import("node:os")).tmpdir(), `paseo-prior-findings-${Date.now()}-${process.pid}.md`); fs.writeFileSync(priorFindingsFile, priorFindingsText, "utf8"); }
          catch { priorFindingsFile = null; }
        }
        const briefArgs = ["brief", "tier2-review", "--snapshot", "--sha", tip, "--base", baseRef, "--repo", sourceWt.wtRoot,
          ...(watermarkSha ? ["--since", watermarkSha] : []), ...(prevBlockedSha ? ["--prev-sha", prevBlockedSha] : []),
          ...(priorFindingsFile ? ["--findings", priorFindingsFile] : []), ...(isIncremental ? ["--incremental"] : []),
          ...(effectiveChange ? ["--change", effectiveChange] : []), ...(allowExtra ? ["--extra-round"] : []), "--json"];
        let briefRes;
        try { briefRes = await runPipelineJson(briefArgs, { cwd: sourceWt.wtRoot, timeout: 60_000, signal }); }
        finally { if (priorFindingsFile) try { fs.unlinkSync(priorFindingsFile); } catch {} }
        const briefData = briefRes.data || {};
        reviewWorktree = typeof briefData.reviewWorktree === "string" ? briefData.reviewWorktree : "";
        prompt = typeof briefData.prompt === "string" ? briefData.prompt : "";
        resolvedTip = typeof briefData.tip === "string" && briefData.tip ? briefData.tip : tip;
        baseShaOut = typeof briefData.base === "string" ? briefData.base : baseShaOut;
        if (briefRes.status !== 0 || !reviewWorktree || !prompt) {
          if (reviewWorktree) await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree);
          return failTool(briefRes.stderr.trim() || "Failed to prepare tier2-review snapshot brief.", { ok: false, stage: "snapshot-brief", code: briefRes.status });
        }
      }

      let createdId: string;
      if (reusedAgentId) {
        createdId = reusedAgentId;
        store.touchAgent(reusedAgentId, { inTurn: true, stallHandled: false, wtRoot: reviewWorktree, cwd: reviewWorktree });
      } else {
        let ws;
        try { ws = await openOrCreateWorktreeWorkspace(paseo, { wtRoot: reviewWorktree, primaryRoot: sourceWt.primaryRoot, title: "review:" + branchName, background: true }); workspaceId = ws.id; }
        catch (err) {
          const releasedSnapshot = await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree);
          return failTool(`Failed to open Paseo workspace for review snapshot ${reviewWorktree}: ${err instanceof Error ? err.message : String(err)}`, { ok: false, stage: "workspace-open", releasedSnapshot });
        }
        try {
          const created = await ws.agents.create({
            config: { provider: pair, ...(modeId ? { modeId } : {}), ...(thinkingOptionId ? { thinkingOptionId } : {}) },
            parent: agent.id, title: `[Review] anchasi ${branchName} @ ${resolvedTip.slice(0, 7)}`.slice(0, 60), prompt,
            labels: { "pipeline.role": "anchasi", "pipeline.review": resolvedTip.slice(0, 7), ...(effectiveChange ? { "openspec.change": effectiveChange } : {}) },
            metadata: { "pipeline.control": { via: "slice_review", role: "anchasi", access: "reviewer", isOrchestrator: false, providerPair: pair, repoRoot: sourceWt.primaryRoot, wtRoot: reviewWorktree, branch: branchName, reviewKey, sha: resolvedTip } },
          });
          createdId = created.id; workspaceId = workspaceId || created.workspaceId;
        } catch (err) {
          const releasedSnapshot = await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree, { paseo, workspaceId });
          return failTool(`Failed to dispatch anchasi reviewer for \`${branchName}\` @ \`${resolvedTip.slice(0, 7)}\`: ${err instanceof Error ? err.message : String(err)}`, { ok: false, stage: "agent-create", releasedSnapshot });
        }
      }

      const now = Date.now();
      store.upsertReview({
        key: reviewKey, repoRoot: sourceWt.primaryRoot, sourceWorktree: sourceWt.wtRoot, reviewWorktree, workspaceId,
        branch: branchName, baseBranch: baseRef, sha: resolvedTip, change: effectiveChange, agentId: createdId, parentAgentId: agent.id,
        providerPair: pair, status: "running", round: reviewRound, reviewerReused,
        ...(reusedAgentId ? { reusedFromAgentId: reusedAgentId } : {}), ...(prevBlockedSha ? { prevSha: prevBlockedSha } : {}),
        ...(allowExtra ? { extraRound: true } : {}), ...(isIncremental ? { incremental: true } : {}), ...(watermarkSha ? { sinceSha: watermarkSha } : {}),
        createdAt: now, updatedAt: now,
      });
      emitTelemetry({
        event: "slice_review", verdict: isIncremental ? "plugin_1hop_incremental_dispatched" : "plugin_1hop_dispatched", tier: "2", ok: true,
        reviewRound, reviewerReused, ...(warmFallbackReason ? { warmFallbackReason: warmFallbackReason.slice(0, 200) } : {}),
        dispatchMode: reviewerReused ? "warm_recheck" : (prevBlockedSha ? "cold_delta_recheck" : "cold_initial"), delegated: true, cwd: sourceWt.primaryRoot,
      });
      const guidance = "When no independent work remains, end your turn without sleeping or polling. Automatic wake resumes the task; no user input required. On wake, call wave_status with consumeReviewAgentId once.";
      return {
        text: `Dispatched async ${isIncremental ? "Phase incremental " : ""}${reviewerReused ? `R${reviewRound} warm delta recheck ` : ""}review for \`${branchName}\` @ \`${resolvedTip.slice(0, 7)}\` (base \`${baseRef}\`${watermarkSha ? `, watermark \`${watermarkSha.slice(0, 7)}\`` : ""}${prevBlockedSha ? `, prev \`${prevBlockedSha.slice(0, 7)}\`` : ""}) to anchasi (${pair}), agentId=${createdId}. ${guidance}`,
        structuredContent: {
          ok: true, nextAction: "yield_turn", resume: "automatic", requiresUserInput: false, guidance, reviewKey, branch: branchName, base: baseRef, baseSha: baseShaOut, sha: resolvedTip, round: reviewRound, reviewerReused,
          ...(warmFallbackReason ? { warmFallbackReason: warmFallbackReason.slice(0, 200) } : {}), ...(prevBlockedSha ? { prevSha: prevBlockedSha } : {}),
          ...(isIncremental ? { incremental: true } : {}), ...(watermarkSha ? { sinceSha: watermarkSha } : {}),
          change: effectiveChange, sourceWorktree: sourceWt.wtRoot, reviewWorktree, workspaceId, agentId: createdId, provider: pair,
        },
      };
      } finally {
        inFlightReviews.delete(branchReservationKey);
      }
    },
  });

  const waveStatusTool = defineAgentTool({
    name: "wave_status",
    title: "Pipeline Wave & Concurrency Status",
    description:
      "Inspect wave status, or consume one current review result after a wake (dispatching parent only).",
    input: z.object({
      cwd: z.string().optional().describe("Repository directory (default: caller agent cwd)"),
      includeCompleted: z.boolean().optional().describe("Include landed/canceled slices"),
      consumeReviewAgentId: z.string().min(1).optional().describe("Reviewer ID from wake; claim once instead of polling"),
    }),
    async execute(input, { agent }) {
      if (input.consumeReviewAgentId) {
        const ignored = { text: "Ignore unavailable, duplicate or stale review wake. Take no action.", structuredContent: { ok: false, nextAction: "ignore" } };
        const review = store.findReviewByAgent(input.consumeReviewAgentId);
        if (!review?.result || review.parentAgentId !== agent.id || review.consumedAt || review.status === "running") return ignored;
        const cwd = review.sourceWorktree;
        const source = inspectWorktreeFast(cwd);
        if (source?.primaryRoot !== review.repoRoot || source.branch !== review.branch) return ignored;
        try {
          const status = await execCommand("git", ["status", "--porcelain=v2", "--branch", "--untracked-files=all"], { cwd, timeout: 5_000 });
          const lines = status.stdout.split("\n");
          const changes = lines.filter(line => line && !line.startsWith("# "))
            .map(line => line.startsWith("? ") ? `?${line}` : ` M ${line}`);
          if (!lines.includes(`# branch.oid ${review.sha}`) || !lines.includes(`# branch.head ${review.branch}`) ||
              filterDirtyPorcelainText(changes.join("\n")).realDirtyLines.length) return ignored;
        } catch {
          return { isError: true, text: "Unable to verify review checkout; result not consumed.", structuredContent: { ok: false, nextAction: "verify_checkout" } };
        }
        // Re-read after the await. Updates replace records; two callers cannot claim the same attempt.
        const live = store.getReview(review.key);
        if (live?.agentId !== review.agentId || live.result !== review.result || live.consumedAt || live.status === "running") return ignored;
        const parent = store.getAgent(agent.id);
        const shared = readSharedAgentActiveWorktree(agent.id);
        const active = shared && shared.updatedAt > (parent?.activeWorktreeUpdatedAt ?? 0) ? shared.wtRoot : parent?.activeWorktree;
        if (active && realOr(active) !== realOr(cwd)) return ignored;
        if (review.verdict === "BLOCKED" && isReviewSatisfiedAtSha(source, review.sha)) return ignored;
        const consumedAt = Date.now();
        const retainForWarmRecheck =
          review.status === "completed" && review.verdict === "BLOCKED" && review.result.hardCapReached !== true;
        store.updateReview(review.key, {
          consumedAt,
          result: undefined,
          ...(retainForWarmRecheck ? {} : { findingsReportSummary: undefined }),
        });
        const shellQuote = (arg: string) => (/^[\w./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
        const isFinalPass = !review.incremental && review.verdict === "PASS";
        const continuous = isFinalPass && readChangeWorkflow(source.gitDir)?.continuous === true;
        const repair = review.verdict === "BLOCKED" && !review.result.budgetExhausted;
        const repairBrief = repair ? ["node", path.join(resolvePipelineHome(), "brief.mjs"), "repair", "--repo", cwd, ...(review.change ? ["--change", review.change] : []), "--base", review.baseBranch].map(shellQuote).join(" ") : undefined;
        const proofOfWorkCommand = isFinalPass ? ["node", path.join(resolvePipelineHome(), "pipeline-run.mjs"), "proof-of-work", review.baseBranch, "--cwd", cwd].map(shellQuote).join(" ") : undefined;
        const shipLocalCommand = continuous ? ["node", path.join(resolvePipelineHome(), "pipeline-run.mjs"), "tier2-ship", review.baseBranch, "--auto-verify", "--closure", "--cleanup", "--cwd", cwd].map(shellQuote).join(" ") : undefined;
        const incrementalVerifyHint = repair ? `For R2/R3 fix rechecks (when an ancestor full closure receipt exists), run \`tier2-verify ${review.baseBranch} --auto-verify --incremental\` before re-running slice_review (full \`--closure\` remains required before \`tier2-ship\` into main).` : undefined;
        const result = {
          ok: true,
          ...(isFinalPass
            ? continuous
              ? {
                  nextAction: "auto_ship_local_and_continue",
                  shipLocalCommand,
                  proofOfWorkCommand,
                  continuous: true,
                  guidance: "Intermediate continuous Change passed machine verification and independent review: run local tier2-ship --cleanup (do NOT git push) and proceed directly to the next Change without calling AskUserQuestion. Stop once after the entire plan completes before git push.",
                }
              : { nextAction: "ready_for_delivery_confirmation", proofOfWorkCommand }
            : {}),
          ...(repairBrief ? { repairBrief, incrementalVerifyHint } : {}),
          reviewKey: review.key, reviewer: review.agentId, branch: review.branch, sha: review.sha, sourceWorktree: cwd,
          status: review.status, verdict: review.verdict, incremental: Boolean(review.incremental), ...review.result, enqueuedAt: live.enqueuedAt, consumedAt,
        };
        return { text: JSON.stringify(result), structuredContent: result };
      }
      const wt = inspectWorktreeFast(input.cwd || agent.cwd);
      const repoRoot = wt?.primaryRoot ?? null;
      const cap = maxConcurrentWriters();
      const activeWriters = repoRoot ? store.countActiveWritersForRepo(repoRoot) : [];
      const activeAgents = store.listActiveAgents(repoRoot).filter((a) => a.inTurn);
      const now = Date.now();
      const coolingDown = Object.entries(readProviderHealth()).filter(([, v]) => typeof v.cooldownUntil === "number" && v.cooldownUntil > now).map(([pair, v]) => ({ pair, remainingSec: Math.ceil((v.cooldownUntil - now) / 1000), reason: v.reason || "" }));
      const boundChange = wt?.gitDir ? readBoundChange(wt.gitDir) : null;
      const leases = store.listLeases(wt?.wtRoot ?? null, Boolean(input.includeCompleted));
      const queuedTasks = store.listQueuedTasks(wt?.wtRoot ?? null, Boolean(input.includeCompleted));
      const queueDepth = queuedTasks.filter((q) => q.status === "queued").length;
      const reviewerPool = store.listReviews(repoRoot, true).filter((r) => r.status === "completed" && r.agentId).slice(0, 8)
        .map((r) => ({ branch: r.branch, sha: r.sha.slice(0, 7), agentId: r.agentId, provider: r.providerPair, verdict: r.verdict, round: r.round ?? 1, reviewerReused: Boolean(r.reviewerReused) }));
      const routing = classifyOrchestrationRoute(leases.length > 0 ? Math.max(4, leases.reduce((n, l) => n + l.scopes.length, 0)) : 0);
      const summary = {
        repoRoot, boundChange, routing, concurrency: { activeWriters: activeWriters.length, maxConcurrentWriters: cap }, queueDepth,
        queuedTasks: queuedTasks.map((q) => ({ slug: q.slug, status: q.status, role: q.role, dependsOn: q.dependsOn ?? [], scopes: q.scopes, queueWaitMs: q.queueWaitMs ?? null })),
        reviewerPool,
        leases: leases.map((l) => ({ slug: l.slug, branch: l.branch, role: l.role, status: l.status, agentId: l.agentId, scopes: l.scopes, ...(l.escapedFiles?.length ? { escapedFiles: l.escapedFiles } : {}) })),
        activeAgents: activeAgents.map((a) => ({ agentId: a.agentId, role: a.role, access: a.access, branch: a.branch, provider: a.providerPair, ...(a.writeScope?.length ? { writeScope: a.writeScope } : {}), ...(a.activeWorktree ? { activeWorktree: a.activeWorktree } : {}), ...(a.hasLocalEdits ? { hasLocalEdits: true } : {}), elapsedSec: Math.round((now - a.lastActivityAt) / 1000) })),
        coolingDownProviders: coolingDown,
      };
      const boundLabel = boundChange ? (boundChange.mode === "openspec" ? `${boundChange.change}${boundChange.strictTdd ? "[strict-tdd]" : ""}${boundChange.adoptedMidflight ? "[adopted]" : ""}${boundChange.amendmentCount ? `(amend:${boundChange.amendmentCount})` : ""}` : "none") : "unbound";
      const activeLeaseCount = store.listLeases(wt?.wtRoot ?? null, false).length || activeAgents.filter((a) => Array.isArray(a.writeScope) && a.writeScope.length > 0).length;
      return { text: `Wave status (${repoRoot || "global"}): writers ${activeWriters.length}/${cap}, activeLeases=${activeLeaseCount}, queueDepth=${queueDepth}, coolingDown=${coolingDown.length}, boundChange=${boundLabel}.`, structuredContent: summary };
    },
  });

  return [changeStartTool, waveDispatchTool, waveExtendLeaseTool, sliceReviewTool, waveStatusTool];
}
