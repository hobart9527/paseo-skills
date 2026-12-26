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
  REVIEW_BUDGET_CONVERGED_HARD_CAP,
  REVIEW_TITLE_RE,
  ROLE_META,
  TASK_BRANCH_RE,
  WRITE_TITLE_RE,
  canAllowNextReviewRound,
  getActiveBlockedReviewState,
  emitTelemetry,
  inspectWorktreeFast,
  isPluginBypassed,
  isProviderCoolingDown,
  leaseScopesOverlap,
  loadProfiles,
  maxConcurrentWriters,
  normalizeLeaseScope,
  paseoHome,
  profilePair,
  readBoundChange,
  readTaskGuard,
  resolveHealthyFallback,
  resolveProviderPair,
  roleForProfile,
  writeAgentGuardFile,
} from "./config";
import type { AgentAccess, ControlStateStore } from "./state";
import type { WorktreeInspection } from "./config";

const STRICT_READ_ONLY_MODES = new Set(["plan", "read-only"]);
const WRITE_MODES = new Set(["auto", "accept-edits", "acceptedits", "bypasspermissions", "full-access"]);

export interface ClassifiedAgentIntent {
  role: string | null;
  access: AgentAccess;
  isOrchestrator: boolean;
  managed: boolean;
  providerPair: string | null;
  writeScope: string[];
}

export interface AdmissionIntent {
  access: AgentAccess;
  isOrchestrator: boolean;
  managed?: boolean;
  role?: string | null;
  parentAgentId?: string | null;
  title?: string | null;
  via?: string | null;
  writeScope?: string[];
}

export interface AdmissionWarning {
  worktree: string;
  peers: Array<{ agentId: string; title: string | null }>;
  message: string;
}

export interface AdmissionOptions {
  warnOnOrdinaryOverlap?: boolean;
}

const PIPELINE_TITLE_ROLE_RE = /^\[(?:Pipeline|Slice)\]\s+([a-z]+)\b/i;
const EXPLICIT_REVIEW_PREFIX_RE = /^\[(?:review|tier2-review|r0|anchasi|审查|评审|复审|复核|按察司?)(?:[\s\]:-]|$)/i;

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function cleanRole(value: unknown): string | null {
  const role = nonEmptyString(value);
  return role ? role.toLowerCase() : null;
}

function roleFromPipelineTitle(title: string): string | null {
  return title.match(PIPELINE_TITLE_ROLE_RE)?.[1]?.toLowerCase() ?? null;
}

export function hasWorkerControlLabels(labels: Readonly<Record<string, string>> | null | undefined): boolean {
  return Boolean(labels?.["pipeline.slice"] || labels?.["pipeline.role"] || labels?.["pipeline.lease"]);
}

export function extractLeaseScope(
  metaControl: Record<string, unknown> | null | undefined,
  labels?: Readonly<Record<string, string>> | null,
): string[] {
  const fromMeta = normalizeLeaseScope(metaControl?.writeScope);
  if (fromMeta.length) return fromMeta;
  return normalizeLeaseScope(labels?.["pipeline.lease"]);
}

export interface RecoveredSessionIntent {
  role: string | null;
  access: AgentAccess;
  isOrchestrator: boolean;
}

