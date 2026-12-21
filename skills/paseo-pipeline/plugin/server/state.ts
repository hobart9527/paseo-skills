import fs from "node:fs";
import path from "node:path";
import { TASK_BRANCH_RE, paseoHome, readJsonObject, realOr } from "./config";

export type AgentAccess = "writer" | "reviewer" | "reader";
export type SliceStatus = "prepared" | "running" | "ready_to_land" | "landing" | "landed" | "failed" | "canceled";
export type ReviewStatus = "running" | "completed" | "failed" | "canceled";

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
  extraRound?: boolean;
  createdAt: number;
  updatedAt: number;
}

interface PersistedState {
  version: 1;
  agents: Record<string, TrackedAgentRecord>;
  slices: Record<string, TrackedSliceRecord>;
  reviews: Record<string, TrackedReviewRecord>;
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
    for (const r of Object.values(this.state.reviews)) {
      if (r.status === "running") {
        r.status = "failed";
        r.verdict = r.verdict || "INCOMPLETE";
        r.updatedAt = now;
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
      (a) => !a.isOrchestrator && a.inTurn && a.access === "writer" && a.repoRoot === norm && TASK_BRANCH_RE.test(a.branch || ""),
    );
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
