import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import { execCommand } from "@getpaseo/plugin/server";
import {
  ORCHESTRATOR_TITLE_RE,
  TASK_BRANCH_RE,
  emitTelemetry,
  inspectWorktreeFast,
  isPluginBypassed,
  resolveProviderPair,
} from "./server/config";
import { checkAdmission, evaluateAgentCreateBefore, evaluateAgentOpenBefore } from "./server/guards";
import { MergeTrain, notifyParentQueued } from "./server/merge-train";
import { ControlStateStore, type AgentAccess } from "./server/state";
import { createPipelineTools } from "./server/tools";
import { handleTurnAfter, startWatchdog, stopAndConfirm } from "./server/watchdog";

function recordTrackedAgent(agent: PluginHookAgent, store: ControlStateStore): void {
  const ctrl =
    agent.metadata && typeof agent.metadata["pipeline.control"] === "object" && agent.metadata["pipeline.control"]
      ? (agent.metadata["pipeline.control"] as Record<string, unknown>)
      : null;
  const wt = agent.cwd ? inspectWorktreeFast(agent.cwd) : null;
  const now = Date.now();
  const role = typeof ctrl?.role === "string" ? ctrl.role.trim().toLowerCase() || null : null;
  const title = typeof agent.title === "string" ? agent.title : "";
  const isOrchestrator = ctrl?.isOrchestrator === true || role === "shangshu" || ORCHESTRATOR_TITLE_RE.test(title);
  const access: AgentAccess = isOrchestrator
    ? "reader"
    : ctrl?.access === "reviewer" || ctrl?.access === "reader" || ctrl?.access === "writer"
      ? ctrl.access
      : "writer";
  const rawPair =
    typeof ctrl?.providerPair === "string" && ctrl.providerPair.trim()
      ? ctrl.providerPair.trim()
      : agent.provider || null;
  const providerPair = rawPair ? resolveProviderPair(rawPair, null, role) || rawPair : null;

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
    providerPair,
    title: agent.title,
    sliceKey: typeof ctrl?.sliceKey === "string" ? ctrl.sliceKey : null,
    startedAt: now,
    lastActivityAt: now,
    inTurn: true,
    stallHandled: false,
  });
}

export default function contribute(server: PluginServerContext) {
  const store = new ControlStateStore();
  const mergeTrain = new MergeTrain(store, server.notifications);
  const tools = createPipelineTools(store, mergeTrain);
  let lastPaseo: PaseoApi | null = null;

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
        const meta = request.metadata?.["pipeline.control"] as Partial<{ access: AgentAccess; isOrchestrator: boolean }> | undefined;
        if (tracked || meta) checkAdmission(request.cwd, tracked ?? {
          access: meta?.access ?? "writer", isOrchestrator: meta?.isOrchestrator === true,
        }, store, request.agentId);
      }
      return evaluateAgentOpenBefore(request, tools);
    }),
  );

  unsubs.push(
    server.addHook("agent.create.after", async ({ agent }, ctx) => {
      lastPaseo = ctx.paseo;
      if (isPluginBypassed()) return;
      // Defense-in-depth: if a tracked non-orchestrator slice worker bypassed create.before and spawned a child, stop it immediately.
      if (agent.parentAgentId) {
        const parent = store.getAgent(agent.parentAgentId);
        const parentIsWorker = Boolean(
          parent && !parent.isOrchestrator && (parent.sliceKey || (parent.branch && TASK_BRANCH_RE.test(parent.branch))),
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
      // the conflicting newcomer and retain its lock until termination is confirmed.
      recordTrackedAgent(agent, store);
      const rec = store.getAgent(agent.id)!;
      try {
        checkAdmission(agent.cwd, rec, store, agent.id);
      } catch (error) {
        const stopped = await stopAndConfirm(rec, store, ctx.paseo);
        const message = `[pipeline-control] Turn conflict ${agent.id}: ${String(error)}. ${stopped ? "Stopped" : "Stop unconfirmed; lock retained"}.`;
        await notifyParentQueued(ctx.paseo, agent.parentAgentId, message);
        await server.notifications.send({ title: "Pipeline turn conflict", body: message });
      }
    }),
  );

  unsubs.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, ctx) => {
      lastPaseo = ctx.paseo;
      await handleTurnAfter({ agent, outcome }, ctx.paseo, store, mergeTrain);
    }),
  );

  const releaseAgent = (agentId: string) => {
    store.removeAgent(agentId);
    for (const r of store.listReviews()) {
      if (r.agentId === agentId && r.status === "running") {
        store.updateReview(r.key, { status: "failed", verdict: "INCOMPLETE" });
      }
    }
  };

  unsubs.push(
    server.addHook("agent.close.after", async ({ agent }) => {
      releaseAgent(agent.id);
    }),
  );

  unsubs.push(
    server.addHook("agent.archive.after", async ({ agent }) => {
      releaseAgent(agent.id);
    }),
  );

  const stopWatchdog = startWatchdog(store, server.notifications, () => lastPaseo);
  store.reconcileOnBoot();

  return async () => {
    stopWatchdog();
    for (const off of unsubs) off();
  };
}
