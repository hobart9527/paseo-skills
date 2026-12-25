import fs from "node:fs";
import path from "node:path";
import { TASK_BRANCH_RE, paseoHome, readJsonObject, realOr } from "./config";

export type AgentAccess = "writer" | "reviewer" | "reader";
export type SliceStatus = "prepared" | "running" | "ready_to_land" | "landing" | "landed" | "failed" | "canceled";
export type ReviewStatus = "running" | "completed" | "failed" | "canceled";
export type LeaseStatus = "running" | "completed" | "violation" | "failed" | "canceled";

export interface TrackedLeaseRecord {
  key: string; slug: string; repoRoot: string; worktree: string; gitDir: string; branch: string; role: string;
  agentId: string; parentAgentId: string | null; scopes: string[]; baselineHashes: Record<string, string | null>;
  baselineDirty: string[]; status: LeaseStatus; escapedFiles?: string[]; createdAt: number; updatedAt: number;
}
export interface TrackedAgentRecord {
  agentId: string; parentAgentId: string | null; workspaceId: string | null; cwd: string; repoRoot: string | null;
  wtRoot: string | null; branch: string | null; role: string | null; access: AgentAccess; isOrchestrator: boolean;
  managed?: boolean; providerPair: string | null; title: string | null; sliceKey: string | null; writeScope?: string[];
  activeWorktree?: string | null; activeWorktreeUpdatedAt?: number; lastTurnHead?: string | null; hasLocalEdits?: boolean;
  readerBatchId?: string | null; readerSlug?: string | null;
  startedAt: number; lastActivityAt: number; inTurn: boolean; stallHandled: boolean;
}
export interface TrackedSliceRecord {
  key: string; slug: string; repoRoot: string; branch: string; baseBranch: string; worktree: string; workspaceId: string | null;
  role: string; scopes: string[]; readScopes: string[]; agentId: string | null; parentAgentId: string | null;
  status: SliceStatus; autoLand: boolean; verify: string[]; createdAt: number; updatedAt: number;
  mergedSha?: string | null; lastError?: string | null; nudgeSentAt?: number | null;
}
export interface StructuredReviewFinding { severity: "P0" | "P1" | "P2"; location: string; summary: string; }
export interface TrackedReviewRecord {
  key: string; repoRoot: string; sourceWorktree: string; reviewWorktree: string; workspaceId: string | null;
  branch: string; baseBranch: string; sha: string; change: string | null; agentId: string | null; parentAgentId: string | null;
  providerPair: string | null; status: ReviewStatus; verdict?: string | null; round?: number; reviewerReused?: boolean;
  reusedFromAgentId?: string | null; prevSha?: string | null; findings?: StructuredReviewFinding[];
  findingsReportSummary?: string;
  result?: { report: string; counts?: { p0: number; p1: number; p2: number } | null; findings?: StructuredReviewFinding[]; budgetExhausted: boolean; hardCapReached: boolean; converging: boolean; completedAt: number; };
  enqueuedAt?: number; consumedAt?: number; extraRound?: boolean; incremental?: boolean; sinceSha?: string | null;
  createdAt: number; updatedAt: number;
}
export interface ContinuationRecord { branch: string; count: number; lastSha: string | null; updatedAt: number; }
export interface QueuedWaveTask {
  key: string; slug: string; repoRoot: string; worktree: string; gitDir: string; branch: string;
  role: "gongbu" | "gaogong" | "jiangzuo" | "ceshi"; goal: string; scopes: string[]; verify?: string[];
  change?: string | null; task?: string | null; dependsOn?: string[]; parentAgentId: string;
  status: "queued" | "dispatched" | "completed" | "failed" | "canceled";
  enqueuedAt: number; dispatchedAt?: number; queueWaitMs?: number; agentId?: string | null; updatedAt: number;
}
interface PersistedState {
  version: 1;
  agents: Record<string, TrackedAgentRecord>; slices: Record<string, TrackedSliceRecord>;
  reviews: Record<string, TrackedReviewRecord>; leases: Record<string, TrackedLeaseRecord>;
  continuations: Record<string, ContinuationRecord>; queue: Record<string, QueuedWaveTask>;
}

const STALE_AGENT_MS = 60 * 60_000;
const STALE_DONE_MS = 24 * 60 * 60_000;
const obj = <T>(v: unknown): Record<string, T> => (v && typeof v === "object" ? { ...(v as Record<string, T>) } : {});

