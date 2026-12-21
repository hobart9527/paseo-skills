import path from "node:path";
import { execCommand, type PluginNotifications } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { emitTelemetry, realOr, resolvePipelineHome } from "./config";
import type { ControlStateStore } from "./state";

export interface NextWaveInfo {
  change?: string | null;
  allChecked?: boolean;
  ready?: string[];
  unchecked?: string[];
  closureOnly?: boolean;
  cue?: string;
}

export function computeWaveNextCue(nextWave: NextWaveInfo | null | undefined): string {
  const cue = typeof nextWave?.cue === "string" ? nextWave.cue.trim() : "";
  return cue ? ` ${cue}` : "";
}

export interface MergeTrainJob {
  repoRoot: string;
  branch: string;
  baseBranch?: string | null;
  verify?: string[];
  autoVerify?: boolean;
  autoReview?: boolean;
  noArchive?: boolean;
  timeoutMs?: number;
  parentAgentId?: string | null;
  sliceKey?: string | null;
}

export interface MergeTrainResult {
  ok: boolean;
  code: number;
  stage?: string;
  branch: string;
  base?: string;
  mergedSha?: string | null;
  escapedFiles?: string[];
  cleanup?: { removedWorktree?: boolean; deletedBranch?: boolean } | null;
  nextWave?: NextWaveInfo | null;
  error?: string;
  raw?: Record<string, unknown>;
}

function parseJsonLoose(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed = JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
        return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      } catch {}
    }
    return null;
  }
}

