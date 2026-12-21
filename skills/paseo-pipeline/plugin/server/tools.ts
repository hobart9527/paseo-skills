import fs from "node:fs";
import path from "node:path";
import { defineAgentTool, execCommand, type AgentToolDefinition, type PluginHookAgent } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  TASK_BRANCH_RE,
  countActiveBlockedReviews,
  getActiveBlockedReviewState,
  emitTelemetry,
  inspectWorktreeFast,
  isProviderCoolingDown,
  maxConcurrentWriters,
  profilePair,
  readBoundChange,
  readProviderHealth,
  realOr,
  resolveHealthyFallback,
  resolveProfileForRole,
  resolveProviderPair,
  type WorktreeInspection,
} from "./config";
import { runPipelineJson, type MergeTrain } from "./merge-train";
import type { ControlStateStore, TrackedSliceRecord } from "./state";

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

async function releaseSnapshotWorktree(sourceRoot: string, reviewWorktree: string): Promise<boolean> {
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

function collectImplementerPairs(
  store: ControlStateStore,
  repoRoot: string,
  branchName: string,
  caller: PluginHookAgent,
): string[] {
  const excluded = new Set<string>();
  const addPair = (pair: string | null | undefined) => {
    if (pair && pair.trim()) excluded.add(pair.trim());
  };

  for (const slice of store.listSlices(repoRoot, true)) {
    if (slice.branch !== branchName && slice.baseBranch !== branchName) continue;
    addPair(profilePair(resolveProfileForRole(slice.role)));
    if (slice.agentId) addPair(store.getAgent(slice.agentId)?.providerPair);
  }

  for (const tracked of store.listActiveAgents(repoRoot)) {
    if (tracked.isOrchestrator || tracked.access !== "writer") continue;
    if (tracked.branch === branchName || (tracked.branch && TASK_BRANCH_RE.test(tracked.branch))) {
      addPair(tracked.providerPair);
    }
  }

  const callerTracked = store.getAgent(caller.id);
  const callerWt = caller.cwd ? inspectWorktreeFast(caller.cwd) : null;
  const callerBranch = callerTracked?.branch ?? callerWt?.branch ?? null;
  const callerIsWriter = Boolean(callerTracked && !callerTracked.isOrchestrator && callerTracked.access === "writer");
  if (callerIsWriter && callerBranch === branchName) {
    addPair(callerTracked?.providerPair);
    if (caller.provider) {
      const model = (caller as { model?: string }).model;
      addPair(resolveProviderPair(caller.provider, model, callerTracked?.role));
    }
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
  const sliceDispatchTool = defineAgentTool({
    name: "slice_dispatch",
    title: "Dispatch Isolated Slice Worktree (Optional)",
    description:
      "Optional isolated slice/* worktree dispatch (ADR-0019): use ONLY for mutually exclusive environments (conflicting builds/ports/DBs) or --strict-tdd ceshi Red slices. Default work stays in 1 feat/* worktree (single writer or same-worktree disjoint file-lease waves). Never split review-fix into parallel slices.",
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
    title: "Land Tier 2 Slice via Merge Train",
    description:
      "Queue a slice branch onto the per-repository serialized Merge Train: runs cross-provider diff-scope audit, drift-safe tier2-verify, --ff-only merge, only into the tracked linked feature branch. Never deletes branches.",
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
      "Prepare a read-only detached review snapshot and dispatch an independent anchasi reviewer in 1 hop. Enforces clean committed HEAD and the 1+1 review budget before snapshot creation; auto-records verdict and notifies caller on completion.",
    input: z.strictObject({
      branch: z.string().min(1).optional().describe("Source branch to review (default: target worktree branch)"),
      base: z.string().min(1).optional().describe("Base branch or commit ref (default: repo default branch)"),
      sha: z.string().min(1).optional().describe("Commit SHA to review (default: clean HEAD)"),
      change: z.string().min(1).optional().describe("OpenSpec change name for spec/scenario verification"),
      extraRound: z.boolean().optional().describe("User-authorized +1 delta review round on a new repair SHA after 2 BLOCKED verdicts"),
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
      if (statusOut.trim().length > 0) {
        return {
          isError: true,
          text: `Worktree ${sourceWt.wtRoot} is dirty. Commit or clean changes before dispatching slice_review.`,
          structuredContent: { ok: false, stage: "dirty-worktree" },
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
      try {
        await execCommand("git", ["rev-parse", "--verify", `${baseRef}^{commit}`], { cwd: sourceWt.wtRoot, timeout: 5_000 });
      } catch {
        return {
          isError: true,
          text: `Cannot resolve base ref \`${baseRef}\` in ${sourceWt.wtRoot}.`,
          structuredContent: { ok: false, stage: "validate" },
        };
      }

      const blockedState = getActiveBlockedReviewState({ ...sourceWt, branch: branchName }, "tier2");
      const blockedRounds = blockedState.count;
      const allowExtra = input.extraRound === true && blockedRounds === 2 && !blockedState.shas.has(tip.toLowerCase());
      if (blockedRounds >= 2 && !allowExtra) {
        return {
          isError: true,
          text: input.extraRound === true
            ? `Cannot run extra review round on \`${branchName}\` @ \`${tip.slice(0, 7)}\`: requires exactly 2 prior BLOCKED verdicts and a new commit SHA distinct from prior BLOCKED commits (active BLOCKED=${blockedRounds}). Ask the user to choose Accept (HUMAN_ACCEPT with explicit --reason) or Abort.`
            : `Tier 2 review 1+1 budget (max 2 BLOCKED rounds) exhausted on \`${branchName}\` (${blockedRounds} recorded BLOCKED verdicts). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason quoting user approval), (B) +1 extra review round on a new repair SHA (extraRound: true), or (C) Abort.`,
          structuredContent: { ok: false, stage: "review-budget", branch: branchName, blockedRounds },
        };
      }

      const excludedPairs = collectImplementerPairs(store, sourceWt.primaryRoot, branchName, agent);
      const excludedSet = new Set(excludedPairs);
      const primaryProf = resolveProfileForRole("anchasi");
      const primaryPair = profilePair(primaryProf) || "codex/gpt-5";
      let pair = primaryPair;
      let modeId = primaryProf?.modeId;
      let thinkingOptionId = primaryProf?.thinkingOptionId;
      if (isProviderCoolingDown(primaryPair) || excludedSet.has(primaryPair)) {
        const fb = resolveHealthyFallback("anchasi", [primaryPair, ...excludedPairs]);
        if (!fb) {
          return {
            isError: true,
            text: `No healthy heterogeneous reviewer provider available for \`${branchName}\` (primary \`${primaryPair}\` unavailable/excluded; excluded implementer pairs: ${excludedPairs.join(", ") || "none"}).`,
            structuredContent: { ok: false, stage: "heterogeneity", excludedPairs },
          };
        }
        pair = fb.pair;
        modeId = fb.profile?.modeId ?? modeId;
        thinkingOptionId = fb.profile?.thinkingOptionId ?? thinkingOptionId;
      }

      const bound = readBoundChange(sourceWt.gitDir);
      const effectiveChange = input.change || (bound?.mode === "openspec" ? bound.change : null);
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
        ...(effectiveChange ? ["--change", effectiveChange] : []),
        ...(allowExtra ? ["--extra-round"] : []),
        "--json",
      ];
      const briefRes = await runPipelineJson(briefArgs, { cwd: sourceWt.wtRoot, timeout: 60_000, signal });
      const briefData = briefRes.data || {};
      const reviewWorktree = typeof briefData.reviewWorktree === "string" ? briefData.reviewWorktree : "";
      const prompt = typeof briefData.prompt === "string" ? briefData.prompt : "";
      const resolvedTip = typeof briefData.tip === "string" && briefData.tip ? briefData.tip : tip;
      if (briefRes.status !== 0 || !reviewWorktree || !prompt) {
        if (reviewWorktree) await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree);
        return {
          isError: true,
          text: briefRes.stderr.trim() || "Failed to prepare tier2-review snapshot brief.",
          structuredContent: { ok: false, stage: "snapshot-brief", code: briefRes.status },
        };
      }

      let workspaceId: string | null = null;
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

      const reviewKey = store.reviewKey(sourceWt.primaryRoot, branchName, resolvedTip);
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
        const releasedSnapshot = await releaseSnapshotWorktree(sourceWt.wtRoot, reviewWorktree);
        return {
          isError: true,
          text: `Failed to dispatch anchasi reviewer for \`${branchName}\` @ \`${resolvedTip.slice(0, 7)}\`: ${err instanceof Error ? err.message : String(err)}`,
          structuredContent: { ok: false, stage: "agent-create", releasedSnapshot },
        };
      }

      const now = Date.now();
      store.upsertReview({
        key: reviewKey,
        repoRoot: sourceWt.primaryRoot,
        sourceWorktree: sourceWt.wtRoot,
        reviewWorktree,
        workspaceId: workspaceId || created.workspaceId,
        branch: branchName,
        baseBranch: baseRef,
        sha: resolvedTip,
        change: effectiveChange,
        agentId: created.id,
        parentAgentId: agent.id,
        providerPair: pair,
        status: "running",
        ...(allowExtra ? { extraRound: true } : {}),
        createdAt: now,
        updatedAt: now,
      });

      emitTelemetry({ event: "slice_review", verdict: "plugin_1hop_dispatched", tier: "2", ok: true, cwd: sourceWt.primaryRoot });

      return {
        text: `Dispatched async review for \`${branchName}\` @ \`${resolvedTip.slice(0, 7)}\` (base \`${baseRef}\`) to anchasi (${pair}), agentId=${created.id}. Caller will be notified via queued message on completion.`,
        structuredContent: {
          ok: true,
          reviewKey,
          branch: branchName,
          base: baseRef,
          baseSha: typeof briefData.base === "string" ? briefData.base : null,
          sha: resolvedTip,
          change: effectiveChange,
          sourceWorktree: sourceWt.wtRoot,
          reviewWorktree,
          workspaceId: workspaceId || created.workspaceId,
          agentId: created.id,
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
      "Inspect tracked slices, per-repository concurrent writer slots, merge train queue depth, active agents, and cooling-down providers.",
    input: z.object({
      cwd: z.string().optional().describe("Repository directory (default: caller agent cwd)"),
      includeCompleted: z.boolean().optional().describe("Include landed/canceled slices"),
    }),
    async execute(input, { agent }) {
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

      const summary = {
        repoRoot,
        boundChange,
        concurrency: { activeWriters: activeWriters.length, maxConcurrentWriters: cap },
        mergeTrainPending: repoRoot ? mergeTrain.queueDepth(repoRoot) : 0,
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
          elapsedSec: Math.round((now - a.lastActivityAt) / 1000),
        })),
        coolingDownProviders: coolingDown,
      };

      const boundLabel = boundChange
        ? boundChange.mode === "openspec"
          ? `${boundChange.change}${boundChange.strictTdd ? "[strict-tdd]" : ""}${boundChange.amendmentCount ? `(amend:${boundChange.amendmentCount})` : ""}`
          : "none"
        : "unbound";
      const activeLeases = activeAgents.filter((a) => Array.isArray(a.writeScope) && a.writeScope.length > 0).length;
      return {
        text: `Wave status (${repoRoot || "global"}): writers ${activeWriters.length}/${cap}, activeLeases=${activeLeases}, mergeQueue=${summary.mergeTrainPending}, trackedSlices=${slices.length}, coolingDown=${coolingDown.length}, boundChange=${boundLabel}.`,
        structuredContent: summary,
      };
    },
  });

  return [sliceDispatchTool, sliceLandTool, sliceReviewTool, waveStatusTool];
}