export class ControlStateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(home = paseoHome()) {
    this.filePath = process.env.PIPELINE_CONTROL_STATE_FILE || path.join(home, "pipeline-control-state.json");
    const raw = readJsonObject<Partial<PersistedState>>(this.filePath);
    this.state = {
      version: 1, agents: obj(raw?.agents), slices: obj(raw?.slices), reviews: obj(raw?.reviews),
      leases: obj(raw?.leases), continuations: obj(raw?.continuations), queue: obj(raw?.queue),
    };
    this.prune();
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  private patch<K extends "slices" | "reviews" | "leases" | "queue">(bucket: K, key: string, patch: Partial<PersistedState[K][string]>): PersistedState[K][string] | null {
    const cur = this.state[bucket][key];
    if (!cur) return null;
    const next = { ...cur, ...patch, updatedAt: Date.now() } as PersistedState[K][string];
    this.state[bucket][key] = next;
    this.save();
    return next;
  }

  sliceKey = (repoRoot: string, branch: string) => `${realOr(repoRoot)}::${branch}`;
  reviewKey = (repoRoot: string, branch: string, sha: string) => `${realOr(repoRoot)}::${branch}::${sha}`;
  leaseKey = (wtRoot: string, agentId: string) => `${realOr(wtRoot)}::${agentId}`;
  queueKey = (wtRoot: string, slug: string) => `${realOr(wtRoot)}::${slug}`;

  reconcileOnBoot(now = Date.now()): void {
    let changed = false;
    for (const s of Object.values(this.state.slices)) if (s.status === "landing") { s.status = "failed"; s.lastError = s.lastError || "Daemon restarted mid-land; safe to retry slice_land."; s.updatedAt = now; changed = true; }
    for (const l of Object.values(this.state.leases)) if (l.status === "running") { l.status = "failed"; l.updatedAt = now; changed = true; }
    for (const q of Object.values(this.state.queue)) if (q.status === "dispatched") { q.status = "failed"; q.updatedAt = now; changed = true; }
    if (changed) this.save();
  }

  prune(now = Date.now()): void {
    let changed = false;
    const drop = (rec: Record<string, { updatedAt?: number; status?: string }>, keep: (v: { status?: string }) => boolean, ttl: number) => {
      for (const [k, v] of Object.entries(rec)) if (!keep(v) && now - (v.updatedAt ?? 0) > ttl) { delete rec[k]; changed = true; }
    };
    for (const [id, r] of Object.entries(this.state.agents)) if (!r.inTurn && now - (r.lastActivityAt || r.startedAt) > STALE_AGENT_MS) { delete this.state.agents[id]; changed = true; }
    drop(this.state.slices, (s) => s.status !== "landed" && s.status !== "canceled", STALE_DONE_MS);
    drop(this.state.reviews, (r) => r.status === "running", STALE_DONE_MS);
    drop(this.state.leases, (l) => l.status === "running", STALE_DONE_MS);
    drop(this.state.queue, (q) => q.status === "queued" || q.status === "dispatched", STALE_DONE_MS);
    if (changed) this.save();
  }

  upsertAgent(rec: TrackedAgentRecord): void { this.state.agents[rec.agentId] = rec; this.save(); }
  getAgent = (agentId: string | null | undefined): TrackedAgentRecord | null => (agentId ? this.state.agents[agentId] || null : null);
  touchAgent(agentId: string, patch: Partial<TrackedAgentRecord>): TrackedAgentRecord | null {
    const cur = this.state.agents[agentId]; if (!cur) return null;
    const next = { ...cur, ...patch, lastActivityAt: patch.lastActivityAt ?? Date.now() };
    this.state.agents[agentId] = next; this.save(); return next;
  }
  removeAgent(agentId: string): void { if (this.state.agents[agentId]) { delete this.state.agents[agentId]; this.save(); } }
  listActiveAgents(repoRoot?: string | null): TrackedAgentRecord[] { this.prune(); const n = repoRoot ? realOr(repoRoot) : null; return Object.values(this.state.agents).filter((a) => !n || a.repoRoot === n); }
  findActiveInWorktree(wtRoot: string): TrackedAgentRecord[] { this.prune(); const n = realOr(wtRoot); return Object.values(this.state.agents).filter((a) => !a.isOrchestrator && a.inTurn && (a.wtRoot === n || realOr(a.cwd) === n)); }
  countActiveWritersForRepo(repoRoot: string): TrackedAgentRecord[] {
    this.prune(); const n = realOr(repoRoot);
    return Object.values(this.state.agents).filter((a) => !a.isOrchestrator && a.inTurn && a.access === "writer" && a.repoRoot === n && (TASK_BRANCH_RE.test(a.branch || "") || Boolean(a.writeScope?.length)));
  }

