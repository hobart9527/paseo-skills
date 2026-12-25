import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { defineAgentTool, execCommand, type AgentToolDefinition, type PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  REVIEW_BUDGET_CONVERGED_HARD_CAP,
  TASK_BRANCH_RE,
  canAllowNextReviewRound,
  countActiveBlockedReviews,
  getActiveBlockedReviewState,
  emitTelemetry,
  filterDirtyPorcelainText,
  inspectWorktreeFast,
  isProviderCoolingDown,
  isReviewSatisfiedAtSha,
  leaseScopesOverlap,
  listPassReviewShas,
  maxConcurrentWriters,
  normalizeLeaseScope,
  profilePair,
  readBoundChange,
  readJsonObject,
  readProviderHealth,
  readSharedAgentActiveWorktree,
  readTasksSummary,
  readIncrementalVerifyReceipt,
  readVerifyReceipt,
  realOr,
  resolveHealthyFallback,
  resolvePipelineHome,
  resolveProfileForRole,
  resolveProviderPair,
  writeAgentGuardFile,
  type WorktreeInspection,
} from "./config";
import { runPipelineJson, type MergeTrain } from "./merge-train";
import {
  archiveWorkspaceSafe,
  classifyOrchestrationRoute,
  dispatchLeasedWorker,
  dispatchReadOnlyWorker,
  getWarmReviewer,
  isConstrainedModuleGlob,
  isProviderHealthyForReuse,
  listImmediateReservations,
  providerFamily,
  releaseImmediateLease,
  reserveImmediateLease,
  selectProviderPair,
} from "./scheduler";
import type { ControlStateStore, QueuedWaveTask, TrackedSliceRecord } from "./state";

const DEFAULT_BRANCHES = new Set(["main", "master"]);

async function rollbackPreparedSlice(
  repoRoot: string,
  prep: { worktree: string; branch: string; guardPath?: string; createdWorktree?: boolean; createdBranch?: boolean },
): Promise<{ clearedGuard: boolean; removedWorktree: boolean; deletedBranch: boolean }> {
  let clearedGuard = false;
  let removedWorktree = false;
  let deletedBranch = false;
  const guardCandidates = new Set<string>();
  if (prep.guardPath) guardCandidates.add(prep.guardPath);
  const wt = inspectWorktreeFast(prep.worktree);
  if (wt?.gitDir) guardCandidates.add(path.join(wt.gitDir, "paseo-task-guard.json"));
  for (const file of guardCandidates) {
    try {
      if (fs.existsSync(file)) {
        fs.unlinkSync(file);
        clearedGuard = true;
      }
    } catch {}
  }
  if (prep.createdWorktree) {
    try {
      await execCommand("git", ["worktree", "remove", "--force", prep.worktree], { cwd: repoRoot, timeout: 10_000 });
      removedWorktree = true;
    } catch {}
  }
  if (prep.createdBranch) {
    try {
      await execCommand("git", ["branch", "-D", prep.branch], { cwd: repoRoot, timeout: 10_000 });
      deletedBranch = true;
    } catch {}
  }
  return { clearedGuard, removedWorktree, deletedBranch };
}

