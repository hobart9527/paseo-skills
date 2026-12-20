import fs from "node:fs";
import path from "node:path";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  emitTelemetry,
  inspectWorktreeFast,
  isProviderCoolingDown,
  maxConcurrentWriters,
  profilePair,
  readProviderHealth,
  resolveHealthyFallback,
  resolveProfileForRole,
} from "./config";
import { runPipelineJson, type MergeTrain } from "./merge-train";
import type { ControlStateStore } from "./state";

function readBoundChange(gitDir: string | null | undefined): { mode: "openspec" | "none"; change: string | null; reason: string } | null {
  if (!gitDir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(gitDir, "paseo-change-binding.json"), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    if (parsed.mode === "none") return { mode: "none", change: null, reason: String(parsed.reason || "") };
    if (parsed.mode === "openspec" && typeof parsed.change === "string" && parsed.change.trim()) {
      return { mode: "openspec", change: parsed.change.trim(), reason: "" };
    }
    return null;
  } catch {
    return null;
  }
}

export function createPipelineTools(store: ControlStateStore, mergeTrain: MergeTrain): AgentToolDefinition[] {
  const sliceDispatchTool = defineAgentTool({
    name: "slice_dispatch",
    title: "Dispatch Tier 2 Micro-Slice",
    description:
      "Prepare and dispatch an isolated Tier 2 micro-slice worker in 1 hop: runs WW-overlap + RW-Scope import dependency radar, enforces per-repo concurrency cap, writes task guard, and launches the Paseo worker.",
    input: z.strictObject({
      slug: z.string().min(1).max(48).describe("Short kebab-case slice identifier"),
      goal: z.string().min(1).describe("Concrete objective for the worker"),
      scope: z.array(z.string().min(1)).min(1).describe("Frozen Write scope paths (relative to repo root)"),
      role: z.enum(["gongbu", "gaogong", "jiangzuo"]).optional().describe("Implementer role (default: gongbu)"),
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

      const prof = resolveProfileForRole(role);
      let pair = profilePair(prof) || "claude/flash";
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

      let workspaceId: string | null = null;
      let ws;
      try {
        ws = await paseo.workspaces.open(worktreePath);
        workspaceId = ws.id;
      } catch (err) {
        return {
          isError: true,
          text: `Failed to open Paseo workspace for ${worktreePath}: ${err instanceof Error ? err.message : String(err)}`,
          structuredContent: { ok: false, stage: "workspace-open" },
        };
      }

      const sliceKey = store.sliceKey(wt.primaryRoot, branch);
      const created = await ws.agents.create({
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
            repoRoot: wt.primaryRoot,
            wtRoot: worktreePath,
            branch,
            sliceKey,
          },
        },
      });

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
        verify: input.verify ?? [],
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
      if (!slice || slice.parentAgentId !== agent.id || (input.base && input.base !== slice.baseBranch) ||
          !["ready_to_land", "failed"].includes(slice.status) || store.findActiveInWorktree(slice.worktree).length) {
        return { isError: true, text: "Only inactive, owned slices may land into their recorded feature base." };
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
          elapsedSec: Math.round((now - a.lastActivityAt) / 1000),
        })),
        coolingDownProviders: coolingDown,
      };

      const boundLabel = boundChange ? (boundChange.mode === "openspec" ? boundChange.change : "none") : "unbound";
      return {
        text: `Wave status (${repoRoot || "global"}): writers ${activeWriters.length}/${cap}, mergeQueue=${summary.mergeTrainPending}, trackedSlices=${slices.length}, coolingDown=${coolingDown.length}, boundChange=${boundLabel}.`,
        structuredContent: summary,
      };
    },
  });

  return [sliceDispatchTool, sliceLandTool, waveStatusTool];
}
