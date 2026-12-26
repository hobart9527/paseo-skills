import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import {execCommand } from "@getpaseo/plugin/server";
import {TASK_BRANCH_RE, clearAgentGuardFile, emitTelemetry, inspectWorktreeFast, isPluginBypassed, notifyParentQueued, resolveProviderPair, } from "./server/config";
import {checkAdmission, evaluateAgentCreateBefore, evaluateAgentOpenBefore, evaluatePermissionBefore, extractLeaseScope, hasWorkerControlLabels, isManagedProvenance, managedFromControlMeta, recoverSessionIntent, type PermissionResponse, type RecoveredSessionIntent, } from "./server/guards";
import {ControlStateStore } from "./server/state";
import {createPipelineTools } from "./server/tools";
import {auditLeaseTurn, auditReaderTurn, handleTurnAfter, isReviewReconciling, maybeWakeReaderBatchComplete, reconcileReviewCompletion, startWatchdog, stopAndConfirm } from "./server/watchdog";
function recordTrackedAgent(
  agent: PluginHookAgent,
  store: ControlStateStore,
  recoveredAtOpen?: RecoveredSessionIntent,
): void {
  const ctrl =
    agent.metadata && typeof agent.metadata["pipeline.control"] === "object" && agent.metadata["pipeline.control"]
      ? (agent.metadata["pipeline.control"] as Record<string, unknown>)
      : null;
  const wt = agent.cwd ? inspectWorktreeFast(agent.cwd) : null;
  const now = Date.now();
  const title = typeof agent.title === "string" ? agent.title : "";
  const explicitIdentity = Boolean(
    (typeof ctrl?.role === "string" && ctrl.role.trim()) ||
      ctrl?.access === "reviewer" ||
      ctrl?.access === "reader" ||
      ctrl?.access === "writer" ||
      ctrl?.isOrchestrator === true,
  );
  let recovered: RecoveredSessionIntent;
  if (explicitIdentity) {
    recovered = recoverSessionIntent({
      title,
      role: ctrl?.role,
      access: ctrl?.access,
      isOrchestrator: ctrl?.isOrchestrator,
    });
  } else {
    const modeId = typeof (agent as { modeId?: unknown }).modeId === "string" ? (agent as { modeId?: string }).modeId : null;
    const fromTitle = recoverSessionIntent({ title, labels: (agent as { labels?: Readonly<Record<string, string>> }).labels, modeId });
    recovered =
      recoveredAtOpen && fromTitle.role === null && fromTitle.access === "writer" && !fromTitle.isOrchestrator
        ? recoveredAtOpen
        : fromTitle;
  }
  const { role, access, isOrchestrator } = recovered;
  const managed = managedFromControlMeta(ctrl, title) || Boolean(agent.parentAgentId);
  const rawPair =
    typeof ctrl?.providerPair === "string" && ctrl.providerPair.trim()
      ? ctrl.providerPair.trim()
      : agent.provider || null;
  const providerPair = rawPair ? resolveProviderPair(rawPair, null, role) || rawPair : null;
  const prev = store.getAgent(agent.id);
  const labelLease = (agent as { labels?: Readonly<Record<string, string>> }).labels;
  const parsedLease = extractLeaseScope(ctrl, labelLease);
  const writeScope = parsedLease.length ? parsedLease : (prev?.writeScope ?? []);
  const readerBatchId = typeof ctrl?.readerBatchId === "string" ? ctrl.readerBatchId : (prev?.readerBatchId ?? null);
  const readerSlug = typeof ctrl?.readerSlug === "string" ? ctrl.readerSlug : (prev?.readerSlug ?? null);
  store.upsertAgent({
    agentId: agent.id,
    parentAgentId: agent.parentAgentId,
    workspaceId: agent.workspaceId,
    cwd: agent.cwd,
    repoRoot: (typeof ctrl?.repoRoot === "string" ? ctrl.repoRoot : null) || wt?.primaryRoot || null,
    wtRoot: (typeof ctrl?.wtRoot === "string" ? ctrl.wtRoot : null) || wt?.wtRoot || null,
    branch: (typeof ctrl?.branch === "string" ? ctrl.branch : null) || wt?.branch || null,
    role,
    access,
    isOrchestrator,
    managed,
    providerPair,
    title: agent.title,
    ...(writeScope.length ? { writeScope } : {}),
    ...(prev?.changesStartedBranches?.length ? { changesStartedBranches: prev.changesStartedBranches } : {}),
    ...(readerBatchId ? { readerBatchId } : {}),
    ...(readerSlug ? { readerSlug } : {}),
    ...(prev ? { readerSnapshotWorktree: prev.readerSnapshotWorktree, readerSnapshotWorkspaceId: prev.readerSnapshotWorkspaceId, readerSourceWorktree: prev.readerSourceWorktree, readerBaselineHashes: prev.readerBaselineHashes, readerBaselineDirty: prev.readerBaselineDirty } : {}),
    startedAt: now,
    lastActivityAt: now,
    inTurn: true,
    stallHandled: false,
  });
}
export default function contribute(server: PluginServerContext) {
  const store = new ControlStateStore();
  const tools = createPipelineTools(store);
  const openedSessions = new Map<string, RecoveredSessionIntent>();
  let lastPaseo: PaseoApi | null = null;
  const answeredPermissions = new Set<string>();
  const handlePermissionRequest = async (paseo: PaseoApi, agentId: string, request: unknown, role: string | null, trigger: "hook" | "watchdog"): Promise<PermissionResponse | null> => {
    if (isPluginBypassed() || !request || typeof request !== "object" || !agentId) return null;
    const requestId = typeof (request as { id?: unknown }).id === "string" ? (request as { id: string }).id : "";
    const dedupeKey = requestId ? `${agentId}:${requestId}` : "";
    if (!dedupeKey || answeredPermissions.has(dedupeKey)) return null;
    const response = evaluatePermissionBefore(request, role);
    if (!response) return null;
    if (answeredPermissions.size >= 512) { const oldest = answeredPermissions.values().next().value; if (oldest) answeredPermissions.delete(oldest); }
    answeredPermissions.add(dedupeKey);
    try {
      await paseo.agents.ref(agentId).respondToPermission({ requestId, response });
      emitTelemetry({ event: "permission_guard", action: response.behavior, reasonCode: response.behavior === "allow" ? "readonly_shell_command" : "readonly_role_file_write", agentId, trigger });
    } catch (err) { console.error("[pipeline-control] permission response failed", agentId, requestId, String(err)); }
    return response;
  };
  const roleOfAgent = (agent: PluginHookAgent): string | null => {
    const tracked = store.getAgent(agent.id);
    if (tracked?.role) return tracked.role;
    const raw = agent.metadata && typeof agent.metadata["pipeline.control"] === "object" && agent.metadata["pipeline.control"] ? (agent.metadata["pipeline.control"] as Record<string, unknown>) : null;
    const modeId = typeof (agent as { modeId?: unknown }).modeId === "string" ? ((agent as { modeId?: string }).modeId ?? null) : null;
    return recoverSessionIntent({ title: agent.title, role: raw?.role, access: raw?.access, isOrchestrator: raw?.isOrchestrator, labels: (agent as { labels?: Readonly<Record<string, string>> }).labels, modeId }).role;
  };
  const unsubs: Array<() => void> = [];
  unsubs.push(
    server.addHook("agent.create.before", async ({ request }, ctx) => {
      lastPaseo = ctx.paseo;
      return evaluateAgentCreateBefore(request, store);
    }),
  );
  unsubs.push(
    server.addHook("agent.open.before", async ({ request }, ctx) => {
      lastPaseo = ctx.paseo;
      if (!isPluginBypassed() && request.purpose === "interactive") {
        const tracked = store.getAgent(request.agentId);
        const meta = request.metadata?.["pipeline.control"];
        const metaControl =
          meta && typeof meta === "object" ? (meta as Record<string, unknown>) : undefined;
        const labelManaged = hasWorkerControlLabels(request.labels);
        const metaWriteScope = extractLeaseScope(metaControl, request.labels);
        const intent = tracked
          ? {
              ...tracked,
              ...(metaWriteScope.length ? { writeScope: metaWriteScope } : {}),
              managed:
                (typeof tracked.managed === "boolean" ? tracked.managed : isManagedProvenance(tracked)) ||
                managedFromControlMeta(metaControl, request.title) ||
                labelManaged,
            }
          : {
              ...recoverSessionIntent({
                title: request.title,
                role: metaControl?.role,
                access: metaControl?.access,
                isOrchestrator: metaControl?.isOrchestrator,
                labels: request.labels,
              }),
              managed: managedFromControlMeta(metaControl, request.title) || labelManaged,
              parentAgentId: typeof metaControl?.parentAgentId === "string" ? metaControl.parentAgentId : null,
              via: typeof metaControl?.via === "string" ? metaControl.via : null,
              title: request.title,
              ...(metaWriteScope.length ? { writeScope: metaWriteScope } : {}),
            };
        checkAdmission(request.cwd, intent, store, request.agentId);
        openedSessions.set(request.agentId, {
          role: intent.role ?? null,
          access: intent.access,
          isOrchestrator: intent.isOrchestrator,
        });
      }
      return evaluateAgentOpenBefore(request, tools);
    }),
  );
  unsubs.push(
    server.addHook("agent.create.after", async ({ agent }, ctx) => {
      lastPaseo = ctx.paseo;
      if (isPluginBypassed()) return;
      // Defense-in-depth: if a tracked non-orchestrator worker bypassed create.before and spawned a child, stop it immediately.
      if (agent.parentAgentId) {
        const parent = store.getAgent(agent.parentAgentId);
        const parentIsWorker = Boolean(
          parent && !parent.isOrchestrator && (parent.writeScope?.length || (parent.branch && TASK_BRANCH_RE.test(parent.branch))),
        );
        if (parentIsWorker) {
          emitTelemetry({ event: "tool_guard", action: "deny", reasonCode: "worker_nested_dispatch_post", cwd: agent.cwd });
          try {
            await execCommand("paseo", ["stop", agent.id], { timeout: 5_000 });
          } catch {}
          return;
        }
      }
      recordTrackedAgent(agent, store);
    }),
  );
  unsubs.push(
    server.addHook("agent.turn.before", async ({ agent }, ctx) => {
      lastPaseo = ctx.paseo;
      if (isPluginBypassed()) return;
      // Warm sessions skip open.before. turn.before is notification-only: interrupt
      // conflicting managed/review newcomers (retaining the lock until stop is confirmed),
      // and warn once without blocking when ordinary writers merely share a worktree.
      recordTrackedAgent(agent, store, openedSessions.get(agent.id));
      const rec = store.getAgent(agent.id)!;
      let warning: Awaited<ReturnType<typeof checkAdmission>> = null;
      try {
        warning = checkAdmission(agent.cwd, rec, store, agent.id, { warnOnOrdinaryOverlap: true });
      } catch (error) {
        const stopped = await stopAndConfirm(rec, store, ctx.paseo);
        const message = `[pipeline-control] Turn conflict ${agent.id}: ${String(error)}. ${stopped ? "Stopped" : "Stop unconfirmed; lock retained"}.`;
        await notifyParentQueued(ctx.paseo, agent.parentAgentId, message);
        try {
          await server.notifications.send({ title: "Pipeline turn conflict", body: message });
        } catch (notifyErr) { console.error("[pipeline-control] conflict notification failed:", notifyErr); }
        return;
      }
      if (warning) {
        try {
          await server.notifications.send({ title: "Shared worktree warning", body: warning.message });
        } catch (notifyErr) { console.error("[pipeline-control] ordinary overlap notification failed:", notifyErr); }
      }
    }),
  );
  unsubs.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, ctx) => {
      lastPaseo = ctx.paseo;
      await handleTurnAfter({ agent, outcome }, ctx.paseo, store);
    }),
  );
  unsubs.push(
    server.addHook("agent.permission.before", async ({ agent, request }, ctx) => {
      lastPaseo = ctx.paseo;
      await handlePermissionRequest(ctx.paseo, agent.id, request, roleOfAgent(agent), "hook");
    }),
  );
  const releaseAgent = async (agentId: string, paseo: PaseoApi | null, trigger = "closed") => {
    const tracked = store.getAgent(agentId);
    const lease = store.findLeaseByAgent(agentId);
    if (lease) {
      if (tracked?.inTurn) store.touchAgent(agentId, { inTurn: false });
      if (lease.status === "running" && paseo) {
        await auditLeaseTurn(lease, { kind: "canceled", reason: `agent ${trigger}` }, paseo, store);
      } else {
        clearAgentGuardFile(lease.gitDir, agentId);
        if (lease.status === "running") {
          store.updateLease(lease.key, { status: "canceled" });
          const qTask = store.listQueuedTasks(lease.worktree, true).find((t) => t.slug === lease.slug && (t.agentId === lease.agentId || t.status === "dispatched"));
          if (qTask) store.updateQueuedTask(qTask.key, { status: "canceled" });
        }
      }
    } else if (tracked?.cwd) {
      const wt = inspectWorktreeFast(tracked.cwd);
      if (wt?.gitDir) clearAgentGuardFile(wt.gitDir, agentId);
    }
    for (const r of store.listReviews()) {
      if (r.agentId === agentId && r.status === "running") {
        if (paseo) {
          try {
            await reconcileReviewCompletion(r, tracked, paseo, store, trigger);
          } catch (err) { console.error("[pipeline-control] close-time review reconciliation failed", agentId, String(err)); }
        }
        const after = store.getReview(r.key);
        if (after && after.status === "running" && !isReviewReconciling(r.key)) store.updateReview(r.key, { status: "failed", verdict: "INCOMPLETE" });
      }
    }
    const wasActiveReader = tracked && tracked.inTurn && tracked.access === "reader" && tracked.role === "chanpin" && tracked.readerBatchId && tracked.parentAgentId;
    store.removeAgent(agentId);
    if (wasActiveReader && paseo) { if (!tracked.readerSnapshotWorktree && tracked.readerBaselineHashes) await auditReaderTurn(tracked, { kind: "canceled", reason: `agent ${trigger}` }, paseo, store); await maybeWakeReaderBatchComplete(tracked, { kind: "canceled", reason: `agent ${trigger}` }, paseo, store); }
  };
  unsubs.push(
    server.addHook("agent.close.after", async ({ agent }, ctx) => {
      if (ctx?.paseo) lastPaseo = ctx.paseo;
      openedSessions.delete(agent.id);
      await releaseAgent(agent.id, ctx?.paseo || lastPaseo, "closed");
    }),
  );
  unsubs.push(
    server.addHook("agent.archive.after", async ({ agent }, ctx) => {
      if (ctx?.paseo) lastPaseo = ctx.paseo;
      openedSessions.delete(agent.id);
      await releaseAgent(agent.id, ctx?.paseo || lastPaseo, "archived");
    }),
  );
  const stopWatchdog = startWatchdog(store, server.notifications, () => lastPaseo, handlePermissionRequest);
  store.reconcileOnBoot();
  return async () => {
    stopWatchdog();
    for (const off of unsubs) off();
  };
}