  upsertLease(lease: TrackedLeaseRecord): void { this.state.leases[lease.key] = lease; this.save(); }
  getLease = (key: string | null | undefined) => (key ? this.state.leases[key] || null : null);
  findLeaseByAgent = (agentId: string) => Object.values(this.state.leases).find((l) => l.agentId === agentId) || null;
  updateLease = (key: string, patch: Partial<TrackedLeaseRecord>) => this.patch("leases", key, patch);
  listLeases(wtRoot?: string | null, includeCompleted = false): TrackedLeaseRecord[] {
    this.prune(); const n = wtRoot ? realOr(wtRoot) : null;
    return Object.values(this.state.leases).filter((l) => (!n || realOr(l.worktree) === n) && (includeCompleted || l.status === "running")).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  upsertQueuedTask(task: QueuedWaveTask): void { this.state.queue[task.key] = task; this.save(); }
  updateQueuedTask = (key: string, patch: Partial<QueuedWaveTask>) => this.patch("queue", key, patch);
  listQueuedTasks(wtRoot?: string | null, includeAll = false): QueuedWaveTask[] {
    this.prune(); const n = wtRoot ? realOr(wtRoot) : null;
    return Object.values(this.state.queue).filter((t) => (!n || realOr(t.worktree) === n) && (includeAll || t.status === "queued" || t.status === "dispatched")).sort((a, b) => a.enqueuedAt - b.enqueuedAt);
  }

  getContinuation = (key: string): ContinuationRecord | null => this.state.continuations[key] || null;
  recordContinuation(key: string, branch: string, sha: string): ContinuationRecord {
    const prev = this.state.continuations[key];
    const next: ContinuationRecord = { branch, count: prev && prev.branch === branch ? prev.count + 1 : 1, lastSha: sha, updatedAt: Date.now() };
    this.state.continuations[key] = next; this.save(); return next;
  }
  resetContinuation(key: string): void { if (this.state.continuations[key]) { delete this.state.continuations[key]; this.save(); } }

  upsertSlice(slice: TrackedSliceRecord): void { this.state.slices[slice.key] = slice; this.save(); }
  getSlice = (key: string | null | undefined) => (key ? this.state.slices[key] || null : null);
  findSliceByAgent = (agentId: string) => Object.values(this.state.slices).find((s) => s.agentId === agentId) || null;
  updateSlice = (key: string, patch: Partial<TrackedSliceRecord>) => this.patch("slices", key, patch);
  listSlices(repoRoot?: string | null, includeCompleted = false): TrackedSliceRecord[] {
    this.prune(); const n = repoRoot ? realOr(repoRoot) : null;
    return Object.values(this.state.slices).filter((s) => (!n || s.repoRoot === n) && (includeCompleted || (s.status !== "landed" && s.status !== "canceled"))).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  upsertReview(review: TrackedReviewRecord): void { this.state.reviews[review.key] = review; this.save(); }
  getReview = (key: string | null | undefined) => (key ? this.state.reviews[key] || null : null);
  findReviewByAgent(agentId: string): TrackedReviewRecord | null {
    const matches = Object.values(this.state.reviews).filter((r) => r.agentId === agentId);
    if (!matches.length) return null;
    matches.sort((a, b) => {
      const rank = (r: TrackedReviewRecord) => (r.status === "running" ? 2 : (r.result && !r.consumedAt ? 1 : 0));
      return rank(b) - rank(a) || b.updatedAt - a.updatedAt;
    });
    return matches[0];
  }
  updateReview = (key: string, patch: Partial<TrackedReviewRecord>) => this.patch("reviews", key, patch);
  removeReview(key: string): void { if (this.state.reviews[key]) { delete this.state.reviews[key]; this.save(); } }
  listReviews(repoRoot?: string | null, includeCompleted = false): TrackedReviewRecord[] {
    this.prune(); const n = repoRoot ? realOr(repoRoot) : null;
    return Object.values(this.state.reviews).filter((r) => (!n || r.repoRoot === n) && (includeCompleted || r.status === "running")).sort((a, b) => b.updatedAt - a.updatedAt);
  }
}
