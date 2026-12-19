import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookAgent, PluginServerContext } from "@getpaseo/plugin/server";
import { execCommand } from "@getpaseo/plugin/server";
import { TASK_BRANCH_RE, emitTelemetry, inspectWorktreeFast, isPluginBypassed } from "./server/config";
import { evaluateAgentCreateBefore, evaluateAgentOpenBefore } from "./server/guards";
import { MergeTrain } from "./server/merge-train";
import { ControlStateStore, type AgentAccess } from "./server/state";
import { createPipelineTools } from "./server/tools";
import { handleTurnAfter, startWatchdog } from "./server/watchdog";

function recordTrackedAgent(agent: PluginHookAgent, store: ControlStateStore): void {
  const ctrl =
    agent.metadata && typeof agent.metadata["pipeline.control"] === "object" && agent.metadata["pipeline.control"]
      ? (agent.metadata["pipeline.control"] as Record<string, unknown>)
      : null;
  const wt = agent.cwd ? inspectWorktreeFast(agent.cwd) : null;
  const now = Date.now();
  const access: AgentAccess =
    ctrl?.access === "reviewer" || ctrl?.access === "reader" || ctrl?.access === "writer" ? ctrl.access : "writer";

  store.upsertAgent({
    agentId: agent.id,
    parentAgentId: agent.parentAgentId,
    workspaceId: agent.workspaceId,
    cwd: agent.cwd,
    repoRoot: (typeof ctrl?.repoRoot === "string" ? ctrl.repoRoot : null) || wt?.primaryRoot || null,
    wtRoot: (typeof ctrl?.wtRoot === "string" ? ctrl.wtRoot : null) || wt?.wtRoot || null,
    branch: (typeof ctrl?.branch === "string" ? ctrl.branch : null) || wt?.branch || null,
    role: typeof ctrl?.role === "string" ? ctrl.role : null,
    access,
    isOrchestrator: ctrl?.isOrchestrator === true,
    providerPair: agent.provider || null,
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
      if (!store.getAgent(agent.id)) recordTrackedAgent(agent, store);
      else store.touchAgent(agent.id, { inTurn: true, stallHandled: false });
    }),
  );

  unsubs.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, ctx) => {
      lastPaseo = ctx.paseo;
      await handleTurnAfter({ agent, outcome }, ctx.paseo, store, mergeTrain);
    }),
  );

  unsubs.push(
    server.addHook("agent.close.after", async ({ agent }) => {
      store.removeAgent(agent.id);
    }),
  );

  unsubs.push(
    server.addHook("agent.archive.after", async ({ agent }) => {
      store.removeAgent(agent.id);
    }),
  );

  const stopWatchdog = startWatchdog(store, server.notifications, () => lastPaseo);

  return async () => {
    stopWatchdog();
    for (const off of unsubs) off();
  };
}
