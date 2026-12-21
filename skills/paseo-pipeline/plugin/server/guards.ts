import type {
  AgentToolDefinition,
  PluginHookRequests,
  PluginHookResult,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import {
  ORCHESTRATOR_TITLE_RE,
  PolicyError,
  READ_ONLY_TITLE_RE,
  REVIEW_TITLE_RE,
  ROLE_META,
  TASK_BRANCH_RE,
  WRITE_TITLE_RE,
  getActiveBlockedReviewState,
  emitTelemetry,
  inspectWorktreeFast,
  isPluginBypassed,
  isProviderCoolingDown,
  loadProfiles,
  maxConcurrentWriters,
  paseoHome,
  profilePair,
  readTaskGuard,
  resolveHealthyFallback,
  resolveProviderPair,
  roleForProfile,
} from "./config";
import type { AgentAccess, ControlStateStore } from "./state";

const STRICT_READ_ONLY_MODES = new Set(["plan", "read-only"]);
const WRITE_MODES = new Set(["auto", "accept-edits", "acceptedits", "bypasspermissions", "full-access"]);

export interface ClassifiedAgentIntent {
  role: string | null;
  access: AgentAccess;
  isOrchestrator: boolean;
  providerPair: string | null;
}

export function classifyCreateIntent(
  request: PluginHookRequests["agent.create.before"],
  home = paseoHome(),
): ClassifiedAgentIntent {
  const cfg = request.config;
  const metaControl =
    request.metadata && typeof request.metadata["pipeline.control"] === "object" && request.metadata["pipeline.control"]
      ? (request.metadata["pipeline.control"] as Record<string, unknown>)
      : null;

  const pair = cfg.provider ? (cfg.model ? `${cfg.provider}/${cfg.model}` : cfg.provider) : null;
  const profiles = loadProfiles(home);
  const matchedProf = pair ? profiles.find((p) => profilePair(p) === pair) : null;

  const metaRole = typeof metaControl?.role === "string" ? metaControl.role.trim().toLowerCase() : null;
  const title = typeof cfg.title === "string" ? cfg.title.trim() : "";
  const titleRoleMatch = title.match(/^\[(?:Pipeline|Slice)\]\s+([a-z]+)\b/i);
  const role = metaRole || titleRoleMatch?.[1]?.toLowerCase() || roleForProfile(matchedProf) || null;
  const resolvedPair = resolveProviderPair(cfg.provider, cfg.model, role, home);

  const isOrchestrator =
    role === "shangshu" ||
    ORCHESTRATOR_TITLE_RE.test(title) ||
    metaControl?.isOrchestrator === true;

  let access: AgentAccess = "writer";
  if (isOrchestrator || role === "chanpin") {
    access = "reader";
  } else if (role === "anchasi") {
    access = "reviewer";
  } else if (role && ROLE_META[role]?.isWriter) {
    access = "writer";
  } else {
    const modeId = String(cfg.modeId ?? "").trim().toLowerCase();
    if (STRICT_READ_ONLY_MODES.has(modeId)) {
      access = "reader";
    } else if (REVIEW_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title)) {
      access = "reviewer";
    } else if (READ_ONLY_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title)) {
      access = "reader";
    } else if (WRITE_MODES.has(modeId)) {
      access = "writer";
    }
  }

  return { role, access, isOrchestrator, providerPair: resolvedPair };
}