export function recoverSessionIntent(signals: {
  title?: string | null;
  role?: unknown;
  access?: unknown;
  isOrchestrator?: unknown;
  labels?: Readonly<Record<string, string>> | null;
  modeId?: string | null;
}): RecoveredSessionIntent {
  const title = typeof signals.title === "string" ? signals.title.trim() : "";
  const role = cleanRole(signals.role) || cleanRole(signals.labels?.["pipeline.role"]) || roleFromPipelineTitle(title);
  const isOrchestrator =
    signals.isOrchestrator === true || role === "shangshu" || ORCHESTRATOR_TITLE_RE.test(title);
  const metaAccess =
    signals.access === "reviewer" || signals.access === "reader" || signals.access === "writer"
      ? signals.access
      : null;
  const modeId = String(signals.modeId ?? "").trim().toLowerCase();

  let access: AgentAccess;
  if (isOrchestrator || role === "chanpin") {
    access = "reader";
  } else if (role === "anchasi") {
    access = "reviewer";
  } else if (role && ROLE_META[role]?.isWriter) {
    access = "writer";
  } else if (metaAccess) {
    access = metaAccess;
  } else if (STRICT_READ_ONLY_MODES.has(modeId)) {
    access = "reader";
  } else if (EXPLICIT_REVIEW_PREFIX_RE.test(title)) {
    access = "reviewer";
  } else if (WRITE_MODES.has(modeId)) {
    access = "writer";
  } else if (REVIEW_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title)) {
    access = "reviewer";
  } else if (READ_ONLY_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title)) {
    access = "reader";
  } else {
    access = "writer";
  }
  return { role, access, isOrchestrator };
}

export function managedFromControlMeta(
  meta: Record<string, unknown> | null | undefined,
  title?: string | null,
): boolean {
  const titleManaged = Boolean(title && PIPELINE_TITLE_ROLE_RE.test(title));
  if (!meta) return titleManaged;
  if (typeof meta.managed === "boolean") return meta.managed || titleManaged;
  // Legacy records carry a plugin-inferred role with no assignment provenance; role alone is ordinary.
  return Boolean(nonEmptyString(meta.via) || nonEmptyString(meta.parentAgentId) || titleManaged);
}

// Explicit provenance wins; legacy records without it fall back to assignment signals.
export function isManagedProvenance(
  rec: Pick<AdmissionIntent, "managed" | "role" | "parentAgentId" | "title" | "via">,
): boolean {
  if (typeof rec.managed === "boolean") return rec.managed;
  const titleManaged = Boolean(rec.title && PIPELINE_TITLE_ROLE_RE.test(rec.title));
  return Boolean(nonEmptyString(rec.parentAgentId) || nonEmptyString(rec.via) || titleManaged);
}

function isManagedTargetWorktree(wt: WorktreeInspection | null, guard: unknown): boolean {
  return Boolean(guard) || Boolean(wt && wt.isLinked && TASK_BRANCH_RE.test(wt.branch || ""));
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

  const reqLabels = (request.config as { labels?: Readonly<Record<string, string>> }).labels
    ?? (request as { labels?: Readonly<Record<string, string>> }).labels;
  const metaRole = cleanRole(metaControl?.role) || cleanRole(reqLabels?.["pipeline.role"]);
  const title = typeof cfg.title === "string" ? cfg.title.trim() : "";
  const titleRole = roleFromPipelineTitle(title);
  const modeId = String(cfg.modeId ?? "").trim().toLowerCase();
  const profileRole = roleForProfile(matchedProf);
  const allowProfileRole = profileRole === "chanpin"
    ? STRICT_READ_ONLY_MODES.has(modeId) || READ_ONLY_TITLE_RE.test(title)
    : Boolean(profileRole);
  const role = metaRole || titleRole || (allowProfileRole ? profileRole : null) || null;
  const managed = managedFromControlMeta(metaControl, title);
  const resolvedPair = resolveProviderPair(cfg.provider, cfg.model, role, home);
  const { access, isOrchestrator } = recoverSessionIntent({
    title,
    role,
    isOrchestrator: metaControl?.isOrchestrator === true,
    modeId: cfg.modeId,
    labels: reqLabels,
  });

  const writeScope = extractLeaseScope(metaControl, reqLabels);
  return { role, access, isOrchestrator, managed: managed || writeScope.length > 0, providerPair: resolvedPair, writeScope };
}

