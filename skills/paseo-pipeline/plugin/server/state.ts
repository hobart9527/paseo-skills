import fs from "node:fs";
import path from "node:path";
import { TASK_BRANCH_RE, paseoHome, readJsonObject, realOr } from "./config";

export type AgentAccess = "writer" | "reviewer" | "reader";
export type SliceStatus = "prepared" | "running" | "ready_to_land" | "landing" | "landed" | "failed" | "canceled";
export type ReviewStatus = "running" | "completed" | "failed" | "canceled";
export type LeaseStatus = "running" | "completed" | "violation" | "failed" | "canceled";

export interface TrackedLeaseRecord {
  key: string;
  slug: string;
  repoRoot: string;
  worktree: string;
  gitDir: string;
  branch: string;
  role: string;
  agentId: string;
  parentAgentId: string | null;
  scopes: string[];
  baselineHashes: Record<string, string | null>;
  baselineDirty: string[];
  status: LeaseStatus;
  escapedFiles?: string[];
  createdAt: number;
  updatedAt: number;
}

export interface TrackedAgentRecord {
  agentId: string;
  parentAgentId: string | null;
  workspaceId: string | null;
  cwd: string;
  repoRoot: string | null;
  wtRoot: string | null;
  branch: string | null;
  role: string | null;
  access: AgentAccess;
  isOrchestrator: boolean;
  /** Explicit Pipeline provenance; absent on legacy records. */
  managed?: boolean;
  providerPair: string | null;
  title: string | null;
  sliceKey: string | null;
  writeScope?: string[];
  activeWorktree?: string | null;
  activeWorktreeUpdatedAt?: number;
  lastTurnHead?: string | null;
  hasLocalEdits?: boolean;
  startedAt: number;
  lastActivityAt: number;
  inTurn: boolean;
  stallHandled: boolean;
}

export interface TrackedSliceRecord {
  key: string;
  slug: string;
  repoRoot: string;
  branch: string;
  baseBranch: string;
  worktree: string;
  workspaceId: string | null;
  role: string;
  scopes: string[];
  readScopes: string[];
  agentId: string | null;
  parentAgentId: string | null;
  status: SliceStatus;
  autoLand: boolean;
  verify: string[];
  createdAt: number;
  updatedAt: number;
  mergedSha?: string | null;
  lastError?: string | null;
  nudgeSentAt?: number | null;
}

export interface StructuredReviewFinding {
  severity: "P0" | "P1" | "P2";
  location: string;
  summary: string;
}

export interface TrackedReviewRecord {
  key: string;
  repoRoot: string;
  sourceWorktree: string;
  reviewWorktree: string;
  workspaceId: string | null;
  branch: string;
  baseBranch: string;
  sha: string;
  change: string | null;
  agentId: string | null;
  parentAgentId: string | null;
  providerPair: string | null;
  status: ReviewStatus;
  verdict?: string | null;
  round?: number;
  reviewerReused?: boolean;
  reusedFromAgentId?: string | null;
  prevSha?: string | null;
  findings?: StructuredReviewFinding[];
  // Optional: legacy completed reviews never generate a new wake on upgrade.
  result?: {
    report: string;
    counts?: { p0: number; p1: number; p2: number } | null;
    findings?: StructuredReviewFinding[];
    budgetExhausted: boolean;
    hardCapReached: boolean;
    converging: boolean;
    completedAt: number;
  };
  enqueuedAt?: number;
  consumedAt?: number;
  extraRound?: boolean;
  incremental?: boolean;
  sinceSha?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ContinuationRecord {
  branch: string;
  count: number;
  lastSha: string | null;
  updatedAt: number;
}

interface PersistedState {
  version: 1;
  agents: Record<string, TrackedAgentRecord>;
  slices: Record<string, TrackedSliceRecord>;
  reviews: Record<string, TrackedReviewRecord>;
  leases: Record<string, TrackedLeaseRecord>;
  continuations: Record<string, ContinuationRecord>;
}

const STALE_AGENT_MS = 60 * 60_000;
const STALE_SLICE_MS = 24 * 60 * 60_000;
const STALE_REVIEW_MS = 24 * 60 * 60_000;

export class ControlStateStore {
  private readonly filePath: string;
  private state: PersistedState;

  constructor(home = paseoHome()) {
    this.filePath = process.env.PIPELINE_CONTROL_STATE_FILE || path.join(home, "pipeline-control-state.json");
    this.state = this.load();
    this.prune();
  }