export function checkAdmission(
  cwd: string, intent: Pick<ClassifiedAgentIntent, "access" | "isOrchestrator">, store: ControlStateStore, self?: string,
): void {
  const wt = inspectWorktreeFast(cwd);
  const guard = wt?.isLinked ? readTaskGuard(wt.gitDir) : null;
  if (wt && guard?.readOnly && guard.taskId?.startsWith("review:")) {
    if (intent.access !== "reviewer" || wt.branch || !guard.reviewBranch) {
      throw new PolicyError("worktree_concurrency_conflict", "Detached review snapshot is reviewer-only");
    }
    // Budget belongs to the source branch, never to detached HEAD.
    wt.branch = guard.reviewBranch;
  }
  if (wt && (!intent.isOrchestrator || guard?.reviewBranch)) {
    const activeInWt = store.findActiveInWorktree(wt.wtRoot).filter(a => a.agentId !== self);
    const runningReviewer = activeInWt.find((a) => a.access === "reviewer");
    const runningWriter = activeInWt.find((a) => a.access === "writer");
    const desc = (a: { agentId: string; title: string | null }) =>
      `${a.agentId.slice(0, 8)}${a.title ? ` "${a.title.slice(0, 48)}"` : ""}`;
    if (intent.access === "writer" && runningReviewer) {
      emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
      throw new PolicyError(
        "worktree_concurrency_conflict",
        `[pipeline-control] Review agent ${desc(runningReviewer)} is running in ${wt.wtRoot}. Wait for review completion before dispatching a writer.`,
      );
    }
    if (intent.access === "writer" && runningWriter) {
      emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
      throw new PolicyError(
        "worktree_concurrency_conflict",
        `[pipeline-control] Writer agent ${desc(runningWriter)} is already running in ${wt.wtRoot}. Single-writer invariant: wait for commit or isolate parallel slices via \`slice_dispatch\`.`,
      );
    }
    if (intent.access === "reviewer" && runningWriter) {
      emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
      throw new PolicyError(
        "worktree_concurrency_conflict",
        `[pipeline-control] Writer agent ${desc(runningWriter)} is still running in ${wt.wtRoot}. Wait for a clean commit before dispatching an independent reviewer.`,
      );
    }
    if (intent.access === "writer" && wt.isLinked && TASK_BRANCH_RE.test(wt.branch || "")) {
      const cap = maxConcurrentWriters();
      const activeWriters = store.countActiveWritersForRepo(wt.primaryRoot).filter(a => a.agentId !== self);
      if (activeWriters.length >= cap) {
        emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "max_concurrent_writers", cwd });
        const runningDesc = activeWriters.map((a) => `${a.branch || a.agentId.slice(0, 8)}`).join(", ");
        throw new PolicyError(
          "max_concurrent_writers",
          `[pipeline-control] Per-repo concurrent writer cap (${cap}) reached for ${wt.primaryRoot} (active: ${runningDesc}). Wait for an active slice to finish before dispatching another writer.`,
        );
      }
    }
    if (intent.access === "reviewer") {
      const blockedState = getActiveBlockedReviewState(wt, "tier2");
      const allowExtra = Boolean(
        blockedState.count === 2 &&
          guard?.taskId?.startsWith("review:") &&
          guard.extraRound === true &&
          guard.reviewSha &&
          !blockedState.shas.has(guard.reviewSha.toLowerCase()),
      );
      if (blockedState.count >= 2 && !allowExtra) {
        emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "review_budget_exceeded", cwd });
        throw new PolicyError(
          "review_budget_exceeded",
          `[pipeline-control] Tier 2 review 1+1 budget (max 2 BLOCKED rounds) exhausted on ${wt.branch || "detached"} (${blockedState.count} recorded BLOCKED verdicts). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason), (B) +1 extra review round on a new repair SHA (extraRound: true), or (C) Abort.`,
        );
      }
    }
  }
}