export async function runPipelineJson(
  args: string[],
  { cwd, timeout = 300_000, signal }: { cwd: string; timeout?: number; signal?: AbortSignal },
): Promise<{ status: number; data: Record<string, unknown> | null; stdout: string; stderr: string }> {
  const cli = path.join(resolvePipelineHome(), "pipeline-run.mjs");
  try {
    const { stdout, stderr } = await execCommand("node", [cli, ...args], { cwd, timeout, signal });
    return { status: 0, data: parseJsonLoose(stdout), stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const stdout = typeof e.stdout === "string" ? e.stdout : "";
    const stderr = typeof e.stderr === "string" ? e.stderr : e.message || "";
    const status = typeof e.code === "number" ? e.code : 1;
    return { status, data: parseJsonLoose(stdout), stdout, stderr };
  }
}

export async function notifyParentQueued(paseo: PaseoApi, parentAgentId: string | null | undefined, message: string): Promise<void> {
  if (!parentAgentId) return;
  try {
    await paseo.agents.ref(parentAgentId).send(message, { activeTurnBehavior: "queue" });
  } catch (err) {
    console.error(`[pipeline-control] failed queued notify to ${parentAgentId}:`, err);
  }
}

export class MergeTrain {
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly pendingCounts = new Map<string, number>();
  private readonly queuedSlices = new Map<string, Promise<MergeTrainResult>>();

  constructor(
    private readonly store: ControlStateStore,
    private readonly notifications: PluginNotifications,
  ) {}

  queueDepth(repoRoot: string): number {
    return this.pendingCounts.get(realOr(repoRoot)) ?? 0;
  }

  enqueue(
    job: MergeTrainJob,
    paseo: PaseoApi,
    signal?: AbortSignal,
  ): { position: number; promise: Promise<MergeTrainResult> } {
    const key = realOr(job.repoRoot);
    const sliceKey = job.sliceKey || this.store.sliceKey(job.repoRoot, job.branch);
    const inflight = this.queuedSlices.get(sliceKey);
    if (inflight) return { position: this.queueDepth(job.repoRoot), promise: inflight };
    const nextCount = (this.pendingCounts.get(key) ?? 0) + 1;
    this.pendingCounts.set(key, nextCount);
    const prev = this.chains.get(key) ?? Promise.resolve();

    const run = async (): Promise<MergeTrainResult> => {
      try {
        return await this.execute(job, paseo, signal);
      } finally {
        this.queuedSlices.delete(sliceKey);
        const cur = (this.pendingCounts.get(key) ?? 1) - 1;
        if (cur <= 0) this.pendingCounts.delete(key);
        else this.pendingCounts.set(key, cur);
      }
    };

    const nextPromise = prev.then(run, run);
    this.queuedSlices.set(sliceKey, nextPromise);
    this.chains.set(
      key,
      nextPromise.catch(() => {}),
    );
    return { position: nextCount, promise: nextPromise };
  }

  private async execute(job: MergeTrainJob, paseo: PaseoApi, signal?: AbortSignal): Promise<MergeTrainResult> {
    const sliceKey = job.sliceKey || this.store.sliceKey(job.repoRoot, job.branch);
    this.store.updateSlice(sliceKey, { status: "landing", lastError: null });

    const args = ["land-slice", job.branch, "--feature-only", "--cleanup"];
    if (job.baseBranch) args.push("--base", job.baseBranch);
    for (const v of job.verify ?? []) args.push("--verify", v);
    if (job.autoVerify === false) args.push("--no-auto-verify");
    if (job.autoReview) args.push("--auto-review");
    if (job.noArchive) args.push("--no-archive");
    args.push("--cwd", job.repoRoot, "--json");

    const res = await runPipelineJson(args, { cwd: job.repoRoot, timeout: job.timeoutMs ?? 300_000, signal });
    const data = res.data || {};
    const ok = res.status === 0 && data.ok === true;
    const nextWave =
      data.nextWave && typeof data.nextWave === "object" ? (data.nextWave as NextWaveInfo) : null;

    const result: MergeTrainResult = {
      ok,
      code: typeof data.code === "number" ? data.code : res.status,
      stage: typeof data.stage === "string" ? data.stage : undefined,
      branch: job.branch,
      base: typeof data.base === "string" ? data.base : job.baseBranch || undefined,
      mergedSha: typeof data.mergedSha === "string" ? data.mergedSha : null,
      escapedFiles: Array.isArray(data.escapedFiles) ? (data.escapedFiles as string[]) : undefined,
      cleanup: (data.cleanup as MergeTrainResult["cleanup"]) ?? null,
      nextWave,
      error: ok ? undefined : (typeof data.error === "string" ? data.error : res.stderr.trim() || "land-slice failed"),
      raw: data,
    };

    if (ok) {
      this.store.updateSlice(sliceKey, { status: "landed", mergedSha: result.mergedSha, lastError: null });
      const remainingWriters = this.store.countActiveWritersForRepo(job.repoRoot).length;
      const remainingQueue = Math.max(0, this.queueDepth(job.repoRoot) - 1);
      const pendingSiblings = this.store.listSlices(job.repoRoot, false).some((s) => s.key !== sliceKey && (s.status === "ready_to_land" || s.status === "failed"));
      const isWaveComplete = remainingWriters === 0 && remainingQueue === 0 && !pendingSiblings;
      const nextCue = isWaveComplete ? computeWaveNextCue(nextWave) : "";
      const waveSuffix = isWaveComplete ? ` [wave complete: 0 active writers, 0 queued]${nextCue}` : "";
      emitTelemetry({ event: "merge_train", verdict: "landed", branch: job.branch, cwd: job.repoRoot, ok: true });
      await notifyParentQueued(
        paseo,
        job.parentAgentId,
        `[pipeline-control] Merge train landed \`${job.branch}\` -> \`${result.base || "base"}\` @ \`${result.mergedSha?.slice(0, 7) || "HEAD"}\`${result.cleanup?.removedWorktree ? " (worktree cleaned)" : ""}.${waveSuffix}`,
      );
    } else {
      this.store.updateSlice(sliceKey, { status: "failed", lastError: result.error || "land failed" });
      emitTelemetry({
        event: "merge_train",
        verdict: "failed",
        stage: result.stage || "land-slice",
        branch: job.branch,
        cwd: job.repoRoot,
        ok: false,
      });
      await notifyParentQueued(
        paseo,
        job.parentAgentId,
        `[pipeline-control] Merge train FAILED for \`${job.branch}\` (stage: ${result.stage || "land-slice"}, code: ${result.code}): ${result.error}`,
      );
      try {
        await this.notifications.send({
          title: `Slice land failed: ${job.branch}`,
          body: (result.error || "land-slice failed").slice(0, 240),
          key: `slice-land-failed:${job.branch}`,
          ...(job.parentAgentId ? { open: { type: "agent", agentId: job.parentAgentId } } : {}),
        });
      } catch {}
    }

    return result;
  }
}