  private load(): PersistedState {
    const raw = readJsonObject<Partial<PersistedState>>(this.filePath);
    return {
      version: 1,
      agents: raw?.agents && typeof raw.agents === "object" ? { ...raw.agents } : {},
      slices: raw?.slices && typeof raw.slices === "object" ? { ...raw.slices } : {},
      reviews: raw?.reviews && typeof raw.reviews === "object" ? { ...raw.reviews } : {},
      leases: raw?.leases && typeof raw.leases === "object" ? { ...raw.leases } : {},
      continuations: raw?.continuations && typeof raw.continuations === "object" ? { ...raw.continuations } : {},
    };
  }

  private save(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, this.filePath);
    } catch {}
  }

  sliceKey(repoRoot: string, branch: string): string {
    return `${realOr(repoRoot)}::${branch}`;
  }

  reviewKey(repoRoot: string, branch: string, sha: string): string {
    return `${realOr(repoRoot)}::${branch}::${sha}`;
  }

  leaseKey(wtRoot: string, agentId: string): string {
    return `${realOr(wtRoot)}::${agentId}`;
  }

  reconcileOnBoot(now = Date.now()): void {
    let changed = false;
    for (const s of Object.values(this.state.slices)) {
      if (s.status === "landing") {
        s.status = "failed";
        s.lastError = s.lastError || "Daemon restarted mid-land; safe to retry slice_land.";
        s.updatedAt = now;
        changed = true;
      }
    }
    // Keep running reviews intact on boot so checkReviewers() can reconcile completed idle/closed reviewers once Paseo connects.
    for (const l of Object.values(this.state.leases)) {
      if (l.status === "running") {
        l.status = "failed";
        l.updatedAt = now;
        changed = true;
      }
    }
    if (changed) this.save();
  }

  prune(now = Date.now()): void {
    let changed = false;
    for (const [id, rec] of Object.entries(this.state.agents)) {
      if (!rec.inTurn && now - (rec.lastActivityAt || rec.startedAt) > STALE_AGENT_MS) {
        delete this.state.agents[id];
        changed = true;
      }
    }
    for (const [k, s] of Object.entries(this.state.slices)) {
      if ((s.status === "landed" || s.status === "canceled") && now - s.updatedAt > STALE_SLICE_MS) {
        delete this.state.slices[k];
        changed = true;
      }
    }
    for (const [k, r] of Object.entries(this.state.reviews)) {
      if (r.status !== "running" && now - r.updatedAt > STALE_REVIEW_MS) {
        delete this.state.reviews[k];
        changed = true;
      }
    }
    for (const [k, l] of Object.entries(this.state.leases)) {
      if (l.status !== "running" && now - l.updatedAt > STALE_SLICE_MS) {
        delete this.state.leases[k];
        changed = true;
      }
    }
    if (changed) this.save();
  }

  upsertAgent(rec: TrackedAgentRecord): void {
    this.state.agents[rec.agentId] = rec;
    this.save();
  }

  getAgent(agentId: string | null | undefined): TrackedAgentRecord | null {
    if (!agentId) return null;
    return this.state.agents[agentId] || null;
  }

  touchAgent(agentId: string, patch: Partial<TrackedAgentRecord>): TrackedAgentRecord | null {
    const cur = this.state.agents[agentId];
    if (!cur) return null;
    const next = { ...cur, ...patch, lastActivityAt: patch.lastActivityAt ?? Date.now() };
    this.state.agents[agentId] = next;
    this.save();
    return next;
  }

  removeAgent(agentId: string): void {
    if (this.state.agents[agentId]) {
      delete this.state.agents[agentId];
      this.save();
    }
  }

  listActiveAgents(repoRoot?: string | null): TrackedAgentRecord[] {
    this.prune();
    const norm = repoRoot ? realOr(repoRoot) : null;
    return Object.values(this.state.agents).filter((a) => (!norm || a.repoRoot === norm));
  }

  findActiveInWorktree(wtRoot: string): TrackedAgentRecord[] {
    this.prune();
    const norm = realOr(wtRoot);
    return Object.values(this.state.agents).filter((a) => !a.isOrchestrator && a.inTurn && (a.wtRoot === norm || realOr(a.cwd) === norm));
  }

  countActiveWritersForRepo(repoRoot: string): TrackedAgentRecord[] {
    this.prune();
    const norm = realOr(repoRoot);
    return Object.values(this.state.agents).filter(
      (a) =>
        !a.isOrchestrator &&
        a.inTurn &&
        a.access === "writer" &&
        a.repoRoot === norm &&
        (TASK_BRANCH_RE.test(a.branch || "") || (Array.isArray(a.writeScope) && a.writeScope.length > 0)),
    );
  }

  upsertLease(lease: TrackedLeaseRecord): void {
    this.state.leases[lease.key] = lease;
    this.save();
  }

  getLease(key: string | null | undefined): TrackedLeaseRecord | null {
    if (!key) return null;
    return this.state.leases[key] || null;
  }

  findLeaseByAgent(agentId: string): TrackedLeaseRecord | null {
    return Object.values(this.state.leases).find((l) => l.agentId === agentId) || null;
  }

  updateLease(key: string, patch: Partial<TrackedLeaseRecord>): TrackedLeaseRecord | null {
    const cur = this.state.leases[key];
    if (!cur) return null;
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    this.state.leases[key] = next;
    this.save();
    return next;
  }

  listLeases(wtRoot?: string | null, includeCompleted = false): TrackedLeaseRecord[] {
    this.prune();
    const norm = wtRoot ? realOr(wtRoot) : null;
    return Object.values(this.state.leases)
      .filter((l) => (!norm || realOr(l.worktree) === norm) && (includeCompleted || l.status === "running"))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  getContinuation(key: string): ContinuationRecord | null {
    return this.state.continuations[key] || null;
  }

  recordContinuation(key: string, branch: string, sha: string): ContinuationRecord {
    const prev = this.state.continuations[key];
    const count = prev && prev.branch === branch ? prev.count + 1 : 1;
    const next: ContinuationRecord = { branch, count, lastSha: sha, updatedAt: Date.now() };
    this.state.continuations[key] = next;
    this.save();
    return next;
  }

  resetContinuation(key: string): void {
    if (this.state.continuations[key]) {
      delete this.state.continuations[key];
      this.save();
    }
  }

  upsertSlice(slice: TrackedSliceRecord): void {
    this.state.slices[slice.key] = slice;
    this.save();
  }

  getSlice(key: string | null | undefined): TrackedSliceRecord | null {
    if (!key) return null;
    return this.state.slices[key] || null;
  }

  findSliceByAgent(agentId: string): TrackedSliceRecord | null {
    return Object.values(this.state.slices).find((s) => s.agentId === agentId) || null;
  }

  updateSlice(key: string, patch: Partial<TrackedSliceRecord>): TrackedSliceRecord | null {
    const cur = this.state.slices[key];
    if (!cur) return null;
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    this.state.slices[key] = next;
    this.save();
    return next;
  }

  listSlices(repoRoot?: string | null, includeCompleted = false): TrackedSliceRecord[] {
    this.prune();
    const norm = repoRoot ? realOr(repoRoot) : null;
    return Object.values(this.state.slices)
      .filter((s) => (!norm || s.repoRoot === norm) && (includeCompleted || (s.status !== "landed" && s.status !== "canceled")))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  upsertReview(review: TrackedReviewRecord): void {
    this.state.reviews[review.key] = review;
    this.save();
  }

  getReview(key: string | null | undefined): TrackedReviewRecord | null {
    if (!key) return null;
    return this.state.reviews[key] || null;
  }

  findReviewByAgent(agentId: string): TrackedReviewRecord | null {
    return Object.values(this.state.reviews).find((r) => r.agentId === agentId) || null;
  }

  updateReview(key: string, patch: Partial<TrackedReviewRecord>): TrackedReviewRecord | null {
    const cur = this.state.reviews[key];
    if (!cur) return null;
    const next = { ...cur, ...patch, updatedAt: Date.now() };
    this.state.reviews[key] = next;
    this.save();
    return next;
  }

  removeReview(key: string): void {
    if (this.state.reviews[key]) {
      delete this.state.reviews[key];
      this.save();
    }
  }

  listReviews(repoRoot?: string | null, includeCompleted = false): TrackedReviewRecord[] {
    this.prune();
    const norm = repoRoot ? realOr(repoRoot) : null;
    return Object.values(this.state.reviews)
      .filter((r) => (!norm || r.repoRoot === norm) && (includeCompleted || r.status === "running"))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
}
