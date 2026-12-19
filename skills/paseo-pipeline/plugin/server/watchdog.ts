import { execCommand, type PluginHookAgent, type PluginNotifications, type PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  PROVIDER_FAULT_RE,
  emitTelemetry,
  isPluginBypassed,
  markProviderUnhealthy,
  resolveHealthyFallback,
  reviewStallMs,
} from "./config";
import { notifyParentQueued, type MergeTrain } from "./merge-train";
import type { ControlStateStore } from "./state";

async function hasCleanCommitsAhead(worktree: string, baseBranch: string): Promise<boolean> {
  try {
    const status = await execCommand("git", ["status", "--porcelain"], { cwd: worktree, timeout: 5_000 });
    if (status.stdout.trim().length > 0) return false;
    const rev = await execCommand("git", ["rev-list", "--count", `${baseBranch}..HEAD`], { cwd: worktree, timeout: 5_000 });
    return Number(rev.stdout.trim()) > 0;
  } catch {
    return false;
  }
}

export async function handleTurnAfter(
  { agent, outcome }: { agent: PluginHookAgent; outcome: PluginTurnOutcome },
  paseo: PaseoApi,
  store: ControlStateStore,
  mergeTrain: MergeTrain,
): Promise<void> {
  if (isPluginBypassed()) return;
  const tracked = store.touchAgent(agent.id, { inTurn: false });

  if (outcome.kind === "failed") {
    const errMsg = outcome.error?.message || "";
    const pair = tracked?.providerPair || agent.provider;
    if (pair && PROVIDER_FAULT_RE.test(errMsg)) {
      markProviderUnhealthy(pair, { reason: errMsg });
      emitTelemetry({ event: "provider_circuit_breaker", action: "trip", pair, reason: errMsg.slice(0, 120), cwd: agent.cwd });
      const role = tracked?.role || (tracked?.access === "reviewer" ? "anchasi" : "gongbu");
      const fb = resolveHealthyFallback(role, pair);
      await notifyParentQueued(
        paseo,
        tracked?.parentAgentId || agent.parentAgentId,
        `[pipeline-control] Provider fault on \`${pair}\` (agent ${agent.id.slice(0, 8)}): ${errMsg.slice(0, 140)}. Marked cooling down${fb ? `; next dispatch for \`${role}\` will auto-failover to \`${fb.pair}\`` : ""}.`,
      );
    }
    const slice = tracked?.sliceKey ? store.getSlice(tracked.sliceKey) : store.findSliceByAgent(agent.id);
    if (slice) store.updateSlice(slice.key, { status: "failed", lastError: errMsg.slice(0, 200) });
    return;
  }

  if (outcome.kind === "canceled") {
    const slice = tracked?.sliceKey ? store.getSlice(tracked.sliceKey) : store.findSliceByAgent(agent.id);
    if (slice && slice.status === "running") store.updateSlice(slice.key, { status: "canceled", lastError: outcome.reason });
    return;
  }

  const slice = tracked?.sliceKey ? store.getSlice(tracked.sliceKey) : store.findSliceByAgent(agent.id);
  if (!slice || slice.status === "landed" || slice.status === "landing") return;

  store.updateSlice(slice.key, { status: "ready_to_land" });
  if (slice.autoLand) {
    const ready = await hasCleanCommitsAhead(slice.worktree, slice.baseBranch);
    if (ready) {
      mergeTrain.enqueue(
        {
          repoRoot: slice.repoRoot,
          branch: slice.branch,
          baseBranch: slice.baseBranch,
          verify: slice.verify,
          cleanup: slice.cleanup,
          parentAgentId: slice.parentAgentId || agent.parentAgentId,
          sliceKey: slice.key,
        },
        paseo,
      );
    } else {
      await notifyParentQueued(
        paseo,
        slice.parentAgentId || agent.parentAgentId,
        `[pipeline-control] Slice \`${slice.branch}\` finished turn without clean commits ahead of \`${slice.baseBranch}\`; skipped auto-land. Inspect worktree \`${slice.worktree}\`.`,
      );
    }
  }
}

export function startWatchdog(
  store: ControlStateStore,
  notifications: PluginNotifications,
  getPaseo: () => PaseoApi | null,
): () => void {
  const timer = setInterval(async () => {
    if (isPluginBypassed()) return;
    const paseo = getPaseo();
    if (!paseo) return;
    const now = Date.now();
    const threshold = reviewStallMs();

    for (const rec of store.listActiveAgents()) {
      if (!rec.inTurn || rec.stallHandled) continue;
      if (rec.access !== "reviewer") continue;
      if (now - rec.lastActivityAt < threshold) continue;

      try {
        const ref = paseo.agents.ref(rec.agentId);
        const snap = await ref.refresh();
        const status = snap?.agent?.status;
        if (status && status !== "running" && status !== "initializing") {
          store.touchAgent(rec.agentId, { inTurn: false });
          continue;
        }
      } catch {
        continue;
      }

      store.touchAgent(rec.agentId, { stallHandled: true, inTurn: false });
      const pair = rec.providerPair || "codex/unknown";
      const elapsedSec = Math.round((now - rec.lastActivityAt) / 1000);
      markProviderUnhealthy(pair, { reason: `reviewer stalled >${elapsedSec}s` });
      emitTelemetry({ event: "watchdog", action: "reviewer_stall_cancel", agentId: rec.agentId, pair, elapsedSec, cwd: rec.cwd });

      try {
        await execCommand("paseo", ["stop", rec.agentId], { timeout: 10_000 });
      } catch {}

      const fb = resolveHealthyFallback("anchasi", pair);
      const failoverHint = fb ? ` Failover target \`${fb.pair}\` is ready (provider \`${pair}\` marked cooling down).` : "";
      await notifyParentQueued(
        paseo,
        rec.parentAgentId,
        `[pipeline-control] Watchdog canceled stalled reviewer ${rec.agentId.slice(0, 8)} (\`${pair}\`, silent ${elapsedSec}s).${failoverHint} Re-dispatch reviewer cleanly to continue.`,
      );
      try {
        await notifications.send({
          title: "Stalled reviewer canceled",
          body: `${rec.title || rec.agentId.slice(0, 8)} (${pair}) stalled ${elapsedSec}s and was stopped.${failoverHint}`,
          key: `reviewer-stall:${rec.agentId}`,
          ...(rec.parentAgentId ? { open: { type: "agent", agentId: rec.parentAgentId } } : {}),
        });
      } catch {}
    }
  }, 30_000);

  timer.unref?.();
  return () => clearInterval(timer);
}