export function evaluateAgentCreateBefore(
  request: PluginHookRequests["agent.create.before"],
  store: ControlStateStore,
  home = paseoHome(),
): PluginHookResult<"agent.create.before"> {
  if (isPluginBypassed()) return undefined;
  try {
    const cwd = request.config.cwd;
    const wt = cwd ? inspectWorktreeFast(cwd) : null;
    const intent = classifyCreateIntent(request, home);
    const metaControl =
      request.metadata && typeof request.metadata["pipeline.control"] === "object" && request.metadata["pipeline.control"]
        ? (request.metadata["pipeline.control"] as Record<string, unknown>)
        : null;

    if (metaControl?.parentIsWorker === true) {
      emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worker_nested_dispatch", cwd });
      throw new PolicyError(
        "worker_nested_dispatch",
        "[pipeline-control] Slice/task workers must never spawn nested child agents. Commit verified work and end turn.",
      );
    }

    checkAdmission(cwd, intent, store);

    let nextConfig = request.config;
    if (intent.providerPair && isProviderCoolingDown(intent.providerPair, home)) {
      const roleForFailover = intent.role || (intent.access === "reviewer" ? "anchasi" : "gongbu");
      const fb = resolveHealthyFallback(roleForFailover, intent.providerPair, home);
      if (fb) {
        const roleMeta = intent.role ? ROLE_META[intent.role] : null;
        const originalModeId = String(request.config.modeId ?? "").trim();
        const originalMode = originalModeId.toLowerCase();
        const readOnlyRole =
          intent.access !== "writer" ||
          (intent.role != null && roleMeta?.isWriter === false) ||
          STRICT_READ_ONLY_MODES.has(originalMode);
        const readOnlyMode = STRICT_READ_ONLY_MODES.has(originalMode) ? originalModeId : "read-only";
        const fbModeId = typeof fb.profile?.modeId === "string" ? fb.profile.modeId.trim() : "";
        const fbMode = fbModeId.toLowerCase();
        const failoverModeId = readOnlyRole
          ? STRICT_READ_ONLY_MODES.has(fbMode)
            ? fbModeId
            : !fbMode || WRITE_MODES.has(fbMode)
              ? readOnlyMode
              : fbModeId
          : fbModeId || undefined;
        nextConfig = {
          ...request.config,
          provider: fb.provider,
          model: fb.model,
          ...(failoverModeId ? { modeId: failoverModeId } : {}),
          ...(fb.profile?.thinkingOptionId ? { thinkingOptionId: fb.profile.thinkingOptionId } : {}),
        };
        emitTelemetry({
          event: "tool_guard",
          action: "rewrite",
          reasonCode: "provider_failover",
          fromPair: intent.providerPair,
          toPair: fb.pair,
          cwd,
        });
      }
    }

    const nextMeta = {
      ...(request.metadata || {}),
      "pipeline.control": {
        ...(metaControl || {}),
        providerPair:
          (nextConfig.model ? `${nextConfig.provider}/${nextConfig.model}` : null) ||
          intent.providerPair ||
          nextConfig.provider ||
          null,
        role: intent.role,
        access: intent.access,
        isOrchestrator: intent.isOrchestrator,
        repoRoot: wt?.primaryRoot ?? null,
        wtRoot: wt?.wtRoot ?? null,
        branch: wt?.branch ?? null,
      },
    };

    return { ...request, config: nextConfig, metadata: nextMeta };
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    console.error("[pipeline-control] agent.create.before fail-open:", err);
    return undefined;
  }
}

export function isSliceWorkerOpen(request: PluginSessionOpenRequest): { isWorker: boolean; scopes: string[] } {
  if (request.labels?.["pipeline.slice"]) {
    const wt = request.cwd ? inspectWorktreeFast(request.cwd) : null;
    const guard = readTaskGuard(wt?.gitDir);
    return { isWorker: true, scopes: Array.isArray(guard?.scopes) ? guard.scopes : [] };
  }
  const wt = request.cwd ? inspectWorktreeFast(request.cwd) : null;
  if (wt?.isLinked && TASK_BRANCH_RE.test(wt.branch || "")) {
    const guard = readTaskGuard(wt.gitDir);
    return { isWorker: true, scopes: Array.isArray(guard?.scopes) ? guard.scopes : [] };
  }
  return { isWorker: false, scopes: [] };
}

export function evaluateAgentOpenBefore(
  request: PluginSessionOpenRequest,
  orchestratorTools: readonly AgentToolDefinition[],
): PluginHookResult<"agent.open.before"> {
  if (isPluginBypassed()) return undefined;
  try {
    if (request.purpose !== "interactive") return undefined;
    if (readTaskGuard(inspectWorktreeFast(request.cwd)?.gitDir)?.readOnly) return undefined;
    const { isWorker, scopes } = isSliceWorkerOpen(request);

    if (isWorker) {
      if (!request.capabilities.appendSystemPrompt) return undefined;
      const scopeHint = scopes.length ? `Frozen Write scope: ${scopes.join(", ")}.` : "Stay strictly inside this linked slice worktree.";
      const reminder = `[pipeline-control] Slice worker guardrails: ${scopeHint} Out-of-scope edits are rejected at slice_land diff-scope audit. Never spawn nested child agents or merge to main.`;
      return {
        ...request,
        appendSystemPrompt: [...(request.appendSystemPrompt ?? []), reminder],
      };
    }

    if (request.background || !request.capabilities.tools || orchestratorTools.length === 0) return undefined;
    const disabled = new Set(request.capabilities.disabledTools ?? []);
    const existing = new Set((request.tools ?? []).map((t) => t.name));
    const toAttach = orchestratorTools.filter((t) => !disabled.has(t.name) && !existing.has(t.name));
    if (!toAttach.length) return undefined;

    return {
      ...request,
      tools: [...(request.tools ?? []), ...toAttach],
    };
  } catch (err) {
    console.error("[pipeline-control] agent.open.before fail-open:", err);
    return undefined;
  }
}