async function releaseSnapshotWorktree(
  sourceRoot: string,
  reviewWorktree: string,
  opts?: { paseo?: Parameters<typeof archiveWorkspaceSafe>[0]; workspaceId?: string | null },
): Promise<boolean> {
  await archiveWorkspaceSafe(opts?.paseo, opts?.workspaceId);
  try {
    await execCommand("git", ["worktree", "remove", reviewWorktree], { cwd: sourceRoot, timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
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

function canHandoffLandSlice(agent: PluginHookAgent, wt: WorktreeInspection, slice: TrackedSliceRecord, store: ControlStateStore): boolean {
  if (slice.parentAgentId === agent.id) return true;
  if (agent.background) return false;
  const callerLabels = (agent as { labels?: Record<string, string> }).labels;
  if (callerLabels?.["pipeline.slice"]) return false;
  const callerCtrl =
    agent.metadata && typeof agent.metadata["pipeline.control"] === "object" && agent.metadata["pipeline.control"]
      ? (agent.metadata["pipeline.control"] as Record<string, unknown>)
      : null;
  const callerTracked = store.getAgent(agent.id);
  const callerIsWorker =
    (Boolean(callerTracked?.sliceKey) && !callerTracked?.isOrchestrator) ||
    (Boolean(callerCtrl?.sliceKey) && callerCtrl?.isOrchestrator !== true);
  if (callerIsWorker) return false;
  const callerWt = agent.cwd ? inspectWorktreeFast(agent.cwd) : null;
  if (!callerWt) return false;
  if (callerWt.branch && TASK_BRANCH_RE.test(callerWt.branch)) return false;
  if (wt.branch && TASK_BRANCH_RE.test(wt.branch)) return false;
  if (realOr(callerWt.primaryRoot) !== realOr(slice.repoRoot) || realOr(wt.primaryRoot) !== realOr(slice.repoRoot)) return false;
  return Boolean(
    wt.isLinked &&
      wt.branch === slice.baseBranch &&
      !DEFAULT_BRANCHES.has(slice.baseBranch) &&
      !TASK_BRANCH_RE.test(slice.baseBranch),
  );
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

  for (const slice of store.listSlices(repoRoot, true)) {
    if (slice.branch !== branchName && slice.baseBranch !== branchName) continue;
    addPair(profilePair(resolveProfileForRole(slice.role)));
    if (slice.agentId) addPair(store.getAgent(slice.agentId)?.providerPair);
  }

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

function resolveRoleDispatchProfile(role: string, fallbackPair: string): {
  pair: string;
  modeId?: string;
  thinkingOptionId?: string;
} {
  const prof = resolveProfileForRole(role);
  let pair = profilePair(prof) || fallbackPair;
  let modeId = prof?.modeId;
  let thinkingOptionId = prof?.thinkingOptionId;
  if (isProviderCoolingDown(pair)) {
    const fb = resolveHealthyFallback(role, pair);
    if (fb) {
      pair = fb.pair;
      modeId = fb.profile?.modeId ?? modeId;
      thinkingOptionId = fb.profile?.thinkingOptionId ?? thinkingOptionId;
    }
  }
  return { pair, modeId, thinkingOptionId };
}

export function createPipelineTools(store: ControlStateStore, mergeTrain: MergeTrain): AgentToolDefinition[] {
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
      if (overlapFrozen.length > 0) {
        return {
          ok: false,
          res: {
            isError: true,
            text: `FROZEN_CONTRACT_IN_SCOPE: ${field} overlaps frozen OpenSpec change directory \`${frozenDir}\` (${overlapFrozen.join(", ")}). Edit contracts in the coordinator before dispatching workers.`,
            structuredContent: { ok: false, stage: "validate", reasonCode: "FROZEN_CONTRACT_IN_SCOPE", overlap: overlapFrozen },
          },
        };
      }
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
      if (baseBranch !== defBranch && !input.allowNonDefaultBase) {
        return {
          isError: true,
          text: `Refusing to branch feat/${input.slug} off non-default branch "${baseBranch}" without allowNonDefaultBase: true (default: "${defBranch}").`,
          structuredContent: { ok: false, stage: "validate", defaultBranch: defBranch, requestedBase: baseBranch },
        };
      }
      const cleanSlug = input.slug.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
      if (!cleanSlug) return { isError: true, text: `Invalid slug: ${input.slug}` };
      const size = input.size || "spec";
      const changeName = (input.change || cleanSlug).trim();
      if (size !== "lite" && !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(changeName)) {
        return {
          isError: true,
          text: `Invalid change name "${input.change}": must match /^[A-Za-z0-9][A-Za-z0-9._-]*$/ (no spaces or path separators).`,
          structuredContent: { ok: false, stage: "validate", change: input.change ?? null },
        };
      }
      const branch = `feat/${cleanSlug}`;
      const existingWtPath = await findWorktreeForBranch(primaryRoot, branch);
      const targetWt = existingWtPath
        ? realOr(existingWtPath)
        : path.resolve(input.path || path.join(path.dirname(primaryRoot), `${path.basename(primaryRoot)}-wt-${cleanSlug}`));

      if (!existingWtPath) {
        try {
          await execCommand("git", ["worktree", "add", "-q", "-b", branch, targetWt, baseBranch], {
            cwd: primaryRoot,
            timeout: 15_000,
          });
        } catch (err) {
          return {
            isError: true,
            text: `git worktree add failed for ${branch}: ${err instanceof Error ? err.message : String(err)}`,
            structuredContent: { ok: false, stage: "worktree" },
          };
        }
      }
      const realWt = realOr(targetWt);
      const hydrateRes = await runPipelineJson(["hydrate", realWt, "--json"], { cwd: realWt, timeout: 120_000, signal });
      let contractInfo: Record<string, unknown>;
      if (size === "lite") {
        const bindRes = await runPipelineJson(["bind-change", "--none", input.goal, "--cwd", realWt, "--json"], { cwd: realWt, timeout: 30_000, signal });
        contractInfo = { mode: "none", ok: bindRes.status === 0, reason: input.goal };
      } else {
        const prepRes = await runPipelineJson(
          ["prepare-author", `openspec/changes/${changeName}`, "--repo", realWt, "--schema", "paseo-tier2", "--scaffold", "--json"],
          { cwd: realWt, timeout: 60_000, signal },
        );
        const realWtInfo = inspectWorktreeFast(realWt);
        const existingBinding = realWtInfo?.gitDir ? readBoundChange(realWtInfo.gitDir) : null;
        // Only an already-validated binding for this exact change skips pending init;
        // Lite (`mode: "none"`) or pending/mismatched bindings must (re)establish the lock.
        const existingBound = Boolean(
          existingBinding
          && existingBinding.mode === "openspec"
          && existingBinding.change === changeName
          && existingBinding.pendingSpec !== true
          && existingBinding.specFrozen === true,
        );
        let pendingEstablished = existingBound;
        if (!existingBound) {
          const bindRes = await runPipelineJson(["bind-change", changeName, "--pending", "--cwd", realWt, "--json"], {
            cwd: realWt,
            timeout: 30_000,
            signal,
          });
          const persisted = realWtInfo?.gitDir ? readBoundChange(realWtInfo.gitDir) : null;
          pendingEstablished = Boolean(
            bindRes.status === 0
            && persisted
            && persisted.mode === "openspec"
            && persisted.change === changeName
            && persisted.pendingSpec === true,
          );
          if (!pendingEstablished) {
            return {
              isError: true,
              text: `Failed to establish pendingSpec contract lock for "${changeName}" (bind-change --pending exited ${bindRes.status}). Refusing to report an unlocked worktree.`,
              structuredContent: { ok: false, stage: "bind", change: changeName, bindStatus: bindRes.status, worktree: realWt },
            };
          }
        }
        contractInfo = {
          mode: "openspec",
          change: changeName,
          pendingSpec: !existingBound ? pendingEstablished : false,
          ok: prepRes.status === 0,
          baselineFactsPath: prepRes.data?.baselineFactsPath ?? null,
          nextStep: `Fill ## Verified Code Facts in openspec/changes/${changeName}/baseline-facts.md, edit specs/tasks if needed, then run \`pipeline-run.mjs bind-change ${changeName} --cwd ${JSON.stringify(realWt)}\`. Non-openspec edits are locked until bind-change passes.`,
        };
      }

      let workspaceId: string | null = null;
      try {
        const ws = await paseo.workspaces.open(realWt);
        workspaceId = ws.id;
      } catch {}

      store.touchAgent(agent.id, { activeWorktree: realWt, activeWorktreeUpdatedAt: Date.now(), hasLocalEdits: false });
      const routing = classifyOrchestrationRoute(size === "lite" ? 3 : 4);
      emitTelemetry({ event: "change_start", verdict: size, ok: true, branch, base: baseBranch, dispatchMode: routing.mode, cwd: realWt });

      return {
        text: `Started Change \`${branch}\` (base \`${baseBranch}\`) at \`${realWt}\` [${size}]${hydrateRes.data?.ok ? " (hydrated)" : ""} [route: ${routing.mode}].${size === "spec" ? ` Next: ${String(contractInfo.nextStep)}` : " Bound as Tier 2-Lite; ready to build and verify."}`,
        structuredContent: {
          ok: true,
          branch,
          base: baseBranch,
          worktree: realWt,
          workspaceId,
          size,
          routing,
          hydrated: hydrateRes.data ?? null,
          contract: contractInfo,
        },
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
      tasks: z.array(LeaseTaskSchema).min(1).optional().describe("Optional batch DAG tasks (writers and/or read-only chanpin) sharing this worktree"),
      cwd: z.string().optional().describe("Target feature worktree directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent, paseo }) {
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      if (!wt) return { isError: true, text: `Not a git repository: ${targetCwd}` };

      const rawTasks = input.tasks?.length
        ? input.tasks
        : (input.slug && input.goal && (input.role === "chanpin" || input.scope?.length)
            ? [{ slug: input.slug, goal: input.goal, scope: input.scope, role: input.role, verify: input.verify, change: input.change, task: input.task, dependsOn: input.dependsOn }]
            : []);
      if (!rawTasks.length) {
        return { isError: true, text: "wave_dispatch requires either { slug, goal, scope } (or role: 'chanpin' with omitted scope) or { tasks: [...] }." };
      }

      const bound = readBoundChange(wt.gitDir);
      const isBatch = Boolean(input.tasks?.length);
      type ValidatedWriterTask = { slug: string; goal: string; scopes: string[]; role: "gongbu" | "gaogong" | "jiangzuo" | "ceshi"; verify?: string[]; change: string | null; task?: string; dependsOn: string[] };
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
        validated.push({ slug: t.slug, goal: t.goal, scopes: checked.scopes, role, verify: t.verify, change: effectiveChange, task: t.task, dependsOn: t.dependsOn ?? [] });
      }

      if (validated.length > 0 && (!wt.branch || DEFAULT_BRANCHES.has(wt.branch))) {
        return { isError: true, text: `wave_dispatch requires a non-default feature branch worktree (got ${wt.branch || "detached"}).` };
      }

      const dispatched: Array<Record<string, unknown>> = [];
      const queued: Array<Record<string, unknown>> = [];

      // Dispatch parallel read-only chanpin recon tasks immediately (no writer slots, no leases, no write guards).
      if (readerTasks.length > 0) {
        const batchId = `recon-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const readerResults = await Promise.all(
          readerTasks.map((item) => dispatchReadOnlyWorker({ store, paseo, parentAgentId: agent.id, wt, item, batchId })),
        );
        for (let i = 0; i < readerResults.length; i += 1) {
          const res = readerResults[i];
          if (res.ok) dispatched.push(res);
          else {
            if (!isBatch && validated.length === 0 && readerTasks.length === 1) {
              return { isError: true, text: res.error || "Failed to dispatch read-only chanpin agent.", structuredContent: res };
            }
            queued.push({ slug: readerTasks[i].slug, status: "failed", error: res.error });
          }
        }
      }

      const cap = maxConcurrentWriters();
      const normRepo = realOr(wt.primaryRoot);
      const normWt = realOr(wt.wtRoot);
      const activeLeases = store.listLeases(wt.wtRoot, false);
      const activeReservedHere = listImmediateReservations(wt.primaryRoot).filter((r) => realOr(r.worktree) === normWt);
      // Preserve explicit error for immediate overlapping single-task dispatches with no dependencies.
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
      const doneSlugs = new Set([
        ...store.listQueuedTasks(wt.wtRoot, true).filter((q) => q.status === "completed").map((q) => q.slug),
        ...store.listLeases(wt.wtRoot, true).filter((l) => l.status === "completed").map((l) => l.slug),
      ]);

      for (const item of validated) {
        // Synchronously evaluate AND reserve before any await so concurrent wave_dispatch calls cannot bypass cap or scope overlap.
        const activeWriters = store.countActiveWritersForRepo(wt.primaryRoot);
        const repoActiveLeases = store.listLeases(null, false).filter((l) => realOr(l.repoRoot) === normRepo);
        const repoReserved = listImmediateReservations(wt.primaryRoot);
        const repoDispatched = store.listQueuedTasks(null, false).filter((q) => realOr(q.repoRoot) === normRepo && q.status === "dispatched");
        const unmaterialized = repoDispatched.filter((q) => !repoActiveLeases.some((l) => realOr(l.worktree) === realOr(q.worktree) && l.slug === q.slug));
        const curActiveScopes = [
          ...repoActiveLeases.filter((l) => realOr(l.worktree) === normWt).map((l) => l.scopes),
          ...repoReserved.filter((r) => realOr(r.worktree) === normWt).map((r) => r.scopes),
        ];
        const depsReady = item.dependsOn.every((dep) => doneSlugs.has(dep));
        const hasOverlap = curActiveScopes.some((sc) => leaseScopesOverlap(item.scopes, sc).length > 0);
        const slotsFree = Math.max(activeWriters.length, repoActiveLeases.length + unmaterialized.length + repoReserved.length) < cap;
        if (!depsReady || !slotsFree || hasOverlap) {
          const qKey = store.queueKey(wt.wtRoot, item.slug);
          const qTask: QueuedWaveTask = {
            key: qKey,
            slug: item.slug,
            repoRoot: wt.primaryRoot,
            worktree: wt.wtRoot,
            gitDir: wt.gitDir,
            branch: wt.branch || "HEAD",
            role: item.role,
            goal: item.goal,
            scopes: item.scopes,
            verify: item.verify,
            change: item.change,
            task: item.task ?? null,
            dependsOn: item.dependsOn,
            parentAgentId: agent.id,
            status: "queued",
            enqueuedAt: now,
            updatedAt: now,
          };
          store.upsertQueuedTask(qTask);
          queued.push({ slug: item.slug, queueKey: qKey, status: "queued", dependsOn: item.dependsOn, reason: !depsReady ? "dependencies" : (!slotsFree ? "backpressure" : "scope-wait") });
          emitTelemetry({ event: "wave_dispatch", dispatchMode: "queued_dag", delegated: true, queueWaitMs: 0, slug: item.slug, cwd: wt.wtRoot });
          continue;
        }
        const resId = reserveImmediateLease({ repoRoot: wt.primaryRoot, worktree: wt.wtRoot, slug: item.slug, scopes: item.scopes });
        let res;
        try {
          res = await dispatchLeasedWorker({ store, paseo, parentAgentId: agent.id, wt, bound, item, enqueuedAt: now });
        } finally {
          releaseImmediateLease(resId);
        }
        if (!res.ok) {
          if (!isBatch) return { isError: true, text: res.error || "Failed to dispatch leased worker.", structuredContent: res };
          queued.push({ slug: item.slug, status: "failed", error: res.error });
          continue;
        }
        dispatched.push(res);
      }

      if (!isBatch && dispatched.length === 1) {
        const d = dispatched[0];
        if (d.role === "chanpin") {
          return {
            text: `Dispatched read-only chanpin recon \`${String(d.slug)}\` on \`${wt.branch || "HEAD"}\` (${String(d.provider)}, mode=${String(d.modeId || "read-only")}), agentId=${String(d.agentId)}. No writer slot or file lease used; coordinator will be woken on completion.`,
            structuredContent: d,
          };
        }
        return {
          text: `Dispatched same-worktree file lease \`${String(d.slug)}\` on \`${wt.branch}\` (${(d.scopes as string[]).join(", ")}) to ${String(d.role)} (${String(d.provider)}), agentId=${String(d.agentId)}. Coordinator will be woken when the wave completes.`,
          structuredContent: d,
        };
      }
      const totalQueue = store.listQueuedTasks(wt.wtRoot, false).filter((t) => t.status === "queued").length;
      const displayBranch = wt.branch || "HEAD";
      return {
        text: `Wave scheduled on \`${displayBranch}\`: dispatched=${dispatched.length}, queued=${queued.length} (queueDepth=${totalQueue}, cap=${cap}). Ready queued tasks drain automatically on slot release.`,
        structuredContent: { ok: true, branch: displayBranch, worktree: wt.wtRoot, dispatched, queued, queueDepth: totalQueue, dispatchMode: queued.length > 0 ? "queued_dag" : "direct_lease" },
      };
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
  const sliceDispatchTool = defineAgentTool({
    name: "slice_dispatch",
    title: "[Fallback] Dispatch Isolated Slice Worktree",
    description:
      "[Fallback] Optional isolated slice/* worktree dispatch: use ONLY for mutually exclusive environments (conflicting builds/ports/DBs) or --strict-tdd ceshi Red slices. Default work stays in 1 feat/* worktree (use change_start -> wave_dispatch). Never split review-fix into parallel slices.",
    input: z.strictObject({
      slug: z.string().min(1).max(48).describe("Short kebab-case slice identifier"),
      goal: z.string().min(1).describe("Concrete objective for the worker"),
      scope: z.array(z.string().min(1)).min(1).describe("Frozen Write scope paths (relative to repo root)"),
      role: z.enum(["gongbu", "gaogong", "jiangzuo", "ceshi"]).optional().describe("Implementer or Red oracle role (default: gongbu; use ceshi for test-only Red slices)"),
      change: z.string().optional().describe("OpenSpec change name to bind and strictly validate; defaults to the unique active/branch change"),
      task: z.string().optional().describe("Task ID (e.g. T-01) inside the bound OpenSpec change to inline into the worker brief"),
      base: z.string().optional().describe("Base branch (default: current feature branch or default branch)"),
      verify: z.array(z.string().min(1)).optional().describe("Explicit verify command(s)"),
      contractNone: z.string().min(1).optional().describe("Explicit reason to bypass the Tier 2-Spec contract gate for mechanical/refactor slices"),
      autoLand: z.boolean().optional().describe("Automatically enqueue onto the repo Merge Train when worker finishes with clean commits (default: true on linked feature worktree; pass false to opt out)"),
      cwd: z.string().optional().describe("Repository or worktree directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent, paseo, signal }) {
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      if (!wt) return { isError: true, text: `Not a git repository: ${targetCwd}` };

      const canAutoLand = Boolean(
        wt.isLinked &&
          wt.branch &&
          !["main", "master"].includes(wt.branch) &&
          !wt.branch.startsWith("slice/") &&
          (!input.base || input.base === wt.branch),
      );
      const effectiveAutoLand = input.autoLand ?? canAutoLand;
      if (input.autoLand === true && !canAutoLand) {
        return { isError: true, text: "Auto-land requires a linked feature worktree and its current branch." };
      }
      const cap = maxConcurrentWriters();
      const activeWriters = store.countActiveWritersForRepo(wt.primaryRoot);
      if (activeWriters.length >= cap) {
        const names = activeWriters.map((a) => a.branch || a.agentId.slice(0, 8)).join(", ");
        return {
          isError: true,
          text: `Concurrent writer cap (${cap}) reached for ${wt.primaryRoot} (active: ${names}). Wait for an active slice to finish.`,
          structuredContent: { ok: false, stage: "concurrency-cap", cap, active: activeWriters.map((a) => a.branch || a.agentId) },
        };
      }

      const role = input.role || "gongbu";
      const args = ["dispatch-slice", input.slug, "--goal", input.goal, "--role", role, "--prepare-only", "--cwd", targetCwd, "--json"];
      for (const s of input.scope) args.push("--scope", s);
      if (input.base) args.push("--base", input.base);
      if (input.change) args.push("--change", input.change);
      if (input.task) args.push("--task", input.task);
      if (input.contractNone) args.push("--contract-none", input.contractNone);
      if (effectiveAutoLand) args.push("--feature-only");
      for (const v of input.verify ?? []) args.push("--verify", v);

      const prepRes = await runPipelineJson(args, { cwd: targetCwd, timeout: 60_000, signal });
      const prep = prepRes.data || {};
      if (prepRes.status !== 0 || prep.ok !== true) {
        return {
          isError: true,
          text: String(prep.error || prepRes.stderr || "dispatch-slice prepare failed"),
          structuredContent: { ok: false, code: prepRes.status, ...prep },
        };
      }

      const worktreePath = String(prep.worktree);
      const branch = String(prep.branch);
      const baseBranch = String(prep.base);
      const payload = (prep.createAgentPayload || {}) as {
        title?: string;
        initialPrompt?: string;
        labels?: Record<string, string>;
      };

      const { pair, modeId, thinkingOptionId } = resolveRoleDispatchProfile(role, "claude/flash");
      const prepRollbackInfo = {
        worktree: worktreePath,
        branch,
        guardPath: typeof prep.guardPath === "string" ? prep.guardPath : undefined,
        createdWorktree: prep.createdWorktree === true,
        createdBranch: prep.createdBranch === true,
      };

      let workspaceId: string | null = null;
      let ws;
      try {
        ws = await paseo.workspaces.open(worktreePath);
        workspaceId = ws.id;
      } catch (err) {
        const rollback = await rollbackPreparedSlice(wt.primaryRoot, prepRollbackInfo);
        return {
          isError: true,
          text: `Failed to open Paseo workspace for ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
          structuredContent: { ok: false, stage: "workspace-open", rollback },
        };
      }

      const sliceKey = store.sliceKey(wt.primaryRoot, branch);
      let created;
      try {
        created = await ws.agents.create({
          config: {
            provider: pair,
            ...(modeId ? { modeId } : {}),
            ...(thinkingOptionId ? { thinkingOptionId } : {}),
          },
          parent: agent.id,
          title: payload.title || `[Slice] ${role} ${input.slug}`,
          prompt: payload.initialPrompt || input.goal,
          labels: {
            ...(payload.labels || {}),
            "pipeline.slice": input.slug,
            "pipeline.role": role,
          },
          metadata: {
            "pipeline.control": {
              via: "slice_dispatch",
              role,
              access: "writer",
              isOrchestrator: false,
              providerPair: pair,
              repoRoot: wt.primaryRoot,
              wtRoot: worktreePath,
              branch,
              sliceKey,
            },
          },
        });
      } catch (err) {
        const rollback = await rollbackPreparedSlice(wt.primaryRoot, prepRollbackInfo);
        return {
          isError: true,
          text: `Failed to create slice worker agent for ${branch}: ${err instanceof Error ? err.message : String(err)}`,
          structuredContent: { ok: false, stage: "agent-create", rollback },
        };
      }

      const now = Date.now();
      store.upsertSlice({
        key: sliceKey,
        slug: input.slug,
        repoRoot: wt.primaryRoot,
        branch,
        baseBranch,
        worktree: worktreePath,
        workspaceId: workspaceId || created.workspaceId,
        role,
        scopes: Array.isArray(prep.scopes) ? (prep.scopes as string[]) : input.scope,
        readScopes: Array.isArray(prep.readScopes) ? (prep.readScopes as string[]) : [],
        agentId: created.id,
        parentAgentId: agent.id,
        status: "running",
        autoLand: effectiveAutoLand,
        verify: input.verify?.length ? input.verify : (Array.isArray(prep.verifyCommands) ? (prep.verifyCommands as string[]) : []),
        createdAt: now,
        updatedAt: now,
      });

      emitTelemetry({ event: "slice_dispatch", verdict: "plugin_1hop_dispatched", tier: "2", ok: true, cwd: wt.primaryRoot });

      const result = {
        ok: true,
        slug: input.slug,
        change: prep.change ?? null,
        task: prep.task ?? null,
        scenarios: prep.scenarios ?? [],
        branch,
        base: baseBranch,
        worktree: worktreePath,
        workspaceId: workspaceId || created.workspaceId,
        agentId: created.id,
        provider: pair,
        scopes: prep.scopes ?? input.scope,
        readScopes: prep.readScopes ?? [],
        autoLand: effectiveAutoLand,
        advisories: prep.advisories ?? [],
      };
      return {
        text: `Dispatched slice \`${input.slug}\` (${branch} <- ${baseBranch}) to ${role} (${pair}), agentId=${created.id}${effectiveAutoLand ? " [auto-land enabled]" : ""}.`,
        structuredContent: result,
      };
    },
  });

  const sliceLandTool = defineAgentTool({
    name: "slice_land",
    title: "[Fallback] Land Isolated Slice via Merge Train",
    description:
      "[Fallback] Queue an isolated slice/* branch onto the per-repository serialized Merge Train (only for slices created via slice_dispatch). Default feat/* waves commit directly in the shared worktree.",
    input: z.strictObject({
      branch: z.string().min(1).describe("Slice branch name (e.g. slice/my-slice)"),
      base: z.string().optional().describe("Base branch to land into"),
      verify: z.array(z.string().min(1)).optional().describe("Explicit verify command(s)"),
      autoVerify: z.boolean().optional().describe("Auto-discover verification commands (default: true)"),
      autoReview: z.boolean().optional().describe("Run automated review gate if risk-scan requires it"),
      noArchive: z.boolean().optional().describe("Skip archiving OpenSpec change"),
      async: z.boolean().optional().describe("Return immediately once queued and notify caller via queued message on finish"),
      cwd: z.string().optional().describe("Repository or worktree directory (default: caller agent cwd)"),
    }),
    async execute(input, { agent, paseo, signal }) {
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      if (!wt) return { isError: true, text: `Not a git repository: ${targetCwd}` };

      const sliceKey = store.sliceKey(wt.primaryRoot, input.branch);
      const slice = store.getSlice(sliceKey);
      if (
        !slice ||
        !canHandoffLandSlice(agent, wt, slice, store) ||
        (input.base && input.base !== slice.baseBranch) ||
        !["ready_to_land", "failed"].includes(slice.status) ||
        store.findActiveInWorktree(slice.worktree).length
      ) {
        return { isError: true, text: "Only inactive, owned or handoff-eligible slices may land into their recorded feature base." };
      }
      const { position, promise } = mergeTrain.enqueue(
        {
          repoRoot: wt.primaryRoot,
          branch: input.branch,
          baseBranch: slice.baseBranch,
          verify: input.verify ?? slice.verify,
          autoVerify: input.autoVerify,
          autoReview: input.autoReview,
          noArchive: input.noArchive,
          parentAgentId: input.async ? agent.id : null,
          sliceKey,
        },
        paseo,
        input.async ? undefined : signal,
      );

      if (input.async) {
        return {
          text: `Queued \`${input.branch}\` onto Merge Train for ${wt.primaryRoot} (position #${position}). Caller will be notified via queued message upon completion.`,
          structuredContent: { ok: true, queued: true, position, branch: input.branch },
        };
      }

      const res = await promise;
      return {
        isError: !res.ok,
        text: res.ok
          ? `Landed \`${res.branch}\` -> \`${res.base || "base"}\` @ \`${res.mergedSha?.slice(0, 7) || "HEAD"}\`${res.cleanup?.removedWorktree ? " (cleaned up)" : ""}.`
          : `Failed landing \`${res.branch}\` (${res.stage || "land-slice"}, code ${res.code}): ${res.error}`,
        structuredContent: res,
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
      if (!targetBranch) {
        return {
          isError: true,
          text: `Review snapshot requires a committed named branch (HEAD is detached in ${initialWt.wtRoot}).`,
          structuredContent: { ok: false, stage: "validate" },
        };
      }

      const branchReservationKey = store.sliceKey(initialWt.primaryRoot, targetBranch);
      if (inFlightReviews.has(branchReservationKey)) {
        return {
          isError: true,
          text: `A review dispatch is already in progress for \`${targetBranch}\`. Wait for it to finish before retrying slice_review.`,
          structuredContent: { ok: false, stage: "review-in-progress", branch: targetBranch },
        };
      }
      const existingActiveReview = store
        .listReviews(initialWt.primaryRoot, false)
        .find((r) => r.status === "running" && r.branch === targetBranch);
      if (existingActiveReview) {
        return {
          isError: true,
          text: `A review is already running for \`${targetBranch}\` @ \`${existingActiveReview.sha.slice(0, 7)}\` (agentId=${existingActiveReview.agentId ?? "unknown"}). Wait for it to finish or cancel it before retrying slice_review.`,
          structuredContent: {
            ok: false,
            stage: "review-in-progress",
            agentId: existingActiveReview.agentId,
            sha: existingActiveReview.sha,
            reviewWorktree: existingActiveReview.reviewWorktree,
          },
        };
      }

      inFlightReviews.add(branchReservationKey);
      try {
      let sourceWt = initialWt;
      if (input.branch && initialWt.branch !== input.branch) {
        const matchPath = await findWorktreeForBranch(initialWt.primaryRoot, input.branch);
        const matchWt = matchPath ? inspectWorktreeFast(matchPath) : null;
        if (!matchWt) {
          return {
            isError: true,
            text: `Branch \`${input.branch}\` is not checked out in any worktree of ${initialWt.primaryRoot}.`,
            structuredContent: { ok: false, stage: "validate" },
          };
        }
        sourceWt = matchWt;
      }

      const branchName = targetBranch;

      let statusOut = "";
      try {
        statusOut = (
          await execCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
            cwd: sourceWt.wtRoot,
            timeout: 5_000,
          })
        ).stdout;
      } catch (err) {
        return {
          isError: true,
          text: `Failed to inspect git status in ${sourceWt.wtRoot}: ${err instanceof Error ? err.message : String(err)}`,
          structuredContent: { ok: false, stage: "validate" },
        };
      }
      const dirtyState = filterDirtyPorcelainText(statusOut);
      if (dirtyState.realDirtyLines.length > 0) {
        return {
          isError: true,
          text: `Worktree ${sourceWt.wtRoot} is dirty (${dirtyState.realDirtyLines.length} file(s)). Commit or clean changes before dispatching slice_review.`,
          structuredContent: { ok: false, stage: "dirty-worktree", files: dirtyState.realDirtyLines.slice(0, 8) },
        };
      }

      let headSha = "";
      let tip = "";
      try {
        headSha = (await execCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout.trim();
        tip = input.sha
          ? (await execCommand("git", ["rev-parse", "--verify", `${input.sha}^{commit}`], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout.trim()
          : headSha;
      } catch (err) {
        return {
          isError: true,
          text: `Cannot resolve review commit ${input.sha || "HEAD"} in ${sourceWt.wtRoot}: ${err instanceof Error ? err.message : String(err)}`,
          structuredContent: { ok: false, stage: "validate" },
        };
      }
      if (tip !== headSha) {
        return {
          isError: true,
          text: `Review snapshot requires HEAD (${headSha.slice(0, 7)}) to match requested sha (${tip.slice(0, 7)}) on \`${branchName}\`.`,
          structuredContent: { ok: false, stage: "sha-mismatch", headSha, sha: tip },
        };
      }

      const candidateReviewKey = store.reviewKey(sourceWt.primaryRoot, branchName, tip);
      const activeReview = store
        .listReviews(sourceWt.primaryRoot, false)
        .find((r) => r.status === "running" && (r.key === candidateReviewKey || r.branch === branchName));
      if (activeReview) {
        return {
          isError: true,
          text: `A review is already running for \`${branchName}\` @ \`${activeReview.sha.slice(0, 7)}\` (agentId=${activeReview.agentId ?? "unknown"}). Wait for it to finish or cancel it before retrying slice_review.`,
          structuredContent: {
            ok: false,
            stage: "review-in-progress",
            agentId: activeReview.agentId,
            sha: activeReview.sha,
            reviewWorktree: activeReview.reviewWorktree,
          },
        };
      }

      const baseRef = input.base || (await resolveDefaultBaseBranch(sourceWt.primaryRoot));
      if (!baseRef) {
        return {
          isError: true,
          text: `Cannot determine default base branch for ${sourceWt.primaryRoot}; pass \`base\` explicitly.`,
          structuredContent: { ok: false, stage: "validate" },
        };
      }
      let baseSha = "";
      try {
        baseSha = (await execCommand("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout.trim();
      } catch {
        return {
          isError: true,
          text: `Cannot resolve base ref \`${baseRef}\` in ${sourceWt.wtRoot}.`,
          structuredContent: { ok: false, stage: "validate" },
        };
      }

      const blockedState = getActiveBlockedReviewState({ ...sourceWt, branch: branchName }, "tier2");
      const blockedRounds = blockedState.count;
      const reviewRound = blockedRounds + 1;
      const roundCheck = canAllowNextReviewRound(blockedState, { sha: tip, extraRound: input.extraRound === true });
      const allowExtra = roundCheck.mode === "extra";
      if (!roundCheck.allowed) {
        return {
          isError: true,
          text: blockedRounds >= REVIEW_BUDGET_CONVERGED_HARD_CAP
            ? `Tier 2 review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached on \`${branchName}\` (${blockedRounds} recorded BLOCKED verdicts). Ask the user to choose Accept (HUMAN_ACCEPT with explicit --reason) or Abort/re-scope.`
            : input.extraRound === true
              ? `Cannot run extra review round on \`${branchName}\` @ \`${tip.slice(0, 7)}\`: requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits (active BLOCKED=${blockedRounds}). Ask the user to choose Accept (HUMAN_ACCEPT with explicit --reason) or Abort.`
              : `Tier 2 review budget exhausted on \`${branchName}\` (${blockedRounds} recorded BLOCKED verdicts; not strictly converging to 0 P0 and <=1 P1). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason quoting user approval), (B) +1 extra review round on a new repair SHA (extraRound: true), or (C) Abort.`,
          structuredContent: { ok: false, stage: "review-budget", branch: branchName, blockedRounds, converging: blockedState.converging, effectiveMax: blockedState.effectiveMax },
        };
      }

      const excludedPairs = await collectImplementerPairs(store, sourceWt.primaryRoot, sourceWt.wtRoot, branchName, baseRef, agent);
      const excludedSet = new Set(excludedPairs);
      const selectedReviewer = await selectProviderPair({
        paseo,
        role: "anchasi",
        excludedPairs,
        requireHeterogeneousFrom: excludedPairs,
        fallbackPair: "codex/gpt-5",
      });
      if (!selectedReviewer) {
        return {
          isError: true,
          text: `No healthy heterogeneous reviewer provider available for \`${branchName}\` (excluded implementer pairs: ${excludedPairs.join(", ") || "none"}).`,
          structuredContent: { ok: false, stage: "heterogeneity", excludedPairs },
        };
      }
      let pair = selectedReviewer.pair;
      let modeId = selectedReviewer.modeId;
      let thinkingOptionId = selectedReviewer.thinkingOptionId;
      // Look up most recent completed BLOCKED review for this branch to enable warm delta recheck.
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
          return {
            isError: true,
            text: `Unchecked task(s) remain in \`openspec/changes/${effectiveChange}/tasks.md\`: ${tasksSummary.unchecked.join(", ")}. Mark completed tasks [x] and commit before final slice_review (so HEAD does not drift after PASS), or pass \`incremental: true\` for a mid-intent Phase checkpoint review.`,
            structuredContent: { ok: false, stage: "pre-review-tasks", uncheckedTasks: tasksSummary.unchecked },
          };
        }
        const ccRes = await runPipelineJson(
          ["contract-check", "--change", effectiveChange, "--base", baseRef, "--closure", "--cwd", sourceWt.wtRoot, "--json"],
          { cwd: sourceWt.wtRoot, timeout: 15_000, signal },
        );
        const closureObj = ccRes.data?.closure && typeof ccRes.data.closure === "object"
          ? (ccRes.data.closure as { ok?: boolean; untracedScenarios?: unknown; missingUiAcceptance?: boolean; error?: string })
          : null;
        const untraced = Array.isArray(closureObj?.untracedScenarios) ? (closureObj!.untracedScenarios as string[]) : [];
        if (ccRes.status !== 0 || ccRes.data?.ok !== true || !closureObj || closureObj.ok !== true) {
          return {
            isError: true,
            text: `Static closure check failed before slice_review: ${closureObj?.error || String(ccRes.stderr || ccRes.stdout).slice(0, 300) || "contract-check --closure failed"}. Complete test SCEN traceability, tasks closure, and UI acceptance evidence/waiver (committed cleanly) and re-run tier2-verify --closure before dispatching anchasi.`,
            structuredContent: { ok: false, stage: "pre-review-closure", untracedScenarios: untraced, missingUiAcceptance: Boolean(closureObj?.missingUiAcceptance) },
          };
        }
      }
      if (!isIncremental && bound) {
        const receipt = readVerifyReceipt(sourceWt.gitDir);
        let headTreeSha = "";
        try {
          headTreeSha = (await execCommand("git", ["rev-parse", "--verify", `${tip}^{tree}`], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout.trim();
        } catch {}
        const fullClosurePass = Boolean(
          receipt
          && receipt.allVerifyPassed === true
          && (bound.mode !== "openspec" || (receipt.closureRequested === true && receipt.closureOk === true)),
        );
        let receiptMatchesHead = fullClosurePass && (receipt!.tip === tip || (Boolean(headTreeSha) && receipt!.treeSha === headTreeSha));
        let hasAncestorFullClosure = false;
        if (!receiptMatchesHead && blockedRounds > 0 && fullClosurePass && receipt?.tip) {
          try {
            await execCommand("git", ["merge-base", "--is-ancestor", receipt.tip, tip], { cwd: sourceWt.wtRoot, timeout: 5_000 });
            hasAncestorFullClosure = true;
          } catch {}
          if (hasAncestorFullClosure) {
            const incReceipt = readIncrementalVerifyReceipt(sourceWt.gitDir);
            if (incReceipt && incReceipt.allVerifyPassed === true && (incReceipt.tip === tip || (Boolean(headTreeSha) && incReceipt.treeSha === headTreeSha))) {
              receiptMatchesHead = true;
            }
          }
        }
        if (!receiptMatchesHead) {
          const hint = hasAncestorFullClosure
            ? `An ancestor full closure PASS receipt exists at \`${receipt!.tip!.slice(0, 7)}\`: for R${reviewRound} recheck acceleration run \`pipeline-run.mjs tier2-verify ${baseRef} --auto-verify --incremental --cwd "${sourceWt.wtRoot}"\` (full \`--closure\` remains required before \`tier2-ship\` into main).`
            : `Run \`pipeline-run.mjs tier2-verify ${baseRef} --auto-verify --closure --cwd "${sourceWt.wtRoot}"\` before dispatching final slice_review, or pass \`incremental: true\` for a Phase checkpoint review.`;
          return {
            isError: true,
            text: `Verify-before-review gate: HEAD \`${tip.slice(0, 7)}\` on \`${branchName}\` has no matching \`tier2-verify\` PASS receipt. ${hint}`,
            structuredContent: { ok: false, stage: "pre-review-verify", sha: tip, base: baseRef },
          };
        }
      }

      let watermarkSha: string | null = null;
      if (input.sinceSha) {
        let resolvedSince = "";
        try {
          resolvedSince = (await execCommand("git", ["rev-parse", "--verify", `${input.sinceSha}^{commit}`], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout.trim();
        } catch {
          return {
            isError: true,
            text: `Cannot resolve sinceSha \`${input.sinceSha}\` in ${sourceWt.wtRoot}.`,
            structuredContent: { ok: false, stage: "validate" },
          };
        }
        if (resolvedSince !== tip && resolvedSince !== baseSha) {
          try {
            await execCommand("git", ["merge-base", "--is-ancestor", resolvedSince, tip], { cwd: sourceWt.wtRoot, timeout: 5_000 });
            watermarkSha = resolvedSince;
          } catch {
            return {
              isError: true,
              text: `sinceSha \`${resolvedSince.slice(0, 7)}\` is not an ancestor of \`${tip.slice(0, 7)}\`.`,
              structuredContent: { ok: false, stage: "validate" },
            };
          }
        }
      } else {
        const candidates = listPassReviewShas({ ...sourceWt, branch: branchName }, "tier2");
        for (let i = candidates.length - 1; i >= 0; i -= 1) {
          const cand = candidates[i];
          try {
            const fullCand = (await execCommand("git", ["rev-parse", "--verify", `${cand}^{commit}`], { cwd: sourceWt.wtRoot, timeout: 5_000 })).stdout.trim();
            if (!fullCand || fullCand === tip || fullCand === baseSha) continue;
            await execCommand("git", ["merge-base", "--is-ancestor", fullCand, tip], { cwd: sourceWt.wtRoot, timeout: 5_000 });
            if (baseSha) {
              await execCommand("git", ["merge-base", "--is-ancestor", baseSha, fullCand], { cwd: sourceWt.wtRoot, timeout: 5_000 });
            }
            watermarkSha = fullCand;
            break;
          } catch {}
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
          if (!st || st === "closed" || st === "error" || archived || typeof prevRef.send !== "function") {
            throw new Error(`prior reviewer unavailable (${st || "missing"})`);
          }
          await execCommand("git", ["checkout", "--detach", tip], { cwd: priorSnapDir, timeout: 10_000 });
          const checkedHead = (await execCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: priorSnapDir, timeout: 5_000 })).stdout.trim();
          if (checkedHead !== tip) throw new Error("detached checkout HEAD mismatch");
          const snapWtInfo = inspectWorktreeFast(priorSnapDir);
          if (snapWtInfo?.gitDir) {
            const guardPath = path.join(snapWtInfo.gitDir, "paseo-task-guard.json");
            const existingGuard = fs.existsSync(guardPath) ? JSON.parse(fs.readFileSync(guardPath, "utf8")) : {};
            const nextGuard = {
              ...existingGuard,
              version: 1,
              readOnly: true,
              role: "anchasi",
              taskId: `review:${tip}`,
              reviewBranch: branchName,
              reviewSource: existingGuard.reviewSource || sourceWt.wtRoot,
              reviewSha: tip,
              scopes: [],
              ...(allowExtra ? { extraRound: true } : {}),
              updatedAt: new Date().toISOString(),
            };
            if (!allowExtra) delete nextGuard.extraRound;
            fs.writeFileSync(guardPath, `${JSON.stringify(nextGuard, null, 2)}\n`, "utf8");
          }
          let fixDiff = "";
          try {
            fixDiff = (await execCommand("git", ["diff", "--unified=3", `${prevBlockedSha}..${tip}`], { cwd: sourceWt.wtRoot, timeout: 10_000 })).stdout.slice(0, 12_000);
          } catch {}
          const deltaPrompt = [
            `Read-only detached snapshot (ROUND ${reviewRound} DELTA RECHECK): ${priorSnapDir}`,
            `HEAD: ${tip} (previous BLOCKED SHA: ${prevBlockedSha.slice(0, 7)})`,
            `MANDATORY: Check ONLY the prior P0/P1 findings below and regressions inside \`${prevBlockedSha.slice(0, 7)}..${tip.slice(0, 7)}\`. Do NOT re-audit unrelated unchanged code. Do not switch refs or edit files.`,
            ...(priorFindingsText ? ["", "### Prior P0/P1 Findings", priorFindingsText] : []),
            ...(fixDiff ? ["", "### Fix Diff (prevSha..HEAD)", "```diff", fixDiff, "```"] : []),
            "",
            "First line: `PASS` | `BLOCKED` | `INCOMPLETE`",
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
          console.error("[pipeline-control] warm reviewer reuse fallback to cold start", {
            branch: branchName,
            priorAgentId: priorBlockedReview.agentId,
            providerPair: priorBlockedReview.providerPair,
            error: warmFallbackReason,
          });
          reusedAgentId = null;
          reviewerReused = false;
        }
      }

      if (!reusedAgentId) {
        // Cold-start fallback: clean up any lingering prior snapshot/workspace before creating the replacement snapshot.
        if (priorSnapDir && priorBlockedReview) {
          await releaseSnapshotWorktree(sourceWt.wtRoot, priorSnapDir, { paseo, workspaceId: priorBlockedReview.workspaceId });
        }
        let priorFindingsFile: string | null = null;
        if (prevBlockedSha && priorFindingsText) {
          try {
            const osMod = await import("node:os");
            priorFindingsFile = path.join(osMod.tmpdir(), `paseo-prior-findings-${Date.now()}-${process.pid}.md`);
            fs.writeFileSync(priorFindingsFile, priorFindingsText, "utf8");
          } catch {
            priorFindingsFile = null;
          }
        }
        const briefArgs = [
          "brief",
          "tier2-review",
          "--snapshot",
          "--sha",
          tip,
          "--base",
          baseRef,
          "--repo",
          sourceWt.wtRoot,
          ...(watermarkSha ? ["--since", watermarkSha] : []),
          ...(prevBlockedSha ? ["--prev-sha", prevBlockedSha] : []),
          ...(priorFindingsFile ? ["--findings", priorFindingsFile] : []),
          ...(isIncremental ? ["--incremental"] : []),
          ...(effectiveChange ? ["--change", effectiveChange] : []),
          ...(allowExtra ? ["--extra-round"] : []),
          "--json",
        ];
        let briefRes;
        try {
          briefRes = await runPipelineJson(briefArgs, { cwd: sourceWt.wtRoot, timeout: 60_000, signal });
        } finally {
          if (priorFindingsFile) try { fs.unlinkSync(priorFindingsFile); } catch {}
        }
        const briefData = briefRes.data || {};
        reviewWorktree = typeof briefData.reviewWorktree === "string" ? briefData.reviewWorktree : "";
        prompt = typeof briefData.prompt === "string" ? briefData.prompt : "";
        resolvedTip = typeof briefData.tip === "string" && briefData.tip ? briefData.tip : tip;
        baseShaOut = typeof briefData.base === "string" ? briefData.base : baseShaOut;
        if (briefRes.status !== 0 || !reviewWorktree || !prompt) {
          if (reviewWorktree) await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree);
          return {
            isError: true,
            text: briefRes.stderr.trim() || "Failed to prepare tier2-review snapshot brief.",
            structuredContent: { ok: false, stage: "snapshot-brief", code: briefRes.status },
          };
        }
      }

      let createdId: string;
      if (reusedAgentId) {
        createdId = reusedAgentId;
        store.touchAgent(reusedAgentId, { inTurn: true, stallHandled: false, wtRoot: reviewWorktree, cwd: reviewWorktree });
      } else {
        let ws;
        try {
          ws = await paseo.workspaces.open(reviewWorktree);
          workspaceId = ws.id;
        } catch (err) {
          const releasedSnapshot = await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree);
          return {
            isError: true,
            text: `Failed to open Paseo workspace for review snapshot ${reviewWorktree}: ${err instanceof Error ? err.message : String(err)}`,
            structuredContent: { ok: false, stage: "workspace-open", releasedSnapshot },
          };
        }

        let created;
        try {
          created = await ws.agents.create({
            config: {
              provider: pair,
              ...(modeId ? { modeId } : {}),
              ...(thinkingOptionId ? { thinkingOptionId } : {}),
            },
            parent: agent.id,
            title: `[Review] anchasi ${branchName} @ ${resolvedTip.slice(0, 7)}`.slice(0, 60),
            prompt,
            labels: {
              "pipeline.role": "anchasi",
              "pipeline.review": resolvedTip.slice(0, 7),
              ...(effectiveChange ? { "openspec.change": effectiveChange } : {}),
            },
            metadata: {
              "pipeline.control": {
                via: "slice_review",
                role: "anchasi",
                access: "reviewer",
                isOrchestrator: false,
                providerPair: pair,
                repoRoot: sourceWt.primaryRoot,
                wtRoot: reviewWorktree,
                branch: branchName,
                reviewKey,
                sha: resolvedTip,
              },
            },
          });
        } catch (err) {
          const releasedSnapshot = await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree, { paseo, workspaceId });
          return {
            isError: true,
            text: `Failed to dispatch anchasi reviewer for \`${branchName}\` @ \`${resolvedTip.slice(0, 7)}\`: ${err instanceof Error ? err.message : String(err)}`,
            structuredContent: { ok: false, stage: "agent-create", releasedSnapshot },
          };
        }
        createdId = created.id;
        workspaceId = workspaceId || created.workspaceId;
      }

      const now = Date.now();
      store.upsertReview({
        key: reviewKey,
        repoRoot: sourceWt.primaryRoot,
        sourceWorktree: sourceWt.wtRoot,
        reviewWorktree,
        workspaceId,
        branch: branchName,
        baseBranch: baseRef,
        sha: resolvedTip,
        change: effectiveChange,
        agentId: createdId,
        parentAgentId: agent.id,
        providerPair: pair,
        status: "running",
        round: reviewRound,
        reviewerReused,
        ...(reusedAgentId ? { reusedFromAgentId: reusedAgentId } : {}),
        ...(prevBlockedSha ? { prevSha: prevBlockedSha } : {}),
        ...(allowExtra ? { extraRound: true } : {}),
        ...(isIncremental ? { incremental: true } : {}),
        ...(watermarkSha ? { sinceSha: watermarkSha } : {}),
        createdAt: now,
        updatedAt: now,
      });

      emitTelemetry({
        event: "slice_review",
        verdict: isIncremental ? "plugin_1hop_incremental_dispatched" : "plugin_1hop_dispatched",
        tier: "2",
        ok: true,
        reviewRound,
        reviewerReused,
        ...(warmFallbackReason ? { warmFallbackReason: warmFallbackReason.slice(0, 200) } : {}),
        dispatchMode: reviewerReused ? "warm_recheck" : (prevBlockedSha ? "cold_delta_recheck" : "cold_initial"),
        delegated: true,
        cwd: sourceWt.primaryRoot,
      });

      const guidance = "When no independent work remains, end your turn without sleeping or polling. Automatic wake resumes the task; no user input required. On wake, call wave_status with consumeReviewAgentId once.";
      return {
        text: `Dispatched async ${isIncremental ? "Phase incremental " : ""}${reviewerReused ? `R${reviewRound} warm delta recheck ` : ""}review for \`${branchName}\` @ \`${resolvedTip.slice(0, 7)}\` (base \`${baseRef}\`${watermarkSha ? `, watermark \`${watermarkSha.slice(0, 7)}\`` : ""}${prevBlockedSha ? `, prev \`${prevBlockedSha.slice(0, 7)}\`` : ""}) to anchasi (${pair}), agentId=${createdId}. ${guidance}`,
        structuredContent: {
          ok: true,
          nextAction: "yield_turn",
          resume: "automatic",
          requiresUserInput: false,
          guidance,
          reviewKey,
          branch: branchName,
          base: baseRef,
          baseSha: baseShaOut,
          sha: resolvedTip,
          round: reviewRound,
          reviewerReused,
          ...(warmFallbackReason ? { warmFallbackReason: warmFallbackReason.slice(0, 200) } : {}),
          ...(prevBlockedSha ? { prevSha: prevBlockedSha } : {}),
          ...(isIncremental ? { incremental: true } : {}),
          ...(watermarkSha ? { sinceSha: watermarkSha } : {}),
          change: effectiveChange,
          sourceWorktree: sourceWt.wtRoot,
          reviewWorktree,
          workspaceId,
          agentId: createdId,
          provider: pair,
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
        store.updateReview(review.key, { consumedAt, result: undefined });
        const shellQuote = (arg: string) => (/^[\w./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`);
        const isFinalPass = !review.incremental && review.verdict === "PASS";
        const repair = review.verdict === "BLOCKED" && !review.result.budgetExhausted;
        const repairBrief = repair ? ["node", path.join(resolvePipelineHome(), "brief.mjs"), "repair", "--repo", cwd,
          ...(review.change ? ["--change", review.change] : []), "--base", review.baseBranch]
          .map(shellQuote).join(" ") : undefined;
        const nextAction = isFinalPass ? "ready_for_delivery_confirmation" : undefined;
        const proofOfWorkCommand = isFinalPass
          ? ["node", path.join(resolvePipelineHome(), "pipeline-run.mjs"), "proof-of-work", review.baseBranch, "--cwd", cwd]
            .map(shellQuote).join(" ")
          : undefined;
        const incrementalVerifyHint = repair
          ? `For R2/R3 fix rechecks (when an ancestor full closure receipt exists), run \`tier2-verify ${review.baseBranch} --auto-verify --incremental\` before re-running slice_review (full \`--closure\` remains required before \`tier2-ship\` into main).`
          : undefined;
        const result = {
          ok: true,
          ...(nextAction ? { nextAction } : {}),
          ...(proofOfWorkCommand ? { proofOfWorkCommand } : {}),
          ...(repairBrief ? { repairBrief } : {}),
          ...(incrementalVerifyHint ? { incrementalVerifyHint } : {}),
          reviewKey: review.key,
          reviewer: review.agentId,
          branch: review.branch,
          sha: review.sha,
          sourceWorktree: cwd,
          status: review.status,
          verdict: review.verdict,
          incremental: Boolean(review.incremental),
          ...review.result,
          enqueuedAt: live.enqueuedAt,
          consumedAt,
        };
        return { text: JSON.stringify(result), structuredContent: result };
      }
      const targetCwd = input.cwd || agent.cwd;
      const wt = inspectWorktreeFast(targetCwd);
      const repoRoot = wt?.primaryRoot ?? null;
      const cap = maxConcurrentWriters();
      const activeWriters = repoRoot ? store.countActiveWritersForRepo(repoRoot) : [];
      const slices = store.listSlices(repoRoot, Boolean(input.includeCompleted));
      const activeAgents = store.listActiveAgents(repoRoot).filter((a) => a.inTurn);
      const now = Date.now();
      const coolingDown = Object.entries(readProviderHealth())
        .filter(([, v]) => typeof v.cooldownUntil === "number" && v.cooldownUntil > now)
        .map(([pair, v]) => ({ pair, remainingSec: Math.ceil((v.cooldownUntil - now) / 1000), reason: v.reason || "" }));
      const boundChange = wt?.gitDir ? readBoundChange(wt.gitDir) : null;
      const leases = store.listLeases(wt?.wtRoot ?? null, Boolean(input.includeCompleted));
      const queuedTasks = store.listQueuedTasks(wt?.wtRoot ?? null, Boolean(input.includeCompleted));
      const queueDepth = queuedTasks.filter((q) => q.status === "queued").length;
      const reviewerPool = store.listReviews(repoRoot, true)
        .filter((r) => r.status === "completed" && r.agentId)
        .slice(0, 8)
        .map((r) => ({ branch: r.branch, sha: r.sha.slice(0, 7), agentId: r.agentId, provider: r.providerPair, verdict: r.verdict, round: r.round ?? 1, reviewerReused: Boolean(r.reviewerReused) }));
      const routing = classifyOrchestrationRoute(leases.length > 0 ? Math.max(4, leases.reduce((n, l) => n + l.scopes.length, 0)) : 0);

      const summary = {
        repoRoot,
        boundChange,
        routing,
        concurrency: { activeWriters: activeWriters.length, maxConcurrentWriters: cap },
        queueDepth,
        queuedTasks: queuedTasks.map((q) => ({ slug: q.slug, status: q.status, role: q.role, dependsOn: q.dependsOn ?? [], scopes: q.scopes, queueWaitMs: q.queueWaitMs ?? null })),
        reviewerPool,
        mergeTrainPending: repoRoot ? mergeTrain.queueDepth(repoRoot) : 0,
        leases: leases.map((l) => ({
          slug: l.slug,
          branch: l.branch,
          role: l.role,
          status: l.status,
          agentId: l.agentId,
          scopes: l.scopes,
          ...(l.escapedFiles?.length ? { escapedFiles: l.escapedFiles } : {}),
        })),
        slices: slices.map((s) => ({
          slug: s.slug,
          branch: s.branch,
          base: s.baseBranch,
          role: s.role,
          status: s.status,
          worktree: s.worktree,
          agentId: s.agentId,
          autoLand: s.autoLand,
          scopes: s.scopes,
          readScopes: s.readScopes,
          mergedSha: s.mergedSha ?? null,
          lastError: s.lastError ?? null,
        })),
        activeAgents: activeAgents.map((a) => ({
          agentId: a.agentId,
          role: a.role,
          access: a.access,
          branch: a.branch,
          provider: a.providerPair,
          ...(a.writeScope?.length ? { writeScope: a.writeScope } : {}),
          ...(a.activeWorktree ? { activeWorktree: a.activeWorktree } : {}),
          ...(a.hasLocalEdits ? { hasLocalEdits: true } : {}),
          elapsedSec: Math.round((now - a.lastActivityAt) / 1000),
        })),
        coolingDownProviders: coolingDown,
      };

      const boundLabel = boundChange
        ? boundChange.mode === "openspec"
          ? `${boundChange.change}${boundChange.strictTdd ? "[strict-tdd]" : ""}${boundChange.adoptedMidflight ? "[adopted]" : ""}${boundChange.amendmentCount ? `(amend:${boundChange.amendmentCount})` : ""}`
          : "none"
        : "unbound";
      const activeLeaseCount = store.listLeases(wt?.wtRoot ?? null, false).length || activeAgents.filter((a) => Array.isArray(a.writeScope) && a.writeScope.length > 0).length;
      return {
        text: `Wave status (${repoRoot || "global"}): writers ${activeWriters.length}/${cap}, activeLeases=${activeLeaseCount}, queueDepth=${queueDepth}, mergeQueue=${summary.mergeTrainPending}, trackedSlices=${slices.length}, coolingDown=${coolingDown.length}, boundChange=${boundLabel}.`,
        structuredContent: summary,
      };
    },
  });

  return [changeStartTool, waveDispatchTool, waveExtendLeaseTool, sliceReviewTool, waveStatusTool, sliceDispatchTool, sliceLandTool];
}
