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
import type { ControlStateStore, TrackedAgentRecord } from "./state";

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

export async function stopAndConfirm(rec: TrackedAgentRecord, store: ControlStateStore, paseo: PaseoApi): Promise<boolean> {
  if (store.getAgent(rec.agentId) !== rec) return false;
  try {
    await execCommand("paseo", ["stop", rec.agentId], { timeout: 10_000 });
    const status = (await paseo.agents.ref(rec.agentId).refresh())?.agent?.status;
    if (!status || !["idle", "closed", "error"].includes(status)) return false;
    const current = store.getAgent(rec.agentId);
    if (current === rec) store.touchAgent(rec.agentId, { inTurn: false, stallHandled: true });
    else if (current?.inTurn) return false;
    return true;
  } catch (err) {
    console.error("[pipeline-control] stop unconfirmed", rec.agentId, String(err));
    return false;
  }
}

export async function checkReviewers(store: ControlStateStore, notifications: PluginNotifications, paseo: PaseoApi) {
  const threshold = reviewStallMs();
  for (const rec of store.listActiveAgents()) {
    if (!rec.inTurn || rec.access !== "reviewer" || rec.stallHandled || Date.now() - rec.lastActivityAt < threshold) continue;
    try {
      const ref = paseo.agents.ref(rec.agentId);
      const status = (await ref.refresh())?.agent?.status;
      if (store.getAgent(rec.agentId) !== rec) continue;
      if (status !== "running") {
        if (status && ["idle", "closed", "error"].includes(status)) store.touchAgent(rec.agentId, { inTurn: false });
        continue;
      }
      // Lifecycle timestamps bound the turn, not the last tool or assistant activity.
      const page = await ref.timeline.refetch({ direction: "tail", limit: 1 });
      const at = Date.parse(page.entries.at(-1)?.timestamp ?? "");
      if (page.error || page.hasNewer || !Number.isFinite(at) || store.getAgent(rec.agentId) !== rec) continue;
      const last = Math.max(rec.lastActivityAt, at);
      const elapsed = Date.now() - last;
      if (elapsed < threshold) {
        store.touchAgent(rec.agentId, { lastActivityAt: last });
        continue;
      }
      const stopped = await stopAndConfirm(rec, store, paseo);
      const elapsedSec = Math.floor(elapsed / 1000);
      const pair = rec.providerPair;
      if (stopped && pair) markProviderUnhealthy(pair, { reason: `reviewer stalled ${elapsedSec}s` });
      const action = stopped ? "reviewer_stall_cancel" : "reviewer_stop_unconfirmed";
      emitTelemetry({ event: "watchdog", action, agentId: rec.agentId, pair, elapsedSec, cwd: rec.cwd });
      const body = `[pipeline-control] Reviewer ${rec.agentId.slice(0, 8)} silent ${elapsedSec}s. ${stopped
        ? "Stop confirmed. Re-dispatch independent review."
        : "Stop unconfirmed. Check status before dispatching anyone else."}`;
      await notifyParentQueued(paseo, rec.parentAgentId, body);
      await notifications.send({ title: "Reviewer inactivity", body, key: `reviewer-stall:${rec.agentId}` });
    } catch (err) {
      console.error("[pipeline-control] review activity unavailable", rec.agentId, String(err));
    }
  }
}

export function startWatchdog(store: ControlStateStore, notifications: PluginNotifications, getPaseo: () => PaseoApi | null) {
  let busy = false;
  const timer = setInterval(async () => {
    const paseo = getPaseo();
    if (busy || isPluginBypassed() || !paseo) return;
    busy = true;
    try { await checkReviewers(store, notifications, paseo); }
    finally { busy = false; }
  }, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