export function checkAdmission(
  cwd: string,
  intent: AdmissionIntent,
  store: ControlStateStore,
  self?: string,
  options: AdmissionOptions = {},
): AdmissionWarning | null {
  let warning: AdmissionWarning | null = null;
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
    const activeReviewers = activeInWt.filter((a) => a.access === "reviewer");
    const activeWritersAll = activeInWt.filter((a) => a.access === "writer");
    // ADR-0019: Exempt parent coordinator <-> its own same-worktree leased child workers from self-conflict.
    const activeWriters = activeWritersAll.filter((a) => {
      if (intent.parentAgentId && a.agentId === intent.parentAgentId && normalizeLeaseScope(intent.writeScope).length > 0) return false;
      if (self && a.parentAgentId === self && Array.isArray(a.writeScope) && a.writeScope.length > 0 && normalizeLeaseScope(intent.writeScope).length === 0) return false;
      return true;
    });
    const runningReviewer = activeReviewers[0] || null;
    const runningWriter = activeWriters[0] || null;
    const desc = (a: { agentId: string; title: string | null }) =>
      `${a.agentId.slice(0, 8)}${a.title ? ` "${a.title.slice(0, 48)}"` : ""}`;
    if (intent.access === "writer" && runningReviewer) {
      emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
      throw new PolicyError(
        "worktree_concurrency_conflict",
        `[pipeline-control] Review agent ${desc(runningReviewer)} is running in ${wt.wtRoot}. Wait for review completion before dispatching a writer.`,
      );
    }
    if (intent.access === "writer" && activeWriters.length > 0) {
      const managedTarget = isManagedTargetWorktree(wt, guard);
      const managedConflict =
        managedTarget || isManagedProvenance(intent) || activeWriters.some((a) => isManagedProvenance(a));
      if (managedConflict) {
        // ADR-0019: Allow managed same-worktree concurrency when incoming and ALL active writers declare disjoint writeScope leases.
        const incomingScope = normalizeLeaseScope(intent.writeScope);
        const allLeased =
          incomingScope.length > 0 &&
          activeWriters.every((a) => Array.isArray(a.writeScope) && a.writeScope.length > 0);
        if (allLeased) {
          const conflict = activeWriters.find((a) => leaseScopesOverlap(incomingScope, a.writeScope!).length > 0);
          if (!conflict) {
            if (!isManagedProvenance(intent)) {
              emitTelemetry({ event: "tool_guard", action: "allow", reasonCode: "same_worktree_lease_admitted", cwd, scopeCount: incomingScope.length, activeLeases: activeWriters.length });
            }
          } else {
            const hits = leaseScopesOverlap(incomingScope, conflict.writeScope!).slice(0, 4).join(", ");
            emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
            throw new PolicyError(
              "worktree_concurrency_conflict",
              `[pipeline-control] File-lease overlap with active writer ${desc(conflict)} in ${wt.wtRoot} (${hits}). Choose a disjoint writeScope or wait for completion.`,
            );
          }
        } else {
          const conflicting = activeWriters.find((a) => isManagedProvenance(a)) || activeWriters[0];
          emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
          throw new PolicyError(
            "worktree_concurrency_conflict",
            `[pipeline-control] Writer agent ${desc(conflicting)} is already running in ${wt.wtRoot}. Use \`wave_dispatch\` (disjoint writeScope file leases; writers must not commit) or wait for completion.`,
          );
        }
      } else if (options.warnOnOrdinaryOverlap) {
        const peerList = activeWriters.map((a) => desc(a)).join(", ");
        warning = {
          worktree: wt.wtRoot,
          peers: activeWriters.map((a) => ({ agentId: a.agentId, title: a.title })),
          message: `[pipeline-control] Another writer (${peerList}) is active in ${wt.wtRoot}. Concurrent edits in the same shared worktree may conflict; isolate concurrent edits in a separate worktree.`,
        };
      }
    }
    if (intent.access === "reviewer" && runningWriter) {
      emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worktree_concurrency_conflict", cwd });
      throw new PolicyError(
        "worktree_concurrency_conflict",
        `[pipeline-control] Writer agent ${desc(runningWriter)} is still running in ${wt.wtRoot}. Wait for a clean commit before dispatching an independent reviewer.`,
      );
    }
    const incomingIsManagedWriter =
      intent.access === "writer" &&
      ((wt.isLinked && TASK_BRANCH_RE.test(wt.branch || "")) || normalizeLeaseScope(intent.writeScope).length > 0);
    if (incomingIsManagedWriter) {
      const cap = maxConcurrentWriters();
      const repoWriters = store.countActiveWritersForRepo(wt.primaryRoot).filter(a => a.agentId !== self);
      if (repoWriters.length >= cap) {
        emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "max_concurrent_writers", cwd });
        const runningDesc = repoWriters.map((a) => `${a.branch || a.agentId.slice(0, 8)}`).join(", ");
        throw new PolicyError(
          "max_concurrent_writers",
          `[pipeline-control] Per-repo concurrent writer cap (${cap}) reached for ${wt.primaryRoot} (active: ${runningDesc}). Wait for an active slice/lease to finish before dispatching another writer.`,
        );
      }
    }
    const isReviewParent = Boolean(
      self &&
      wt.branch &&
      store.listReviews(wt.primaryRoot, true).some((r) => r.parentAgentId === self && r.branch === wt.branch),
    );
    if (intent.access === "reviewer" && !isReviewParent) {
      const blockedState = getActiveBlockedReviewState(wt, "tier2");
      const isSnapshot = Boolean(guard?.taskId?.startsWith("review:"));
      const roundCheck = canAllowNextReviewRound(blockedState, {
        sha: isSnapshot ? guard?.reviewSha : null,
        extraRound: isSnapshot && guard?.extraRound === true,
      });
      if (!roundCheck.allowed) {
        emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "review_budget_exceeded", cwd });
        throw new PolicyError(
          "review_budget_exceeded",
          blockedState.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP
            ? `[pipeline-control] Tier 2 review hard cap (${REVIEW_BUDGET_CONVERGED_HARD_CAP} BLOCKED rounds) reached on ${wt.branch || "detached"} (${blockedState.count} recorded BLOCKED verdicts). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason), or (B) Abort/re-scope.`
            : `[pipeline-control] Tier 2 review budget exhausted on ${wt.branch || "detached"} (${blockedState.count} recorded BLOCKED verdicts; not strictly converging to 0 P0 and <=1 P1). Ask the user to choose: (A) Accept & merge (explicit HUMAN_ACCEPT with --reason), (B) +1 extra review round on a new repair SHA (extraRound: true), or (C) Abort.`,
        );
      }
    }
  }
  return warning;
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
        managed: intent.managed,
        repoRoot: wt?.primaryRoot ?? null,
        wtRoot: wt?.wtRoot ?? null,
        branch: wt?.branch ?? null,
        ...(intent.writeScope.length ? { writeScope: intent.writeScope } : {}),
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
  const ctrl =
    request.metadata && typeof request.metadata["pipeline.control"] === "object" && request.metadata["pipeline.control"]
      ? (request.metadata["pipeline.control"] as Record<string, unknown>)
      : null;
  const leaseScopes = extractLeaseScope(ctrl, request.labels);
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
  // ADR-0019: Shared-worktree file-lease writers on feat/* must receive worker guardrails and NOT orchestrator tools.
  if (leaseScopes.length > 0 && ctrl?.isOrchestrator !== true && ctrl?.access !== "reader" && ctrl?.access !== "reviewer") {
    return { isWorker: true, scopes: [] };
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
    const wt = request.cwd ? inspectWorktreeFast(request.cwd) : null;
    if (readTaskGuard(wt?.gitDir)?.readOnly) return undefined;
    const { isWorker, scopes } = isSliceWorkerOpen(request);

    if (isWorker) {
      const ctrl =
        request.metadata && typeof request.metadata["pipeline.control"] === "object" && request.metadata["pipeline.control"]
          ? (request.metadata["pipeline.control"] as Record<string, unknown>)
          : null;
      const leaseScopes = extractLeaseScope(ctrl, request.labels);
      let nextEnv = request.env ? { ...request.env } : {};
      let envMutated = false;
      if (leaseScopes.length > 0 && wt?.gitDir && request.agentId) {
        const bound = readBoundChange(wt.gitDir);
        const role = cleanRole(ctrl?.role) || cleanRole(request.labels?.["pipeline.role"]) || "gongbu";
        const guardFile = writeAgentGuardFile(wt.gitDir, request.agentId, {
          taskId: `lease:${typeof ctrl?.leaseSlug === "string" ? ctrl.leaseSlug : request.agentId.slice(0, 8)}`,
          role,
          ...(bound?.mode === "openspec" && bound.change ? { change: bound.change } : {}),
          sharedWorktree: true,
          scopes: leaseScopes,
          immutablePaths: role !== "ceshi" && bound?.immutableTests ? [...bound.immutableTests] : [],
        });
        if (guardFile) {
          nextEnv.PIPELINE_AGENT_GUARD_FILE = guardFile;
          nextEnv.PIPELINE_SHARED_WORKTREE_LEASE = "1";
          envMutated = true;
        }
      }
      if (!request.capabilities.appendSystemPrompt && !envMutated) return undefined;
      const scopeHint = scopes.length
        ? `Frozen Write scope: ${scopes.join(", ")}.`
        : leaseScopes.length
          ? `Shared-worktree file lease: ${leaseScopes.join(", ")}. Do NOT run git commit/reset/checkout; edit leased files only and let the parent coordinator commit.`
          : "Stay strictly inside this linked slice worktree.";
      const reminder = `[pipeline-control] Worker guardrails: ${scopeHint} Out-of-scope edits are rejected. Never spawn nested child agents or merge to main.`;
      return {
        ...request,
        ...(envMutated ? { env: nextEnv } : {}),
        ...(request.capabilities.appendSystemPrompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), reminder] } : {}),
      };
    }

    if (request.background || !request.capabilities.tools || orchestratorTools.length === 0) return undefined;
    const disabled = new Set(request.capabilities.disabledTools ?? []);
    const existing = new Set((request.tools ?? []).map((t) => t.name));
    const toAttach = orchestratorTools.filter((t) => !disabled.has(t.name) && !existing.has(t.name));
    if (!toAttach.length) return undefined;

    const toolReminder = [
      "[pipeline-control] ADR-0019/0021 Golden Path 1-hop tools are mounted on this session: `change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`.",
      "Routing (ADR-0021): `<=3` file mechanical fixes use `fast_path_inline`; `>=4` files or cross-module work defaults to `wave_dispatch` (single task or batch `tasks: [...]` with `dependsOn` and automatic backpressure queuing), and parallel read-only recon uses `wave_dispatch` with `role: \"chanpin\"` (also allowed on `main`/`master`). Use `wave_extend_lease` to atomically widen an active child lease.",
      "If tools are deferred behind ToolSearch (e.g. Claude), load and use these tools instead of hand-rolling `git worktree add`, manual reviewer `create_agent`, or polling `get_agent_status`.",
      "After slice_review or wave_dispatch succeeds, end your turn when no independent work remains. This is automatic handoff, not a user stop. No sleep or polling. On wake, use wave_status with consumeReviewAgentId once; only act on a current result, never on a notification or old SHA.",
      "Note: `Tier 2-Lite (--none)` only skips heavy OpenSpec — outer `tier2-verify`, live `risk-scan`, and high-risk `anchasi` review remain required; run `proof-of-work <base>` before final delivery confirmation and use `tier2-verify --incremental` for R2/R3 fix rechecks (when an ancestor full closure receipt exists) before shipping via `tier2-ship --auto-verify --closure --cleanup`.",
    ].join("\n");

    return {
      ...request,
      tools: [...(request.tools ?? []), ...toAttach],
      ...(request.capabilities.appendSystemPrompt
        ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), toolReminder] }
        : {}),
    };
  } catch (err) {
    console.error("[pipeline-control] agent.open.before fail-open:", err);
    return undefined;
  }
}
