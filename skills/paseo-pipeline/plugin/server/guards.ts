import type { AgentToolDefinition, PluginHookEvents, PluginHookRequests, PluginHookResult, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import {ORCHESTRATOR_TITLE_RE, PolicyError, READ_ONLY_TITLE_RE, REVIEW_BUDGET_CONVERGED_HARD_CAP, REVIEW_TITLE_RE, ROLE_META, TASK_BRANCH_RE, WRITE_TITLE_RE, canAllowNextReviewRound, getActiveBlockedReviewState, emitTelemetry, inspectWorktreeFast, isPluginBypassed, isProviderCoolingDown, leaseScopesOverlap, loadProfiles, maxConcurrentWriters, normalizeLeaseScope, paseoHome, profilePair, readBoundChange, readTaskGuard, resolveHealthyFallback, resolveProviderPair, resolveReadOnlyModeForProvider, roleForProfile, writeAgentGuardFile, } from "./config";
import type { AgentAccess, ControlStateStore } from "./state";
import type { WorktreeInspection } from "./config";
const STRICT_READ_ONLY_MODES = new Set(["plan", "read-only"]);
const WRITE_MODES = new Set(["auto", "accept-edits", "acceptedits", "bypasspermissions", "full-access"]);
export interface ClassifiedAgentIntent { role: string | null; access: AgentAccess; isOrchestrator: boolean; managed: boolean; providerPair: string | null; writeScope: string[]; parentAgentId?: string | null; via?: string | null; }
export interface AdmissionIntent { access: AgentAccess; isOrchestrator: boolean; managed?: boolean; role?: string | null; parentAgentId?: string | null; title?: string | null; via?: string | null; writeScope?: string[]; }
export interface AdmissionWarning { worktree: string; peers: Array<{ agentId: string; title: string | null }>; message: string; }
export interface AdmissionOptions { warnOnOrdinaryOverlap?: boolean; }
const PIPELINE_TITLE_ROLE_RE = /^\[(?:Pipeline|Slice)\]\s+([a-z]+)\b/i;
const EXPLICIT_REVIEW_PREFIX_RE = /^\[(?:review|tier2-review|r0|anchasi|审查|评审|复审|复核|按察司?)(?:[\s\]:-]|$)/i;
function nonEmptyString(value: unknown): string | null { return typeof value === "string" && value.trim() ? value.trim() : null; }
function cleanRole(value: unknown): string | null { const role = nonEmptyString(value); return role ? role.toLowerCase() : null; }
function roleFromPipelineTitle(title: string): string | null { return title.match(PIPELINE_TITLE_ROLE_RE)?.[1]?.toLowerCase() ?? null; }
export function hasWorkerControlLabels(labels: Readonly<Record<string, string>> | null | undefined): boolean { return Boolean(labels?.["pipeline.slice"] || labels?.["pipeline.role"] || labels?.["pipeline.lease"]); }
export function extractLeaseScope(metaControl: Record<string, unknown> | null | undefined, labels?: Readonly<Record<string, string>> | null): string[] {
  const fromMeta = normalizeLeaseScope(metaControl?.writeScope);
  return fromMeta.length ? fromMeta : normalizeLeaseScope(labels?.["pipeline.lease"]);
}
export interface RecoveredSessionIntent { role: string | null; access: AgentAccess; isOrchestrator: boolean; }
export function recoverSessionIntent(signals: { title?: string | null; role?: unknown; access?: unknown; isOrchestrator?: unknown; labels?: Readonly<Record<string, string>> | null; modeId?: string | null; }): RecoveredSessionIntent {
  const title = typeof signals.title === "string" ? signals.title.trim() : "";
  const role = cleanRole(signals.role) || cleanRole(signals.labels?.["pipeline.role"]) || roleFromPipelineTitle(title);
  const isOrchestrator = signals.isOrchestrator === true || role === "shangshu" || ORCHESTRATOR_TITLE_RE.test(title);
  const metaAccess = signals.access === "reviewer" || signals.access === "reader" || signals.access === "writer" ? signals.access : null;
  const modeId = String(signals.modeId ?? "").trim().toLowerCase();
  const access: AgentAccess = isOrchestrator || role === "chanpin" ? "reader" : role === "anchasi" ? "reviewer" : role && ROLE_META[role]?.isWriter ? "writer" : metaAccess ? metaAccess : STRICT_READ_ONLY_MODES.has(modeId) ? "reader" : EXPLICIT_REVIEW_PREFIX_RE.test(title) ? "reviewer" : WRITE_MODES.has(modeId) ? "writer" : REVIEW_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title) ? "reviewer" : READ_ONLY_TITLE_RE.test(title) && !WRITE_TITLE_RE.test(title) ? "reader" : "writer";
  return { role, access, isOrchestrator };
}
export function managedFromControlMeta(meta: Record<string, unknown> | null | undefined, title?: string | null): boolean {
  const titleManaged = Boolean(title && PIPELINE_TITLE_ROLE_RE.test(title));
  if (!meta) return titleManaged;
  if (typeof meta.managed === "boolean") return meta.managed || titleManaged;
  // Legacy records carry a plugin-inferred role with no assignment provenance; role alone is ordinary.
  return Boolean(nonEmptyString(meta.via) || nonEmptyString(meta.parentAgentId) || titleManaged);
}
// Explicit provenance wins; legacy records without it fall back to assignment signals.
export function isManagedProvenance(rec: Pick<AdmissionIntent, "managed" | "role" | "parentAgentId" | "title" | "via">): boolean {
  if (typeof rec.managed === "boolean") return rec.managed;
  return Boolean(nonEmptyString(rec.parentAgentId) || nonEmptyString(rec.via) || (rec.title && PIPELINE_TITLE_ROLE_RE.test(rec.title)));
}
function isManagedTargetWorktree(wt: WorktreeInspection | null, guard: unknown): boolean { return Boolean(guard) || Boolean(wt && wt.isLinked && TASK_BRANCH_RE.test(wt.branch || "")); }
export function classifyCreateIntent(request: PluginHookRequests["agent.create.before"], home = paseoHome()): ClassifiedAgentIntent {
  const cfg = request.config;
  const metaControl = request.metadata && typeof request.metadata["pipeline.control"] === "object" && request.metadata["pipeline.control"] ? (request.metadata["pipeline.control"] as Record<string, unknown>) : null;
  const pair = cfg.provider ? (cfg.model ? `${cfg.provider}/${cfg.model}` : cfg.provider) : null;
  const matchedProf = pair ? loadProfiles(home).find((p) => profilePair(p) === pair) : null;
  const reqLabels = (request.config as { labels?: Readonly<Record<string, string>> }).labels ?? (request as { labels?: Readonly<Record<string, string>> }).labels;
  const metaRole = cleanRole(metaControl?.role) || cleanRole(reqLabels?.["pipeline.role"]);
  const title = typeof cfg.title === "string" ? cfg.title.trim() : "";
  const titleRole = roleFromPipelineTitle(title);
  const modeId = String(cfg.modeId ?? "").trim().toLowerCase();
  const profileRole = roleForProfile(matchedProf);
  const allowProfileRole = profileRole === "chanpin" ? STRICT_READ_ONLY_MODES.has(modeId) || READ_ONLY_TITLE_RE.test(title) : Boolean(profileRole);
  const role = metaRole || titleRole || (allowProfileRole ? profileRole : null) || null;
  const managed = managedFromControlMeta(metaControl, title);
  const resolvedPair = resolveProviderPair(cfg.provider, cfg.model, role, home);
  const { access, isOrchestrator } = recoverSessionIntent({ title, role, isOrchestrator: metaControl?.isOrchestrator === true, modeId: cfg.modeId, labels: reqLabels });
  const parentAgentId = nonEmptyString(metaControl?.parentAgentId), via = nonEmptyString(metaControl?.via);
  const writeScope = extractLeaseScope(metaControl, reqLabels);
  return { role, access, isOrchestrator, managed: managed || writeScope.length > 0, providerPair: resolvedPair, writeScope, ...(parentAgentId ? { parentAgentId } : {}), ...(via ? { via } : {}) };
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
    if (intent.access !== "reviewer" || wt.branch || !guard.reviewBranch) throw new PolicyError("worktree_concurrency_conflict", "Detached review snapshot is reviewer-only");
    // Budget belongs to the source branch, never to detached HEAD.
    wt.branch = guard.reviewBranch;
  }
  if (wt && guard?.readOnly && guard.taskId?.startsWith("recon:") && (intent.access !== "reader" || wt.branch)) {
    throw new PolicyError("worktree_concurrency_conflict", "Detached recon snapshot is reader-only");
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
        const fbModeId = typeof fb.profile?.modeId === "string" ? fb.profile.modeId.trim() : "";
        const failoverModeId = readOnlyRole
          ? resolveReadOnlyModeForProvider(fb.provider, originalModeId || fbModeId)
          : (fbModeId || undefined);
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
  if (leaseScopes.length > 0 && ctrl?.isOrchestrator !== true && ctrl?.access !== "reader" && ctrl?.access !== "reviewer") return { isWorker: true, scopes: [] };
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
      "[pipeline-control] ADR-0019/0021 tools: `change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`. Routing (ADR-0021): `<=3` files -> `fast_path_inline`; `>=4`/cross-module -> `plan-wave` + `wave_dispatch({ fromTasks: true })` (or `tasks: [...]` with `dependsOn`); parallel read-only recon -> `wave_dispatch({ role: \"chanpin\" })` (allowed on `main`/`master`); multi-Change -> `change_start({ continuous: true })`; widen lease -> `wave_extend_lease`.",
      "Load deferred tools via ToolSearch rather than hand-rolling `git worktree add`, manual reviewer `create_agent`, or polling `get_agent_status`. After slice_review or wave_dispatch succeeds, end your turn when no independent work remains (automatic wake, no sleep/polling). On wake, call `wave_status({ consumeReviewAgentId })` once; act only on a current result.",
      "Note: `Tier 2-Lite (--none)` only skips heavy OpenSpec — `tier2-verify`, `risk-scan`, and high-risk `anchasi` review remain required; run `proof-of-work <base>` before final confirmation and use `tier2-verify --incremental` for R2/R3 fix rechecks before `tier2-ship --auto-verify --closure --cleanup`.",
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
export type PermissionRequest = PluginHookEvents["agent.permission.before"]["request"];
export type PermissionResponse = PluginHookEvents["agent.permission.after"]["resolution"];
const READONLY_SHELL_TOOLS = new Set("rg grep egrep fgrep find ls stat wc head tail cat pwd which sort uniq cut tr sed jq diff shasum sha256sum md5 basename dirname realpath readlink file nl column true false echo printf cd git test [ command type tree fd ag ack date uname du df node npm python3".split(" "));
const READONLY_GIT_SUBS = new Set("status diff log show grep rev-parse ls-files ls-tree cat-file blame shortlog describe name-rev merge-base check-ignore show-ref for-each-ref".split(" "));
const READONLY_ROLES = new Set(["chanpin", "anchasi"]);
const SAFE_FOR_WORD_RE = /^[A-Za-z0-9_.@:+/][A-Za-z0-9_.*?:@+/%=-]*$/;
const SAFE_BIN_PREFIX_RE = /^(?:\/usr\/bin|\/bin|\/opt\/homebrew\/bin)\/([A-Za-z0-9._-]+)$/;
const SED_RANGE_RE = /^(?:[0-9]+|\$|\/(?:[^\/\\]|\\.)+\/)(?:,(?:[0-9]+|\$|\/(?:[^\/\\]|\\.)+\/))?p$/;
const SAFE_DATE_ARG_RE = /^(?:-u|-R|--utc|--iso-8601(?:=[a-z]+)?|-I[a-z]*|\+.*)$/;
const SAFE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const VERSION_ONLY_FLAGS: Record<string, Set<string>> = { node: new Set(["--version", "-v"]), npm: new Set(["--version", "-v"]), python3: new Set(["--version", "-V"]) };
const SAFE_ENV_RE = /^(?:LANG|LC_ALL|LC_CTYPE|LC_COLLATE|NO_COLOR|FORCE_COLOR|TERM|TZ)=/;
const GIT_DANGER_ARG_RE = /^(?:--output(?:=|$)|--ext-diff(?:=|$)|--textconv(?:=|$)|--exec-path(?:=|$)|--git-dir(?:=|$)|--work-tree(?:=|$)|--config-env(?:=|$))/;
const SAFE_GIT_GLOBALS = new Set(["--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]);
const GIT_LIST_FLAGS = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort", "--column", "--no-column", "--color", "--no-color", "-i", "--ignore-case"]);
const GIT_LIST_VALUED = new Set(["--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--format", "--sort", "--column"]);
const FILE_WRITE_TOOL_RE = /^(?:write|edit|multiedit|notebookedit|notebook_edit)$|^(?:write_to_file|write_file|edit_file|file_write|file_edit|patch_file|modify_file|save_file|append_file|create_file|delete_file|move_file|rename_file|remove_file|replace_file_content|multi_replace_file_content|str_replace_editor|str_replace_based_edit_tool|delete_path|move_path|create_directory|make_directory|touch_file|overwrite_file|apply_patch|apply_diff|write_content|edit_content)$|(?:^|[_\-\s.])(?:write|edit|replace|patch|delete|remove|move|rename|create|mkdir|rmdir|save|append|overwrite|modify|truncate|touch)(?:_(?:to|from|by))?_(?:file|files|path|paths|content|contents|directory|dir|folder|notebook)/i;
function permissionActionId(req: unknown, behavior: "allow" | "deny"): string | undefined {
  const actions = req && typeof req === "object" ? (req as { actions?: unknown }).actions : null;
  const hit = Array.isArray(actions) ? actions.find((a) => a && typeof a === "object" && (a as { behavior?: unknown }).behavior === behavior && typeof (a as { id?: unknown }).id === "string") as { id: string } | undefined : undefined;
  return hit?.id;
}
function isStrictReadOnlySed(args: string[]): boolean {
  return args[0] === "-n" && typeof args[1] === "string" && args[1].length > 0 && args[1].split(";").every((p) => SED_RANGE_RE.test(p.trim())) && args.slice(2).every((a) => a === "--" || !a.startsWith("-"));
}
function gitListArgsOk(rest: string[], extra: string[], allowVerify: boolean): boolean {
  let listMode = false, verify = false;
  const ok = new Set([...extra, ...GIT_LIST_FLAGS]);
  for (let j = 0; j < rest.length; j += 1) {
    const a = rest[j];
    if (!a.startsWith("-")) { if (!listMode && !verify) return false; continue; }
    if (a === "--list" || a === "-l") listMode = true;
    if (allowVerify && (a === "-v" || a === "--verify")) verify = true;
    if (/^-n[0-9]*$/.test(a)) continue;
    const eq = a.includes("=") ? a.slice(0, a.indexOf("=")) : a;
    if (!ok.has(eq)) return false;
    if (GIT_LIST_VALUED.has(eq) && !a.includes("=") && j + 1 < rest.length) j += 1;
  }
  return true;
}
function safeGitSubIdx(args: string[]): number {
  let i = 0;
  while (i < args.length && args[i].startsWith("-")) {
    if (args[i] === "--") return i + 1;
    if (args[i] === "-C") { if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith("-")) return -1; i += 2; continue; }
    if (!SAFE_GIT_GLOBALS.has(args[i])) return -1;
    i += 1;
  }
  return i;
}
function isSafeGitArgs(args: string[]): boolean {
  const i = safeGitSubIdx(args); if (i < 0) return false;
  const sub = args[i], rest = args.slice(i + 1);
  if (!sub || rest.some((a) => GIT_DANGER_ARG_RE.test(a))) return false;
  if (sub === "grep") { for (const a of rest) { if (a === "--") break; if (a === "--open-files-in-pager" || a.startsWith("--open-files-in-pager=") || (/^-[A-Za-z0-9]*O/.test(a) && !a.startsWith("--"))) return false; } }
  if (READONLY_GIT_SUBS.has(sub)) return true;
  if (sub === "worktree") return rest[0] === "list" && rest.slice(1).every((a) => ["-v", "--porcelain", "--porcelain=v1", "--porcelain=v2", "-n"].includes(a));
  if (sub === "stash") return rest[0] === "list" || rest[0] === "show";
  if (sub === "branch") return gitListArgsOk(rest, ["--list", "-l", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose", "--show-current"], false);
  if (sub === "tag") return !rest.length || gitListArgsOk(rest, ["-l", "--list", "-v", "--verify"], true);
  if (sub === "remote") { const a0 = rest[0]; if (a0 === "-v" || a0 === "--verbose") return rest.length === 1; if (a0 === "get-url") return rest.length >= 2 && rest.length <= 3 && rest.slice(1).every((a) => a === "--push" || a === "--all" || !a.startsWith("-")); if (a0 === "show") return rest.length >= 2 && rest.slice(1).every((a) => a === "-n" || !a.startsWith("-")); return false; }
  if (sub !== "config") return false;
  let read = false, pos = 0;
  const ok = new Set(["--get", "--get-all", "--get-regexp", "--list", "-l", "--local", "--global", "--system", "--worktree", "--file", "-f", "--show-origin", "--show-scope", "--null", "-z", "--name-only", "--type", "--bool", "--int", "--path", "--default"]);
  const valued = new Set(["--file", "-f", "--type", "--default"]);
  for (let j = 0; j < rest.length; j += 1) { const a = rest[j]; if (a.startsWith("-")) { const eq = a.includes("=") ? a.slice(0, a.indexOf("=")) : a; if (!ok.has(eq)) return false; if (eq === "--get" || eq === "--get-all" || eq === "--get-regexp" || eq === "--list" || eq === "-l") read = true; if (valued.has(eq) && !a.includes("=") && j + 1 < rest.length) j += 1; continue; } pos += 1; }
  return read && (rest.some((a) => a === "--list" || a === "-l") ? pos === 0 : pos >= 1 && pos <= 2);
}
type ShellTok = { text: string; vars: string[] };
export function isSafeReadOnlyShellCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  if (!command.trim() || command.length > 16384 || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(command) || command.includes("`") || command.includes("$(") || command.includes("<(")) return false;
  const segments: Array<{ toks: ShellTok[]; sep: string }> = [];
  let cur: ShellTok[] = [], tok = "", tokVars: string[] = [], inTok = false, quote: "'" | '"' | null = null;
  const flushTok = () => { if (inTok) { cur.push({ text: tok, vars: tokVars }); tok = ""; tokVars = []; inTok = false; } };
  const flushSeg = (sep: string, allowEmpty = false) => { flushTok(); if (!cur.length) return allowEmpty; segments.push({ toks: cur, sep }); cur = []; return true; };
  const matchVar = (idx: number, dq: boolean): { len: number; name: string } | null => {
    const rest = command.slice(idx + 1), m = /^(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(rest);
    if (m) return { len: 1 + m[0].length, name: m[1] || m[2] };
    const nx = command[idx + 1] ?? "";
    return (dq ? /[A-Za-z_0-9@*#?$!{('\-]/ : /[A-Za-z_0-9@*#?$!{('"\\\-]/).test(nx) ? { len: 0, name: "" } : null;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") { if (ch === "\n" || ch === "\r") return false; if (ch === "'") quote = null; else tok += ch; inTok = true; continue; }
    if (quote === '"') {
      if (ch === "\n" || ch === "\r") return false;
      if (ch === '"') { quote = null; continue; }
      if (ch === "\\") { const nx = command[i + 1]; if (nx === undefined) return false; if (nx === '"' || nx === "\\" || nx === "$") { tok += nx; i += 1; } else tok += ch; inTok = true; continue; }
      if (ch === "$") { const v = matchVar(i, true); if (v) { if (!v.len) return false; tokVars.push(v.name); tok += command.slice(i, i + v.len); i += v.len - 1; inTok = true; continue; } }
      tok += ch; inTok = true; continue;
    }
    if (ch === "\n" || ch === "\r") { if (ch === "\r" && command[i + 1] === "\n") i += 1; flushSeg("\n", true); continue; }
    if (ch === "\\") { const nx = command[i + 1]; if (nx === undefined || nx === "\n" || nx === "\r") return false; tok += nx; inTok = true; i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; inTok = true; continue; }
    if (ch === " " || ch === "\t") { flushTok(); continue; }
    if (ch === "$") { const v = matchVar(i, false); if (v) { if (!v.len) return false; tokVars.push(v.name); tok += command.slice(i, i + v.len); i += v.len - 1; inTok = true; continue; } }
    if (ch === ">" || ch === "<") {
      if (ch === ">") {
        const boundaryAt = (idx: number) => idx >= command.length || /[\s|;&]/.test(command[idx]);
        if (tok === "2" && command.startsWith(">/dev/null", i) && boundaryAt(i + 10)) { tok = ""; tokVars = []; inTok = false; i += 9; continue; }
        if (tok === "2" && command.startsWith(">&1", i) && boundaryAt(i + 3)) { tok = ""; tokVars = []; inTok = false; i += 2; continue; }
        if (tok === "1" && command.startsWith(">&2", i) && boundaryAt(i + 3)) { tok = ""; tokVars = []; inTok = false; i += 2; continue; }
      }
      return false;
    }
    if (ch === "&") { if (command[i + 1] === "&") { if (!flushSeg("&&")) return false; i += 1; continue; } return false; }
    if (ch === "|") { if (command[i + 1] === "&") return false; const sep = command[i + 1] === "|" ? "||" : "|"; if (!flushSeg(sep)) return false; if (sep === "||") i += 1; continue; }
    if (ch === ";") { if (command[i + 1] === ";") return false; if (!flushSeg(";")) return false; continue; }
    if (ch === "(" || ch === ")" || ch === "{" || ch === "}" || ch === "#") return false;
    tok += ch; inTok = true;
  }
  if (quote) return false;
  flushTok();
  if (cur.length) segments.push({ toks: cur, sep: "" });
  else if (segments.length && ["&&", "||", "|"].includes(segments[segments.length - 1].sep)) return false;
  if (!segments.length) return false;
  const loopStack: Array<{ name: string; needDo: boolean; bodyCount: number }> = [];
  for (const segObj of segments) {
    let toks = segObj.toks;
    const top = loopStack[loopStack.length - 1];
    if (toks[0].text === "done" && !toks[0].vars.length) { if (toks.length !== 1 || !top || top.needDo || top.bodyCount < 1) return false; loopStack.pop(); continue; }
    if (top?.needDo) { if (toks[0].text !== "do" || toks[0].vars.length) return false; top.needDo = false; toks = toks.slice(1); if (!toks.length) continue; }
    else if (toks[0].text === "do" && !toks[0].vars.length) return false;
    if (toks[0].text === "for" && !toks[0].vars.length) {
      if ((segObj.sep !== ";" && segObj.sep !== "\n") || toks.length < 4 || toks[2].text !== "in" || toks[2].vars.length || !SAFE_IDENT_RE.test(toks[1].text) || toks[1].vars.length) return false;
      const words = toks.slice(3);
      if (words.some((w) => w.vars.length > 0 || !SAFE_FOR_WORD_RE.test(w.text) || w.text.startsWith("*") || w.text.startsWith("?"))) return false;
      if (top) top.bodyCount += 1;
      loopStack.push({ name: toks[1].text, needDo: true, bodyCount: 0 });
      continue;
    }
    if (top) top.bodyCount += 1;
    const activeVars = new Set(loopStack.map((l) => l.name));
    let idx = 0;
    while (idx < toks.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[idx].text)) { if (toks[idx].vars.length || !SAFE_ENV_RE.test(toks[idx].text) || !/^[A-Za-z0-9_./:@%+,=-]*$/.test(toks[idx].text.slice(toks[idx].text.indexOf("=") + 1))) return false; idx += 1; }
    const cmdTok = toks[idx], argToks = toks.slice(idx + 1);
    if (!cmdTok || cmdTok.vars.length) return false;
    const rawCmd = cmdTok.text, cmd = rawCmd.match(SAFE_BIN_PREFIX_RE)?.[1] ?? rawCmd;
    if (!cmd || cmd.includes("/") || !READONLY_SHELL_TOOLS.has(cmd)) return false;
    if (argToks.some((t) => t.vars.some((v) => !activeVars.has(v)) || (t.vars.length > 0 && t.text.startsWith("-")))) return false;
    const args = argToks.map((t) => t.text);
    if (cmd === "git") { const si = safeGitSubIdx(args); if (si < 0 || !args[si] || argToks[si].vars.length || !isSafeGitArgs(args)) return false; }
    else if (cmd === "rg" && args.some((a) => /^--(?:pre|pre-glob|hostname-bin)(?:=|$)/.test(a))) return false;
    else if (cmd === "find" && args.some((a) => a === "-exec" || a === "-execdir" || a === "-ok" || a === "-okdir" || a === "-delete" || a.startsWith("-fprint") || a.startsWith("-fls"))) return false;
    else if (cmd === "sort" && args.some((a) => (/^-[A-Za-z0-9]*o/.test(a) && !a.startsWith("--")) || /^--(?:output|compress-program)(?:=|$)/.test(a))) return false;
    else if (cmd === "sed" && (!argToks[1] || argToks[1].vars.length > 0 || !isStrictReadOnlySed(args))) return false;
    else if (cmd === "file" && args.some((a) => a === "--compile" || (/^-[A-Za-z0-9]*C/.test(a) && !a.startsWith("--")))) return false;
    else if (cmd === "tree" && args.some((a) => a === "--output" || a.startsWith("--output=") || (/^-[A-Za-z0-9]*o/.test(a) && !a.startsWith("--")))) return false;
    else if (cmd === "fd" && args.some((a) => a === "--exec" || a.startsWith("--exec=") || a === "--exec-batch" || a.startsWith("--exec-batch=") || (/^-[A-Za-z0-9]*[xX]/.test(a) && !a.startsWith("--")))) return false;
    else if ((cmd === "ag" || cmd === "ack") && args.some((a) => a === "--pager" || a.startsWith("--pager="))) return false;
    else if (cmd === "date" && args.some((a) => !SAFE_DATE_ARG_RE.test(a))) return false;
    else if (cmd === "[") { if (args[args.length - 1] !== "]") return false; }
    else if (cmd === "command") { let j = 0; while (j < args.length && (args[j] === "-v" || args[j] === "-V")) j += 1; if (j === 0 || j >= args.length || args.slice(j).some((a) => a.startsWith("-"))) return false; }
    else if (Object.prototype.hasOwnProperty.call(VERSION_ONLY_FLAGS, cmd)) { if (args.length !== 1 || !VERSION_ONLY_FLAGS[cmd].has(args[0])) return false; }
    else if (cmd === "uniq") {
      let pos = 0, endFlags = false;
      for (let j = 0; j < args.length; j += 1) {
        const a = args[j];
        if (!endFlags && a === "--") { endFlags = true; continue; }
        if (!endFlags && a.startsWith("-") && a !== "-") { if (["-f", "-s", "-w", "--skip-fields", "--skip-chars", "--check-chars"].includes(a)) j += 1; continue; }
        pos += 1; endFlags = true; if (pos > 1) return false;
      }
    }
  }
  return loopStack.length === 0;
}
export function extractPermissionShellCommand(req: unknown): string | null {
  if (!req || typeof req !== "object") return null;
  const r = req as Record<string, unknown>, detail = r.detail && typeof r.detail === "object" ? (r.detail as Record<string, unknown>) : null, input = r.input && typeof r.input === "object" ? (r.input as Record<string, unknown>) : null;
  for (const c of [detail?.type === "shell" ? detail.command : null, input?.CommandLine, input?.commandLine, input?.command, input?.cmd]) if (typeof c === "string" && c.trim()) return c;
  return null;
}
export function evaluatePermissionBefore(req: unknown, role?: string | null): PermissionResponse | null {
  if (!req || typeof req !== "object") return null;
  const command = extractPermissionShellCommand(req);
  if (command !== null) { if (!isSafeReadOnlyShellCommand(command)) return null; const selectedActionId = permissionActionId(req, "allow"); return selectedActionId ? { behavior: "allow", selectedActionId } : { behavior: "allow" }; }
  const name = typeof (req as { name?: unknown }).name === "string" ? (req as { name: string }).name : "";
  if (!READONLY_ROLES.has(String(role ?? "").trim().toLowerCase()) || !name.trim() || (/(?:stdin|stdout|terminal|shell|command)$/i.test(name.trim()) && !/file|edit/i.test(name)) || !FILE_WRITE_TOOL_RE.test(name.trim())) return null;
  const selectedActionId = permissionActionId(req, "deny");
  return selectedActionId ? { behavior: "deny", selectedActionId } : { behavior: "deny" };
}
