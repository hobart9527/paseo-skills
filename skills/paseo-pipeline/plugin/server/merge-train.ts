import fs from "node:fs";
import path from "node:path";
import { execCommand, type PluginNotifications } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import { emitTelemetry, inspectWorktreeFast, readBoundChange, realOr, resolvePipelineHome } from "./config";
import type { ControlStateStore } from "./state";

const TASK_HEADER_RE = /^\s*[-*]\s*\[([ xX])\]\s+(?:\d+(?:\.\d+)*\s+)?([A-Za-z][A-Za-z0-9]*-\d+)(?::\s*|\s+)(.*)$/;
const CLOSURE_TASK_RE = /\b(?:closure|independent review|tier2-verify[^\n]*--closure)\b/i;

function findWorktreeForBranch(repoRoot: string, branch: string): Promise<string | null> {
  return execCommand("git", ["worktree", "list", "--porcelain"], { cwd: repoRoot, timeout: 5_000 })
    .then(({ stdout }) => {
      let curPath: string | null = null;
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith("worktree ")) curPath = line.slice(9).trim();
        else if (line === `branch refs/heads/${branch}` && curPath) return curPath;
        else if (!line.trim()) curPath = null;
      }
      return null;
    })
    .catch(() => null);
}

export async function computeWaveNextCue(repoRoot: string, baseBranch: string | undefined): Promise<string> {
  if (!baseBranch) return "";
  const wtPath = await findWorktreeForBranch(repoRoot, baseBranch);
  if (!wtPath) return "";
  const wt = inspectWorktreeFast(wtPath);
  const bound = readBoundChange(wt?.gitDir);
  if (!bound || bound.mode !== "openspec" || !bound.change) return "";
  const tasksPath = path.join(wtPath, "openspec", "changes", bound.change, "tasks.md");
  let raw = "";
  try { raw = fs.readFileSync(tasksPath, "utf8"); } catch { return ""; }

  const tasks: Array<{ id: string; title: string; checked: boolean; deferred: boolean; deps: string[] }> = [];
  let cur: { id: string; title: string; checked: boolean; deferred: boolean; deps: string[] } | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(TASK_HEADER_RE);
    if (m) {
      cur = {
        id: m[2].toUpperCase(),
        title: m[3].trim(),
        checked: m[1].toLowerCase() === "x",
        deferred: /\(deferred\)|\[deferred/i.test(m[3]),
        deps: [],
      };
      tasks.push(cur);
      continue;
    }
    if (!cur) continue;
    const dm = line.match(/^\s*[-*]\s+Depends on:\s*(.*)$/i);
    if (dm) {
      const deps = dm[1].split(",").map((s) => s.trim().toUpperCase()).filter((s) => s && s !== "NONE");
      cur.deps.push(...deps);
    } else if (/^\s*[-*]\s+Deferred:/i.test(line)) {
      cur.deferred = true;
    }
  }
  if (!tasks.length) return "";
  const checkedSet = new Set(tasks.filter((t) => t.checked || t.deferred).map((t) => t.id));
  const unchecked = tasks.filter((t) => !t.checked && !t.deferred);
  if (!unchecked.length) {
    return " All tasks checked — proceed immediately to tier2-verify <default> --closure, risk-scan, and anchasi 1+1 review before reporting final result.";
  }
  const ready = unchecked.filter((t) => t.deps.every((d) => checkedSet.has(d)));
  if (ready.length === 1 && CLOSURE_TASK_RE.test(ready[0].title)) {
    return ` Next: ${ready[0].id} (closure) — proceed immediately to tier2-verify <default> --closure, risk-scan, and anchasi 1+1 review before reporting final result.`;
  }
  if (ready.length > 0) {
    return ` Next ready tasks: ${ready.map((t) => t.id).join(", ")} — dispatch immediately via slice_dispatch without pausing for user input.`;
  }
  return ` Remaining blocked tasks: ${unchecked.map((t) => t.id).join(", ")} — inspect tasks.md dependencies and continue.`;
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
    const lastBrace = trimmed.lastIndexOf("{");
    if (lastBrace >= 0) {
      try {
        const parsed = JSON.parse(trimmed.slice(lastBrace));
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
    const nextCount = (this.pendingCounts.get(key) ?? 0) + 1;
    this.pendingCounts.set(key, nextCount);
    const prev = this.chains.get(key) ?? Promise.resolve();

    const run = async (): Promise<MergeTrainResult> => {
      try {
        return await this.execute(job, paseo, signal);
      } finally {
        const cur = (this.pendingCounts.get(key) ?? 1) - 1;
        if (cur <= 0) this.pendingCounts.delete(key);
        else this.pendingCounts.set(key, cur);
      }
    };

    const nextPromise = prev.then(run, run);
    this.chains.set(
      key,
      nextPromise.catch(() => {}),
    );
    return { position: nextCount, promise: nextPromise };
  }

  private async execute(job: MergeTrainJob, paseo: PaseoApi, signal?: AbortSignal): Promise<MergeTrainResult> {
    const sliceKey = job.sliceKey || this.store.sliceKey(job.repoRoot, job.branch);
    this.store.updateSlice(sliceKey, { status: "landing", lastError: null });

    const args = ["land-slice", job.branch, "--feature-only"];
    if (job.baseBranch) args.push("--base", job.baseBranch);
    for (const v of job.verify ?? []) args.push("--verify", v);
    if (job.autoVerify === false) args.push("--no-auto-verify");
    if (job.autoReview) args.push("--auto-review");
    if (job.noArchive) args.push("--no-archive");
    args.push("--cwd", job.repoRoot, "--json");

    const res = await runPipelineJson(args, { cwd: job.repoRoot, timeout: job.timeoutMs ?? 300_000, signal });
    const data = res.data || {};
    const ok = res.status === 0 && data.ok === true;

    const result: MergeTrainResult = {
      ok,
      code: typeof data.code === "number" ? data.code : res.status,
      stage: typeof data.stage === "string" ? data.stage : undefined,
      branch: job.branch,
      base: typeof data.base === "string" ? data.base : job.baseBranch || undefined,
      mergedSha: typeof data.mergedSha === "string" ? data.mergedSha : null,
      escapedFiles: Array.isArray(data.escapedFiles) ? (data.escapedFiles as string[]) : undefined,
      cleanup: (data.cleanup as MergeTrainResult["cleanup"]) ?? null,
      error: ok ? undefined : (typeof data.error === "string" ? data.error : res.stderr.trim() || "land-slice failed"),
      raw: data,
    };

    if (ok) {
      this.store.updateSlice(sliceKey, { status: "landed", mergedSha: result.mergedSha, lastError: null });
      const remainingWriters = this.store.countActiveWritersForRepo(job.repoRoot).length;
      const remainingQueue = Math.max(0, this.queueDepth(job.repoRoot) - 1);
      const isWaveComplete = remainingWriters === 0 && remainingQueue === 0;
      const nextCue = isWaveComplete ? await computeWaveNextCue(job.repoRoot, result.base) : "";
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
