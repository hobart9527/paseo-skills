import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execCommand, type PluginHookAgent, type PluginNotifications, type PluginTurnOutcome } from "@getpaseo/plugin/server";
import type { PaseoApi } from "@getpaseo/client";
import {
  PROVIDER_FAULT_RE,
  autoContinueMax,
  clearAgentGuardFile,
  emitTelemetry,
  filterDirtyPorcelainText,
  inspectWorktreeFast,
  isAutoContinueEnabled,
  isEphemeralScratchPath,
  isPathWithinLeaseScopes,
  isPluginBypassed,
  isReviewSatisfiedAtSha,
  markProviderUnhealthy,
  maxConcurrentWriters,
  readBoundChange,
  readRiskState,
  readSharedAgentActiveWorktree,
  readTasksSummary,
  readVerifyReceipt,
  realOr,
  resolveHealthyFallback,
  retainedSnapshotTtlMs,
  reviewStallMs,
  writerStallMs,
} from "./config";
import { notifyParentQueued, runPipelineJson, type MergeTrain } from "./merge-train";
import { archiveWorkspaceSafe, dispatchLeasedWorker, listImmediateReservations, pickReadyQueuedTasksForRepo } from "./scheduler";
import type { ControlStateStore, StructuredReviewFinding, TrackedAgentRecord, TrackedLeaseRecord, TrackedReviewRecord } from "./state";

async function inspectSliceCommits(worktree: string, baseBranch: string): Promise<{ clean: boolean; ahead: number }> {
  try {
    const status = await execCommand("git", ["status", "--porcelain"], { cwd: worktree, timeout: 5_000 });
    const rev = await execCommand("git", ["rev-list", "--count", `${baseBranch}..HEAD`], { cwd: worktree, timeout: 5_000 });
    const ahead = Number(rev.stdout.trim());
    return { clean: status.stdout.trim().length === 0, ahead: Number.isFinite(ahead) ? ahead : 0 };
  } catch {
    return { clean: false, ahead: 0 };
  }
}

function timelineItemOf(entry: unknown): Record<string, unknown> | null {
  if (!entry || typeof entry !== "object") return null;
  const rec = entry as Record<string, unknown>;
  return rec.item && typeof rec.item === "object" ? (rec.item as Record<string, unknown>) : rec;
}

function entryTimestampMs(entry: unknown): number | null {
  if (!entry || typeof entry !== "object") return null;
  const raw = (entry as Record<string, unknown>).timestamp;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isTurnBoundaryItem(item: Record<string, unknown>): boolean {
  const t = String(item.type || "");
  if (t === "user_message" || t === "turn_start") return true;
  if (t === "tool_call" && typeof item.callId === "string" && item.callId.startsWith("paseo-agent-message:")) return true;
  return false;
}

async function collectTurnEntries(
  paseo: PaseoApi,
  agentId: string,
  turnStartedAt: number | null = null,
  limit = 20,
): Promise<unknown[] | null> {
  try {
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit });
    if (page?.error) return null;
    const entries = Array.isArray(page?.entries) ? page.entries : [];
    const turnEntries: unknown[] = [];
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const entry = entries[i];
      const ts = entryTimestampMs(entry);
      if (turnStartedAt !== null && ts !== null && ts < turnStartedAt) break;
      const item = timelineItemOf(entry);
      if (item && isTurnBoundaryItem(item)) break;
      turnEntries.push(entry);
    }
    return turnEntries.reverse();
  } catch {
    return null;
  }
}

async function isSilentEmptyExit(paseo: PaseoApi, agentId: string, turnStartedAt: number | null = null): Promise<boolean> {
  const turnEntries = await collectTurnEntries(paseo, agentId, turnStartedAt, 20);
  if (!turnEntries) return false;
  let sawToolCall = false;
  let sawAssistantText = false;
  for (const entry of turnEntries) {
    const item = timelineItemOf(entry);
    if (!item) continue;
    if (item.type === "tool_call") sawToolCall = true;
    if (item.type === "assistant_message" && typeof item.text === "string" && item.text.trim().length > 0) sawAssistantText = true;
  }
  return !sawToolCall && !sawAssistantText;
}

async function fetchTailAssistantText(paseo: PaseoApi, agentId: string, turnStartedAt: number | null = null): Promise<string> {
  const turnEntries = await collectTurnEntries(paseo, agentId, turnStartedAt, 40);
  if (!turnEntries) return "";
  const chunks: string[] = [];
  for (const entry of turnEntries) {
    const item = timelineItemOf(entry);
    if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.trim().length > 0) {
      chunks.push(item.text.trim());
    }
  }
  return chunks.join("\n\n");
}

function stripFencedCodeBlocks(raw: string): string {
  const out: string[] = [];
  let fenceChar: "`" | "~" | null = null;
  let fenceLen = 0;
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!fenceChar) {
      const open = /^(`{3,}|~{3,})/.exec(trimmed);
      if (open) {
        fenceChar = open[1][0] as "`" | "~";
        fenceLen = open[1].length;
        continue;
      }
      out.push(line);
    } else {
      const close = fenceChar === "`" ? /^`+\s*$/ : /^~+\s*$/;
      if (close.test(trimmed) && trimmed.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
    }
  }
  return out.join("\n");
}

const FIRST_LINE_VERDICT_RE =
  /^(?:[-*#>]+\s*)?(?:\*{0,2})(?:(?:VERDICT|RESULT|Decision)\s*:?\s*)?\*{0,2}\s*\b(PASS|BLOCKED|INCOMPLETE)\b\*{0,2}(?:\s*[-—:]\s*(.+))?$/i;
const EXPLICIT_VERDICT_LINE_RE =
  /^(?:[-*#>]+\s*)?(?:\*{0,2})(?:VERDICT|RESULT|Decision)\s*:\s*\*{0,2}\s*\b(PASS|BLOCKED|INCOMPLETE)\b\*{0,2}(?:\s*[-—:]\s*(.+))?$/i;
const REVIEW_COUNTS_RE = /\bP0\s*=\s*(\d+)\b[\s,;]+P1\s*=\s*(\d+)\b(?:[\s,;]+P2\s*=\s*(\d+)\b)?/i;

function parseReviewCountsText(text: string): { p0: number; p1: number; p2: number } | null {
  const m = REVIEW_COUNTS_RE.exec(text);
  if (!m) return null;
  return { p0: Number(m[1]), p1: Number(m[2]), p2: m[3] !== undefined ? Number(m[3]) : 0 };
}

export function parseReviewVerdictText(text: string): {
  verdict: "PASS" | "BLOCKED" | "INCOMPLETE" | null;
  reason: string;
  counts?: { p0: number; p1: number; p2: number } | null;
} {
  const raw = String(text || "").trim();
  if (!raw) return { verdict: null, reason: "empty reviewer output", counts: null };
  try {
    const j = JSON.parse(raw) as { verdict?: unknown; reason?: unknown; counts?: { p0?: unknown; p1?: unknown; p2?: unknown } };
    if (j && typeof j.verdict === "string") {
      const v = j.verdict.trim().toUpperCase();
      if (v === "PASS" || v === "BLOCKED" || v === "INCOMPLETE") {
        const c = j.counts && typeof j.counts === "object"
          ? { p0: Number(j.counts.p0) || 0, p1: Number(j.counts.p1) || 0, p2: Number(j.counts.p2) || 0 }
          : null;
        if (v === "PASS" && c && (c.p0 > 0 || c.p1 > 0)) {
          return {
            verdict: "BLOCKED",
            reason: typeof j.reason === "string" && j.reason.trim() ? j.reason.trim() : `escalated from PASS due to P0=${c.p0} P1=${c.p1}`,
            counts: c,
          };
        }
        return { verdict: v, reason: typeof j.reason === "string" ? j.reason.trim() : "", counts: c };
      }
    }
  } catch {}
  const stripped = stripFencedCodeBlocks(raw);
  const lines = stripped.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return { verdict: null, reason: "empty reviewer output", counts: null };
  const counts = parseReviewCountsText(stripped);
  const finalize = (verdict: "PASS" | "BLOCKED" | "INCOMPLETE", reason: string) =>
    verdict === "PASS" && counts && (counts.p0 > 0 || counts.p1 > 0)
      ? { verdict: "BLOCKED" as const, reason: reason || `escalated from PASS due to P0=${counts.p0} P1=${counts.p1}`, counts }
      : { verdict, reason, counts };
  const firstMatch = FIRST_LINE_VERDICT_RE.exec(lines[0]);
  if (firstMatch) {
    return finalize(
      firstMatch[1].toUpperCase() as "PASS" | "BLOCKED" | "INCOMPLETE",
      (firstMatch[2] || "").trim(),
    );
  }
  let firstBlocked: { verdict: "BLOCKED"; reason: string } | null = null;
  let firstIncomplete: { verdict: "INCOMPLETE"; reason: string } | null = null;
  let firstPass: { verdict: "PASS"; reason: string } | null = null;
  for (const line of lines) {
    const m = EXPLICIT_VERDICT_LINE_RE.exec(line);
    if (!m) continue;
    const v = m[1].toUpperCase() as "PASS" | "BLOCKED" | "INCOMPLETE";
    const reason = (m[2] || "").trim();
    if (v === "BLOCKED" && !firstBlocked) firstBlocked = { verdict: v, reason };
    else if (v === "INCOMPLETE" && !firstIncomplete) firstIncomplete = { verdict: v, reason };
    else if (v === "PASS" && !firstPass) firstPass = { verdict: v, reason };
  }
  if (firstBlocked) return finalize(firstBlocked.verdict, firstBlocked.reason);
  if (firstIncomplete) return finalize(firstIncomplete.verdict, firstIncomplete.reason);
  if (firstPass) return finalize(firstPass.verdict, firstPass.reason);
  return { verdict: null, reason: lines.slice(-3).join(" ").slice(0, 200), counts };
}

const reconcilingReviews = new Map<string, Promise<void>>();

export function isReviewReconciling(reviewKey: string): boolean {
  return reconcilingReviews.has(reviewKey);
}

// Queue acceptance is not consumption. Persist the result first; a retry carries
// only the attempt ID, so even a delayed or duplicated wake cannot replay a decision.
const sendingWakes = new Set<string>();
async function wakeReviewParent(store: ControlStateStore, paseo: PaseoApi, review: TrackedReviewRecord) {
  const { agentId, parentAgentId, key } = review;
  if (!agentId || !parentAgentId || !review.result || review.enqueuedAt || review.consumedAt ||
      store.getReview(key) !== review || sendingWakes.has(agentId)) return;
  sendingWakes.add(agentId);
  try {
    const label = review.status === "completed" ? review.verdict : `${review.status}. No review budget charged`;
    await paseo.agents.ref(parentAgentId).send(
      `[pipeline-control] Async review ${label} @ ${review.sha.slice(0, 7)} (wake only, not authorization). ` +
      `Call wave_status(${JSON.stringify({ consumeReviewAgentId: agentId })}) once. Only use its current result; ignore stale or duplicate wakes.`,
      { activeTurnBehavior: "queue" },
    );
    if (store.getReview(key) === review) store.updateReview(key, { enqueuedAt: Date.now() });
  } catch (err) {
    console.error("[pipeline-control] review wake pending; watchdog will retry", agentId, err instanceof Error ? err.message : String(err));
  } finally {
    sendingWakes.delete(agentId);
  }
}

const FINDING_LINE_RE = /^\s*(?:[-*+]\s*|\d+[.)]\s*)?\*{0,2}\[?(P[012])\]?\*{0,2}(?:\s*[:—-]\s*|\s+)(.+)$/i;
const NAMED_FINDING_LINE_RE = /^\s*(?:[-*+]\s*|\d+[.)]\s*)?\*{0,2}Finding\s+\d+\s*(?:\[(P[012])\]|\((P[012])\)|[:—-]\s*(P[012]))\*{0,2}(?:\s*[:—-]\s*(.*))?$/i;
const FINDING_HEADING_RE = /^\s*#{1,6}\s+(?:Finding\s+\d+\s*(?:\[(?<sev1>P[012])\]|\((?<sev2>P[012])\)|\b(?<sev3>P[012])\b)\s*(?:[:—-]\s*(?<title1>.*))?|\[?(?<sev4>P[012])\]?\s*[:—-]\s+(?<title2>.+))$/i;
const HEADING_RE = /^\s*#{1,6}\s+(.+)$/;
const BOLD_SECTION_RE = /^\s*\*{2}(P[012])\s+(?:Blockers?|Findings?|Issues?|Advisories?)\*{2}(?:\s*[:—-].*)?$/i;
const BOLD_FINDING_RE = /^\s*\*{2}\[?(P[012])\]?\s*(?:[:—-]\s*|\s+)(.+?)\*{2}(?:\s*[:—-]\s*(.*))?$/i;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/;
const SUB_BULLET_LABEL_RE = /^\s*(?:[-*+]\s*)?\*{0,2}(?:触发|根因|错误结果|验证|实证|影响|修复|位置|Trigger|Root\s*cause|Wrong\s*outcome|Verification|Impact|Evidence|Fix|Location)\*{0,2}\s*[:：]/i;
const LOCATION_RE = /([A-Za-z0-9_./-]+\.(?:[cm]?[jt]sx?|py|go|rs|json|ya?ml|md|sh):\d+(?:[-:]\d+)?)/;

export function parseReviewFindingsText(text: string): StructuredReviewFinding[] {
  const out: StructuredReviewFinding[] = [];
  const seen = new Set<string>();
  let headingSeverity: "P0" | "P1" | "P2" | null = null;
  let activeFinding: StructuredReviewFinding | null = null;
  let activeFromHeading = false;

  const pushFinding = (severity: "P0" | "P1" | "P2", rawBody: string, fromHeading = false): StructuredReviewFinding | null => {
    const body = rawBody.replace(/\*\*/g, "").trim();
    if (!body || /^(?:blocking|advisory|non-blocking|\d+)\b/i.test(body)) return null;
    const locMatch = LOCATION_RE.exec(body);
    const location = locMatch ? locMatch[1] : "";
    const summary = body.slice(0, 260);
    const key = `${severity}|${location}|${summary.slice(0, 60)}`;
    if (seen.has(key)) return null;
    if (out.length >= 16) return null;
    const rec: StructuredReviewFinding = { severity, location, summary };
    seen.add(key);
    out.push(rec);
    activeFinding = rec;
    activeFromHeading = fromHeading;
    return rec;
  };

  const absorbContinuation = (rawLine: string) => {
    if (!activeFinding) return;
    const cleaned = rawLine.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").replace(/\*\*/g, "").trim();
    if (!cleaned) return;
    if (!activeFinding.location) {
      const locMatch = LOCATION_RE.exec(cleaned);
      if (locMatch) activeFinding.location = locMatch[1];
    }
    if (/^Finding\s+\d+$/i.test(activeFinding.summary) && cleaned.length > 0) {
      activeFinding.summary = `${activeFinding.summary}: ${cleaned}`.slice(0, 260);
    }
  };

  for (const rawLine of stripFencedCodeBlocks(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (!activeFromHeading) activeFinding = null;
      continue;
    }

    const boldSecMatch = BOLD_SECTION_RE.exec(rawLine);
    if (boldSecMatch) {
      headingSeverity = boldSecMatch[1].toUpperCase() as "P0" | "P1" | "P2";
      activeFinding = null;
      activeFromHeading = false;
      continue;
    }

    const findingHeadingMatch = FINDING_HEADING_RE.exec(rawLine);
    if (findingHeadingMatch?.groups) {
      const g = findingHeadingMatch.groups;
      const rawSev = g.sev1 || g.sev2 || g.sev3 || g.sev4;
      if (rawSev) {
        const sev = rawSev.toUpperCase() as "P0" | "P1" | "P2";
        const rest = (g.title1 || g.title2 || "").trim();
        const title = rest || (rawLine.replace(/^\s*#{1,6}\s+/, "").replace(/\s*[\[(]P[012][\])]/i, "").trim());
        headingSeverity = sev;
        pushFinding(sev, title, true);
        continue;
      }
    }

    const headingMatch = HEADING_RE.exec(rawLine);
    if (headingMatch) {
      const h = headingMatch[1];
      const sevMatch = /\b(P[012])\b(?:\s*(?:Blockers?|Findings?|Issues?|Advisories?)|$)/i.exec(h);
      const isStageHeader = /^\s*Stage\s+\d+/i.test(h);
      headingSeverity = !isStageHeader && sevMatch ? (sevMatch[1].toUpperCase() as "P0" | "P1" | "P2") : null;
      activeFinding = null;
      activeFromHeading = false;
      continue;
    }

    const namedMatch = NAMED_FINDING_LINE_RE.exec(rawLine);
    if (namedMatch) {
      const sev = (namedMatch[1] || namedMatch[2] || namedMatch[3]).toUpperCase() as "P0" | "P1" | "P2";
      const body = (namedMatch[4] || "").trim() || rawLine.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "").trim();
      pushFinding(sev, body, false);
      continue;
    }

    const boldFindingMatch = BOLD_FINDING_RE.exec(rawLine);
    if (boldFindingMatch && !/\b(?:Blockers?|Findings?|Issues?|Advisories?)\b/i.test(boldFindingMatch[2])) {
      const sev = boldFindingMatch[1].toUpperCase() as "P0" | "P1" | "P2";
      const rest = [boldFindingMatch[2], boldFindingMatch[3]].filter(Boolean).join(" — ").trim();
      pushFinding(sev, rest, false);
      continue;
    }

    const isSubBullet = SUB_BULLET_LABEL_RE.test(rawLine);
    const isIndentedList = /^\s{2,}(?:[-*+]|\d+[.)])\s+/.test(rawLine);
    if (activeFinding && (isSubBullet || isIndentedList)) {
      absorbContinuation(rawLine);
      continue;
    }

    const inlineMatch = FINDING_LINE_RE.exec(rawLine);
    if (inlineMatch) {
      const sev = inlineMatch[1].toUpperCase() as "P0" | "P1" | "P2";
      pushFinding(sev, inlineMatch[2], false);
      continue;
    }

    if (activeFinding && activeFromHeading) {
      absorbContinuation(rawLine);
      continue;
    }

    if (headingSeverity) {
      const listMatch = LIST_ITEM_RE.exec(rawLine);
      if (listMatch) {
        if (isSubBullet && activeFinding) {
          absorbContinuation(rawLine);
        } else {
          pushFinding(headingSeverity, listMatch[1], false);
        }
      }
    }
  }
  return out;
}

export interface NormalizedAgentUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  totalCostUsd?: number;
  contextWindowUsedTokens?: number;
  contextWindowMaxTokens?: number;
  contextPct?: number;
}

const finiteNonNeg = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

const turnDurationFrom = (startedAt: number | null | undefined, now = Date.now()): number | undefined =>
  typeof startedAt === "number" && Number.isFinite(startedAt) && startedAt > 0 && now >= startedAt
    ? Math.round(now - startedAt)
    : undefined;

export async function readAgentUsageSnapshot(paseo: PaseoApi, agentId: string | null | undefined): Promise<NormalizedAgentUsage | null> {
  if (!agentId) return null;
  try {
    const res = await paseo?.agents?.ref?.(agentId)?.refresh?.();
    const u = res?.agent?.lastUsage;
    if (!u || typeof u !== "object") return null;
    const inputTokens = finiteNonNeg(u.inputTokens);
    const cachedInputTokens = finiteNonNeg(u.cachedInputTokens);
    const outputTokens = finiteNonNeg(u.outputTokens);
    const totalCostUsd = finiteNonNeg(u.totalCostUsd);
    const contextWindowUsedTokens = finiteNonNeg(u.contextWindowUsedTokens);
    const contextWindowMaxTokens = finiteNonNeg(u.contextWindowMaxTokens);
    const contextPct =
      contextWindowUsedTokens !== undefined && contextWindowMaxTokens !== undefined && contextWindowMaxTokens > 0
        ? Number(((contextWindowUsedTokens / contextWindowMaxTokens) * 100).toFixed(1))
        : undefined;
    const out: NormalizedAgentUsage = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
      ...(contextWindowUsedTokens !== undefined ? { contextWindowUsedTokens } : {}),
      ...(contextWindowMaxTokens !== undefined ? { contextWindowMaxTokens } : {}),
      ...(contextPct !== undefined ? { contextPct } : {}),
    };
    return Object.keys(out).length > 0 ? out : null;
  } catch {
    return null;
  }
}

async function finishReview(store: ControlStateStore, paseo: PaseoApi, review: TrackedReviewRecord,
  status: "completed" | "failed" | "canceled", report: string, verdict = "INCOMPLETE",
  counts?: NonNullable<TrackedReviewRecord["result"]>["counts"], budget?: Record<string, unknown> | null) {
  const live = store.getReview(review.key);
  if (!live || live.agentId !== review.agentId || live.status !== "running") return;
  const usage = await readAgentUsageSnapshot(paseo, review.agentId);
  const turnDurationMs = turnDurationFrom(store.getAgent(review.agentId)?.startedAt ?? review.createdAt);
  const findings = verdict === "BLOCKED" ? parseReviewFindingsText(report) : [];
  const findingsReportSummary = verdict === "BLOCKED" && report.trim() ? report.trim().slice(0, 2500) : undefined;
  const done = store.updateReview(review.key, {
    status, verdict, parentAgentId: review.parentAgentId, consumedAt: undefined, enqueuedAt: undefined,
    ...(findings.length ? { findings } : {}),
    ...(findingsReportSummary ? { findingsReportSummary } : {}),
    result: { report, counts, ...(findings.length ? { findings } : {}), completedAt: Date.now(), budgetExhausted: budget?.budgetExhausted === true,
      hardCapReached: budget?.hardCapReached === true, converging: budget?.converging === true },
  });
  emitTelemetry({
    event: "review_completed",
    verdict,
    status,
    branch: review.branch,
    sha: review.sha.slice(0, 12),
    reviewRound: review.round ?? 1,
    reviewerReused: Boolean(review.reviewerReused),
    findingsCount: findings.length,
    ...(review.agentId ? { agentId: review.agentId } : {}),
    ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
    ...(usage ? { usage } : {}),
    cwd: review.repoRoot,
  });
  if (done) {
    const retainForWarmRecheck =
      status === "completed"
      && verdict === "BLOCKED"
      && budget?.hardCapReached !== true;
    if (!retainForWarmRecheck) await archiveWorkspaceSafe(paseo, review.workspaceId);
    await wakeReviewParent(store, paseo, done);
  }
}

async function handleReviewTurnCompleted(
  review: TrackedReviewRecord,
  agent: PluginHookAgent,
  tracked: TrackedAgentRecord | null,
  turnStartedAt: number | null,
  paseo: PaseoApi,
  store: ControlStateStore,
): Promise<void> {
  const existing = reconcilingReviews.get(review.key);
  if (existing) {
    await existing;
    return;
  }
  const live = store.getReview(review.key);
  if (!live || live.status !== "running") return;
  const run = (async () => {
  const text = await fetchTailAssistantText(paseo, agent.id, turnStartedAt);
  const parsed = parseReviewVerdictText(text);
  const verdict = parsed.verdict ?? "INCOMPLETE";
  const reason = parsed.reason.replace(/\r?\n+/g, " ").trim().slice(0, 200);
  const parentId = review.parentAgentId || tracked?.parentAgentId || agent.parentAgentId;

  const args = [
    "record-review",
    "--mode", "tier2",
    "--cwd", review.reviewWorktree,
    "--sha", review.sha,
    "--reviewer", agent.id,
    "--verdict", verdict,
  ];
  if (parsed.counts) {
    args.push("--p0", String(parsed.counts.p0), "--p1", String(parsed.counts.p1), "--p2", String(parsed.counts.p2));
  }
  if (reason) args.push("--reason", reason);
  if (review.extraRound === true) args.push("--extra-round");
  if (review.incremental === true) args.push("--incremental");
  if (review.change && fs.existsSync(path.join(review.sourceWorktree, "openspec", "changes", review.change))) {
    args.push("--change-dir", `openspec/changes/${review.change}`);
  }
  args.push("--json");

  const recRes = await runPipelineJson(args, { cwd: review.repoRoot, timeout: 60_000 });
  const ok = recRes.status === 0 && recRes.data?.ok === true;
  if (!ok) {
    const errText = (typeof recRes.data?.error === "string" ? recRes.data.error : recRes.stderr.trim() || "record-review failed").slice(0, 200);
    await finishReview(store, paseo, { ...review, parentAgentId: parentId }, "failed", `record-review failed: ${errText}`);
    return;
  }
  await finishReview(store, paseo, { ...review, parentAgentId: parentId }, "completed", text || reason, verdict, parsed.counts, recRes.data);
  })();
  reconcilingReviews.set(review.key, run);
  try {
    await run;
  } finally {
    if (reconcilingReviews.get(review.key) === run) reconcilingReviews.delete(review.key);
  }
}

function fileSha256(absPath: string): string | null {
  try {
    const st = fs.lstatSync(absPath);
    if (!st.isFile()) return st.isSymbolicLink() ? `symlink:${fs.readlinkSync(absPath)}` : null;
    return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

export async function auditLeaseTurn(
  lease: TrackedLeaseRecord,
  outcome: PluginTurnOutcome,
  paseo: PaseoApi,
  store: ControlStateStore,
  turnStartedAt: number | null = null,
): Promise<void> {
  const liveLease = store.getLease(lease.key);
  if (!liveLease || liveLease.status !== "running") return;
  const leaseAgent = store.getAgent(lease.agentId);
  if (leaseAgent?.inTurn) store.touchAgent(lease.agentId, { inTurn: false });
  clearAgentGuardFile(lease.gitDir, lease.agentId);
  const currentDirty: string[] = [];
  try {
    const status = await execCommand("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
      cwd: lease.worktree,
      timeout: 5_000,
    });
    const filtered = filterDirtyPorcelainText(status.stdout);
    for (const line of filtered.realDirtyLines) {
      let rel = line.slice(3).trim();
      if (rel.includes(" -> ")) rel = rel.split(" -> ").at(-1)!.trim();
      if (rel.startsWith('"') && rel.endsWith('"') && rel.length >= 2) {
        rel = rel.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
      if (rel) currentDirty.push(rel.replace(/\\/g, "/"));
    }
  } catch {}

  // Exclude scopes owned by sibling leases that overlap temporally with this lease so concurrent in-scope edits are never misattributed without hiding regressions against earlier completed leases.
  const siblingScopes = store
    .listLeases(lease.worktree, true)
    .filter((other) => other.key !== lease.key && other.status !== "canceled" && (other.status === "running" || other.updatedAt >= lease.createdAt))
    .flatMap((other) => other.scopes);

  const escapedFiles: string[] = [];
  for (const rel of [...new Set(currentDirty)]) {
    if (isEphemeralScratchPath(rel)) continue;
    if (isPathWithinLeaseScopes(rel, lease.scopes)) continue;
    if (siblingScopes.length > 0 && isPathWithinLeaseScopes(rel, siblingScopes)) continue;
    const beforeHash = lease.baselineHashes[rel];
    const nowHash = fileSha256(path.join(lease.worktree, rel));
    if (lease.baselineDirty.includes(rel) && beforeHash !== undefined && beforeHash === nowHash) continue;
    escapedFiles.push(rel);
  }
  escapedFiles.sort();

  const nextStatus =
    escapedFiles.length > 0
      ? "violation"
      : outcome.kind === "failed"
        ? "failed"
        : outcome.kind === "canceled"
          ? "canceled"
          : "completed";
  store.updateLease(lease.key, { status: nextStatus, escapedFiles });
  const qTask = store.listQueuedTasks(lease.worktree, true).find((t) => t.slug === lease.slug && (t.agentId === lease.agentId || t.status === "dispatched"));
  if (qTask) store.updateQueuedTask(qTask.key, { status: nextStatus === "violation" ? "failed" : nextStatus });
  const leaseUsage = await readAgentUsageSnapshot(paseo, lease.agentId);
  const leaseDurationMs = turnDurationFrom(turnStartedAt ?? leaseAgent?.lastActivityAt ?? leaseAgent?.startedAt ?? lease.createdAt);
  emitTelemetry({
    event: "lease_turn_completed",
    verdict: nextStatus,
    slug: lease.slug,
    branch: lease.branch,
    agentId: lease.agentId,
    escapedCount: escapedFiles.length,
    ...(leaseDurationMs !== undefined ? { turnDurationMs: leaseDurationMs } : {}),
    ...(leaseUsage ? { usage: leaseUsage } : {}),
    cwd: lease.worktree,
  });

  if (escapedFiles.length > 0) {
    emitTelemetry({
      event: "lease_diff_violation",
      verdict: "violation",
      slug: lease.slug,
      agentId: lease.agentId,
      escapedCount: escapedFiles.length,
      cwd: lease.worktree,
    });
    await notifyParentQueued(
      paseo,
      lease.parentAgentId,
      `[pipeline-control] File-lease VIOLATION on \`${lease.slug}\` (agent ${lease.agentId.slice(0, 8)}): modified out-of-scope file(s) outside [${lease.scopes.join(", ")}]: ${escapedFiles.join(", ")}. Review or revert before committing Phase checkpoint.`,
    );
  } else if (outcome.kind === "failed") {
    await notifyParentQueued(
      paseo,
      lease.parentAgentId,
      `[pipeline-control] File-lease worker \`${lease.slug}\` (${lease.agentId.slice(0, 8)}) failed: ${outcome.error?.message?.slice(0, 160) || "unknown error"}.`,
    );
  } else if (outcome.kind === "canceled") {
    await notifyParentQueued(
      paseo,
      lease.parentAgentId,
      `[pipeline-control] File-lease worker \`${lease.slug}\` (${lease.agentId.slice(0, 8)}) canceled${outcome.reason ? `: ${outcome.reason}` : ""}.`,
    );
  }

  // Auto-drain any queued DAG tasks across ALL worktrees belonging to lease.repoRoot, backfilling any creation failure.
  const normRepo = realOr(lease.repoRoot);
  const failedDrainTasks: Array<{ slug: string; error: string }> = [];
  for (;;) {
    const repoRunningLeases = store.listLeases(null, false).filter((l) => realOr(l.repoRoot) === normRepo);
    const repoReserved = listImmediateReservations(lease.repoRoot);
    const repoDispatchedQueue = store.listQueuedTasks(null, false).filter((q) => realOr(q.repoRoot) === normRepo && q.status === "dispatched");
    const unmaterializedDispatched = repoDispatchedQueue.filter((q) => !repoRunningLeases.some((l) => realOr(l.worktree) === realOr(q.worktree) && l.slug === q.slug));
    const activeCount = Math.max(
      store.countActiveWritersForRepo(lease.repoRoot).length,
      repoRunningLeases.length + unmaterializedDispatched.length + repoReserved.length,
    );
    const availSlots = Math.max(0, maxConcurrentWriters() - activeCount);
    const readyQueued = pickReadyQueuedTasksForRepo(store, lease.repoRoot, availSlots);
    if (readyQueued.length === 0) break;
    let hadFailure = false;
    for (const nextTask of readyQueued) {
      const wtInfo = inspectWorktreeFast(nextTask.worktree);
      if (!wtInfo) {
        store.updateQueuedTask(nextTask.key, { status: "failed" });
        const errMsg = `worktree missing: ${nextTask.worktree}`;
        failedDrainTasks.push({ slug: nextTask.slug, error: errMsg });
        await notifyParentQueued(paseo, nextTask.parentAgentId, `[pipeline-control] Queued task \`${nextTask.slug}\` failed to dispatch: ${errMsg}.`);
        hadFailure = true;
        continue;
      }
      const bound = readBoundChange(wtInfo.gitDir);
      const dispRes = await dispatchLeasedWorker({
        store,
        paseo: paseo as Parameters<typeof dispatchLeasedWorker>[0]["paseo"],
        parentAgentId: nextTask.parentAgentId,
        wt: wtInfo,
        bound,
        item: { slug: nextTask.slug, goal: nextTask.goal, scopes: nextTask.scopes, role: nextTask.role, verify: nextTask.verify, change: nextTask.change ?? null, task: nextTask.task ?? null, dependsOn: nextTask.dependsOn },
        enqueuedAt: nextTask.enqueuedAt,
        queueKey: nextTask.key,
      });
      if (!dispRes.ok) {
        store.updateQueuedTask(nextTask.key, { status: "failed" });
        const errMsg = dispRes.error || dispRes.stage || "dispatch failed";
        failedDrainTasks.push({ slug: nextTask.slug, error: String(errMsg) });
        await notifyParentQueued(paseo, nextTask.parentAgentId, `[pipeline-control] Queued task \`${nextTask.slug}\` failed to dispatch: ${errMsg}.`);
        hadFailure = true;
      }
    }
    if (!hadFailure) break;
  }

  // Wake parent once no running leases, in-flight dispatched reservations, or runnable queued tasks remain.
  const remaining = store.listLeases(lease.worktree, false);
  const remainingReserved = listImmediateReservations(lease.repoRoot).filter((r) => realOr(r.worktree) === realOr(lease.worktree));
  const remainingDispatched = store.listQueuedTasks(lease.worktree, false).filter((q) => q.status === "dispatched");
  const remainingQueued = store.listQueuedTasks(lease.worktree, false).filter((q) => q.status === "queued");
  const allWtTasks = store.listQueuedTasks(lease.worktree, true);
  const allWtLeases = store.listLeases(lease.worktree, true);
  const doneSlugs = new Set([
    ...allWtTasks.filter((t) => t.status === "completed").map((t) => t.slug),
    ...allWtLeases.filter((l) => l.status === "completed").map((l) => l.slug),
  ]);
  const blockedQueued = remainingQueued.filter((q) => (q.dependsOn || []).some((d) => !doneSlugs.has(d)));
  const noInFlight = remaining.length === 0 && remainingReserved.length === 0 && remainingDispatched.length === 0;
  const noRunnableQueued = remainingQueued.length === 0 || (remainingQueued.length === blockedQueued.length);
  if (noInFlight && noRunnableQueued && lease.parentAgentId) {
    const waveLeases = allWtLeases.filter((l) => l.createdAt >= lease.createdAt - 60 * 60_000 && l.branch === lease.branch);
    const okCount = waveLeases.filter((l) => l.status === "completed").length;
    const violCount = waveLeases.filter((l) => l.status === "violation").length;
    const failCount = waveLeases.filter((l) => l.status === "failed" || l.status === "canceled").length + failedDrainTasks.length;
    const blockedNote = blockedQueued.length > 0
      ? ` Blocked queued task(s): ${blockedQueued.map((q) => `${q.slug} (depends on ${(q.dependsOn || []).filter((d) => !doneSlugs.has(d)).join(", ")})`).join("; ")}.`
      : "";
    await notifyParentQueued(
      paseo,
      lease.parentAgentId,
      `[pipeline-control] Wave complete on \`${lease.branch}\`: 0 active leases, ${remainingQueued.length} queued (${okCount} completed, ${violCount} violation, ${failCount} failed/canceled).${blockedNote} Integrate, run targeted verification, and commit a single Phase checkpoint.`,
    );
  }
}

const STOP_SIGNAL_RE =
  /(?:[?？]\s*$|\bBLOCKED\b|\bINCOMPLETE\b|等待确认|等待你确认|请确认|需你|需要你|需要确认|是否继续|是否合入|是否合并|是否执行|是否推送|关闭点|请决定|选项\s*[AB]|选\s*[AB]|(?!\s)A\s*\/\s*B)/im;

export async function auditMainSessionTurn(
  agent: PluginHookAgent,
  tracked: TrackedAgentRecord | null,
  turnStartedAt: number | null,
  paseo: PaseoApi,
  store: ControlStateStore,
): Promise<{ audited: boolean; continued: boolean; reason?: string }> {
  const shared = readSharedAgentActiveWorktree(agent.id);
  const trackedWt = tracked?.activeWorktree && fs.existsSync(tracked.activeWorktree) ? tracked.activeWorktree : null;
  const trackedUpdatedAt = tracked?.activeWorktreeUpdatedAt ?? 0;
  const useShared = Boolean(shared && (!trackedWt || shared.updatedAt > trackedUpdatedAt));
  const selectedWtPath = useShared ? shared!.wtRoot : (trackedWt || tracked?.wtRoot || agent.cwd);
  const selectedWtUpdatedAt = useShared ? shared!.updatedAt : trackedUpdatedAt;
  const wt = selectedWtPath ? inspectWorktreeFast(selectedWtPath) : null;
  if (!wt || !wt.isLinked || !wt.branch || ["main", "master"].includes(wt.branch) || /^(?:slice|task)\//i.test(wt.branch)) {
    return { audited: false, continued: false };
  }
  // Never auto-continue if active child leases/slices/reviews/readers are already running.
  if (
    store.listLeases(wt.wtRoot, false).length > 0 ||
    store.listReviews(wt.primaryRoot, false).some((r) => r.branch === wt.branch) ||
    store.listActiveAgents(wt.primaryRoot).some((a) => a.inTurn && a.access === "reader" && a.role === "chanpin" && a.parentAgentId === agent.id)
  ) {
    return { audited: false, continued: false };
  }

  let headSha = "";
  let commitsAhead = 0;
  let sourceFilesAhead = 0;
  let defaultBranch = "main";
  try {
    try {
      await execCommand("git", ["rev-parse", "--verify", "--quiet", "refs/heads/main"], { cwd: wt.wtRoot, timeout: 3_000 });
    } catch {
      defaultBranch = "master";
    }
    headSha = (await execCommand("git", ["rev-parse", "--verify", "HEAD^{commit}"], { cwd: wt.wtRoot, timeout: 3_000 })).stdout.trim();
    const revOut = (await execCommand("git", ["rev-list", "--count", `${defaultBranch}..HEAD`], { cwd: wt.wtRoot, timeout: 3_000 })).stdout.trim();
    commitsAhead = Number(revOut) || 0;
    const diffOut = (await execCommand("git", ["diff", "--name-only", `${defaultBranch}...HEAD`], { cwd: wt.wtRoot, timeout: 3_000 })).stdout;
    sourceFilesAhead = diffOut
      .split(/\r?\n/)
      .filter((f) => f && !/\.(?:md|mdx)$/i.test(f) && !f.startsWith("openspec/") && !/(?:^|\/)(?:test|tests|__tests__|spec|e2e)\//i.test(f)).length;
  } catch {
    return { audited: false, continued: false };
  }

  const prevHead = tracked?.lastTurnHead ?? null;
  const madeNewCommit = Boolean(headSha && prevHead !== headSha && commitsAhead > 0);
  const bound = readBoundChange(wt.gitDir);
  const riskState = readRiskState(wt.gitDir);
  const receipt = readVerifyReceipt(wt.gitDir);
  const verifiedAtHead = Boolean(receipt && receipt.allVerifyPassed === true && receipt.tip === headSha);
  let reviewRequired = Boolean(riskState?.reviewRequired === true);
  if (madeNewCommit && (!riskState || riskState.tip !== headSha)) {
    try {
      const liveRs = await runPipelineJson(["risk-scan", defaultBranch, headSha, "--cwd", wt.wtRoot, "--tracked-only", "--json"], {
        cwd: wt.wtRoot,
        timeout: 10_000,
      });
      if (liveRs.data && typeof liveRs.data.reviewRequired === "boolean") {
        reviewRequired = liveRs.data.reviewRequired;
      }
    } catch {}
  }
  const reviewSatisfied = !reviewRequired || isReviewSatisfiedAtSha(wt, headSha);
  const tasksSummary = bound?.mode === "openspec" && bound.change ? readTasksSummary(wt.wtRoot, bound.change) : null;

  store.touchAgent(agent.id, {
    activeWorktree: wt.wtRoot,
    ...(selectedWtUpdatedAt > 0 ? { activeWorktreeUpdatedAt: selectedWtUpdatedAt } : {}),
    lastTurnHead: headSha,
    ...(madeNewCommit ? { hasLocalEdits: true } : {}),
  });

  // A fast reviewer can finish before the dispatching turn ends. Its wake
  // owns continuation, including after a BLOCKED verdict.
  if (store.listReviews(wt.primaryRoot, true).some(r => r.parentAgentId === agent.id && r.branch === wt.branch &&
      r.sha === headSha && (r.status === "running" || r.result))) {
    return { audited: true, continued: false, reason: "review_handoff" };
  }

  if (madeNewCommit || tracked?.hasLocalEdits) {
    const hasBranchLeasesOrSlices =
      store.listLeases(wt.wtRoot, true).some((l) => l.branch === wt.branch) ||
      store.listSlices(wt.primaryRoot, true).some((s) => s.branch === wt.branch || s.baseBranch === wt.branch);
    const usage = await readAgentUsageSnapshot(paseo, agent.id);
    const turnDurationMs = turnDurationFrom(turnStartedAt);
    emitTelemetry({
      event: "change_turn_audit",
      branch: wt.branch,
      agentId: agent.id,
      commitsAhead,
      sourceFilesAhead,
      boundMode: bound?.mode ?? "unbound",
      verifiedAtHead,
      reviewRequired,
      reviewSatisfied,
      uncheckedTasks: tasksSummary?.unchecked.length ?? 0,
      hasLocalEdits: Boolean(madeNewCommit || tracked?.hasLocalEdits),
      delegated: Boolean(hasBranchLeasesOrSlices),
      ...(turnDurationMs !== undefined ? { turnDurationMs } : {}),
      ...(usage ? { usage } : {}),
      cwd: wt.wtRoot,
    });
  }

  // Only consider auto-continue when this turn actually committed code and auto-continue is enabled.
  if (!isAutoContinueEnabled() || !madeNewCommit) {
    return { audited: true, continued: false, reason: !madeNewCommit ? "no_new_commit" : "disabled" };
  }
  const maxCont = autoContinueMax();
  if (maxCont <= 0) return { audited: true, continued: false, reason: "cap_zero" };

  const contKey = `${realOr(wt.primaryRoot)}::${wt.branch}`;
  const contRec = store.getContinuation(contKey);
  if (contRec && contRec.lastSha === headSha) {
    return { audited: true, continued: false, reason: "same_sha_already_continued" };
  }
  if (contRec && contRec.count >= maxCont) {
    return { audited: true, continued: false, reason: "max_continuations_reached" };
  }

  const tailText = await fetchTailAssistantText(paseo, agent.id, turnStartedAt);
  if (STOP_SIGNAL_RE.test(tailText)) {
    return { audited: true, continued: false, reason: "stop_or_question_signal" };
  }

  const needsOuterGate = bound?.mode === "openspec" || sourceFilesAhead > 5 || reviewRequired;
  let directive: string | null = null;
  if (tasksSummary && tasksSummary.ready.length > 0) {
    const waveHint = tasksSummary.ready.length >= 2 || sourceFilesAhead >= 4
      ? " Use `wave_dispatch` (batch `tasks: [...]` DAG for disjoint modules or `role: \"chanpin\"` for parallel read-only recon) instead of doing all remaining work inline."
      : "";
    directive = `[pipeline-control] Auto-continue (${(contRec?.count ?? 0) + 1}/${maxCont}): commit \`${headSha.slice(0, 7)}\` landed on \`${wt.branch}\`, and ready task(s) remain in \`tasks.md\`: ${tasksSummary.ready.join(", ")}.${waveHint} Continue executing remaining Phase/task work locally (local commits only — do NOT run tier2-ship, merge into \`${defaultBranch}\`, or git push without explicit user confirmation).`;
  } else if (needsOuterGate && !verifiedAtHead) {
    directive = `[pipeline-control] Auto-continue (${(contRec?.count ?? 0) + 1}/${maxCont}): commit \`${headSha.slice(0, 7)}\` landed on \`${wt.branch}\` (${sourceFilesAhead} src files), but HEAD has no \`tier2-verify\` PASS receipt${bound ? "" : " and no contract binding (complete OpenSpec and run `bind-change <name>` before binding code, or revert unbound source edits; do not downgrade or adopt)"}. Run \`pipeline-run.mjs tier2-verify ${defaultBranch} --auto-verify --closure\` (and \`slice_review\` if high-risk) on \`${wt.branch}\` before stopping once for final merge/push confirmation (do NOT merge into \`${defaultBranch}\` or git push).`;
  } else if (reviewRequired && !reviewSatisfied) {
    directive = `[pipeline-control] Auto-continue (${(contRec?.count ?? 0) + 1}/${maxCont}): \`risk-scan\` flagged high-risk changes on \`${wt.branch}\` @ \`${headSha.slice(0, 7)}\` without a recorded \`PASS\`/\`HUMAN_ACCEPT\` signoff. Dispatch \`slice_review\` now on \`${wt.branch}\` before stopping once for final merge/push confirmation (do NOT merge into \`${defaultBranch}\` or git push).`;
  }

  if (!directive) {
    store.resetContinuation(contKey);
    return { audited: true, continued: false, reason: "closed" };
  }

  store.recordContinuation(contKey, wt.branch, headSha);
  emitTelemetry({
    event: "auto_continue",
    verdict: "queued",
    branch: wt.branch,
    sha: headSha.slice(0, 12),
    count: (contRec?.count ?? 0) + 1,
    cwd: wt.wtRoot,
  });
  await notifyParentQueued(paseo, agent.id, directive);
  return { audited: true, continued: true, reason: "queued" };
}
export async function maybeWakeReaderBatchComplete(
  reader: TrackedAgentRecord,
  outcome: PluginTurnOutcome,
  paseo: PaseoApi,
  store: ControlStateStore,
): Promise<boolean> {
  if (!reader.readerBatchId || !reader.parentAgentId) return false;
  const remaining = store
    .listActiveAgents(reader.repoRoot)
    .filter((a) => a.agentId !== reader.agentId && a.inTurn && a.access === "reader" && a.role === "chanpin" && a.readerBatchId === reader.readerBatchId && a.parentAgentId === reader.parentAgentId);
  if (remaining.length > 0) return false;
  const batchPeers = store
    .listActiveAgents(reader.repoRoot)
    .filter((a) => a.access === "reader" && a.role === "chanpin" && a.readerBatchId === reader.readerBatchId && a.parentAgentId === reader.parentAgentId);
  const slugs = [...new Set([...batchPeers.map((a) => a.readerSlug || a.agentId.slice(0, 8)), reader.readerSlug || reader.agentId.slice(0, 8)])];
  await notifyParentQueued(
    paseo,
    reader.parentAgentId,
    `[pipeline-control] Read-only chanpin recon batch \`${reader.readerBatchId}\` complete (${slugs.length} task(s): ${slugs.join(", ")}; last outcome: ${outcome.kind}). Review findings and continue.`,
  );
  return true;
}

export async function handleTurnAfter(
  { agent, outcome }: { agent: PluginHookAgent; outcome: PluginTurnOutcome },
  paseo: PaseoApi,
  store: ControlStateStore,
  mergeTrain: MergeTrain,
): Promise<void> {
  if (isPluginBypassed()) return;
  const existing = store.getAgent(agent.id);
  const turnStartedAt = existing?.lastActivityAt ?? existing?.startedAt ?? null;
  const tracked = store.touchAgent(agent.id, { inTurn: false });
  const review = store.findReviewByAgent(agent.id);
  const lease = store.findLeaseByAgent(agent.id);

  if (lease && lease.status === "running") {
    await auditLeaseTurn(lease, outcome, paseo, store, turnStartedAt);
    if (outcome.kind === "failed") {
      const errMsg = outcome.error?.message || "";
      const pair = tracked?.providerPair || agent.provider;
      if (pair && PROVIDER_FAULT_RE.test(errMsg)) {
        markProviderUnhealthy(pair, { reason: errMsg });
        emitTelemetry({ event: "provider_circuit_breaker", action: "trip", pair, reason: errMsg.slice(0, 120), cwd: agent.cwd });
      }
    }
    return;
  }

  const slice = tracked?.sliceKey ? store.getSlice(tracked.sliceKey) : store.findSliceByAgent(agent.id);
  const isChanpinReader = Boolean(
    !review && !slice && existing?.role === "chanpin" && existing?.access === "reader" && existing?.readerBatchId && existing?.parentAgentId,
  );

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
    if (review && review.status === "running") {
      await finishReview(store, paseo, review, "failed", errMsg.slice(0, 160));
      return;
    }
    if (isChanpinReader && existing) {
      await maybeWakeReaderBatchComplete(existing, outcome, paseo, store);
      return;
    }
    if (slice) store.updateSlice(slice.key, { status: "failed", lastError: errMsg.slice(0, 200) });
    return;
  }

  if (outcome.kind === "canceled") {
    if (review && review.status === "running") {
      await finishReview(store, paseo, review, "canceled", outcome.reason || "Review canceled");
      return;
    }
    if (isChanpinReader && existing) {
      await maybeWakeReaderBatchComplete(existing, outcome, paseo, store);
      return;
    }
    if (slice && slice.status === "running") store.updateSlice(slice.key, { status: "canceled", lastError: outcome.reason });
    return;
  }

  if (review && review.status === "running") {
    await handleReviewTurnCompleted(review, agent, tracked, turnStartedAt, paseo, store);
    return;
  }

  if (!slice) {
    if (isChanpinReader && existing) {
      await maybeWakeReaderBatchComplete(existing, outcome, paseo, store);
      return;
    }
    await auditMainSessionTurn(agent, tracked, turnStartedAt, paseo, store);
    return;
  }
  if (slice.status === "landed" || slice.status === "landing") return;

  const commits = await inspectSliceCommits(slice.worktree, slice.baseBranch);
  if (commits.clean && commits.ahead === 0 && await isSilentEmptyExit(paseo, agent.id, turnStartedAt)) {
    const pair = tracked?.providerPair || agent.provider;
    if (pair) {
      markProviderUnhealthy(pair, { reason: "silent_empty_exit", cooldownMs: 5 * 60_000 });
      emitTelemetry({ event: "provider_circuit_breaker", action: "trip", pair, reason: "silent_empty_exit", cwd: agent.cwd });
    }
    store.updateSlice(slice.key, { status: "failed", lastError: "silent_empty_exit" });
    const role = tracked?.role || slice.role || "gongbu";
    const fb = pair ? resolveHealthyFallback(role, pair) : null;
    await notifyParentQueued(
      paseo,
      slice.parentAgentId || tracked?.parentAgentId || agent.parentAgentId,
      `[pipeline-control] Slice \`${slice.branch}\` exited silently (0 commits, 0 tool calls, empty assistant output). Marked slice failed; provider \`${pair || "unknown"}\` cooling down 5m${fb ? `; next dispatch for \`${role}\` will fail over to \`${fb.pair}\`` : ""}.`,
    );
    return;
  }

  store.updateSlice(slice.key, { status: "ready_to_land" });
  if (slice.autoLand) {
    if (commits.clean && commits.ahead > 0) {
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
  } else {
    await notifyParentQueued(
      paseo,
      slice.parentAgentId || tracked?.parentAgentId || agent.parentAgentId,
      `[pipeline-control] Slice \`${slice.branch}\` completed turn (${commits.ahead} commit(s) ahead of \`${slice.baseBranch}\`, ${commits.clean ? "clean" : "dirty"}). Review diff/verify and call slice_land.`,
    );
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

export async function reconcileReviewCompletion(
  review: TrackedReviewRecord,
  tracked: TrackedAgentRecord | null,
  paseo: PaseoApi,
  store: ControlStateStore,
  status: string,
): Promise<boolean> {
  const inflight = reconcilingReviews.get(review.key);
  if (inflight) {
    await inflight;
    return true;
  }
  const latest = store.getReview(review.key);
  if (!latest || latest.status !== "running" || !latest.agentId || latest.agentId !== review.agentId) return false;
  const effTracked = tracked || store.getAgent(latest.agentId);
  if (effTracked) store.touchAgent(latest.agentId, { inTurn: false });
  const synthAgent: PluginHookAgent = {
    id: latest.agentId,
    cwd: latest.reviewWorktree,
    provider: latest.providerPair || effTracked?.providerPair || "unknown",
    parentAgentId: latest.parentAgentId,
    workspaceId: latest.workspaceId || effTracked?.workspaceId || "",
    title: effTracked?.title || `[Review] ${latest.branch}`,
    background: true,
    metadata: {},
  };
  await handleReviewTurnCompleted(
    latest,
    synthAgent,
    effTracked,
    effTracked?.startedAt ?? latest.createdAt,
    paseo,
    store,
  );
  emitTelemetry({
    event: "watchdog",
    action: "review_completion_reconciled",
    agentId: latest.agentId,
    branch: latest.branch,
    sha: latest.sha.slice(0, 12),
    status,
    cwd: latest.repoRoot,
  });
  return true;
}

export async function checkReviewers(store: ControlStateStore, notifications: PluginNotifications, paseo: PaseoApi) {
  // 1. Self-heal missed agent.turn.after completions for any running tracked review whose reviewer is now idle/closed/error/missing.
  for (const review of store.listReviews(null, true)) {
    if (review.status !== "running") {
      await wakeReviewParent(store, paseo, review);
      continue;
    }
    if (!review.agentId || reconcilingReviews.has(review.key)) continue;
    try {
      const ref = paseo.agents.ref(review.agentId);
      const res = await ref.refresh();
      const status = res?.agent?.status;
      const latest = store.getReview(review.key);
      if (!latest || latest.status !== "running" || latest.agentId !== review.agentId || reconcilingReviews.has(latest.key)) continue;
      if (!res?.agent) {
        store.touchAgent(latest.agentId, { inTurn: false });
        await finishReview(store, paseo, latest, "failed", "Reviewer no longer exists");
        continue;
      }
      if (!status || status === "running") continue;
      if (status === "idle" || status === "closed") {
        await reconcileReviewCompletion(latest, store.getAgent(latest.agentId), paseo, store, status);
      } else if (status === "error") {
        store.touchAgent(latest.agentId, { inTurn: false });
        await finishReview(store, paseo, latest, "failed", "Reviewer entered status=error");
      }
    } catch (err) {
      const e = err as { code?: unknown; status?: unknown; message?: unknown };
      const msg = err instanceof Error ? err.message : String(err);
      const isNotFound = e?.code === "NOT_FOUND" || e?.code === "ENOENT" || e?.status === 404 || NOT_FOUND_ERROR_RE.test(msg);
      if (isNotFound) {
        const latest = store.getReview(review.key);
        if (latest && latest.status === "running" && latest.agentId === review.agentId) {
          store.touchAgent(latest.agentId, { inTurn: false });
          await finishReview(store, paseo, latest, "failed", "Reviewer not found");
        }
      } else {
        console.error("[pipeline-control] review completion reconcile unavailable", review.agentId, msg);
      }
    }
  }

  // 2. Detect stalled in-turn reviewers past reviewStallMs.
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

async function isSliceAlreadyLanded(slice: { worktree: string; repoRoot: string; branch: string; baseBranch: string }): Promise<boolean> {
  if (!slice.worktree || !fs.existsSync(slice.worktree)) {
    try {
      await execCommand("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${slice.branch}`], { cwd: slice.repoRoot, timeout: 5_000 });
      const ahead = await execCommand("git", ["rev-list", "--count", `${slice.baseBranch}..${slice.branch}`], { cwd: slice.repoRoot, timeout: 5_000 });
      return Number(ahead.stdout.trim()) === 0;
    } catch {
      return true;
    }
  }
  try {
    const status = await execCommand("git", ["status", "--porcelain"], { cwd: slice.worktree, timeout: 5_000 });
    if (status.stdout.trim().length > 0) return false;
    const ahead = await execCommand("git", ["rev-list", "--count", `${slice.baseBranch}..${slice.branch}`], { cwd: slice.repoRoot, timeout: 5_000 });
    if (Number(ahead.stdout.trim()) !== 0) return false;
    await execCommand("git", ["merge-base", "--is-ancestor", slice.branch, slice.baseBranch], { cwd: slice.repoRoot, timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

export async function checkOrphanSlices(
  store: ControlStateStore,
  paseo: PaseoApi,
  { idleThresholdMs = 90_000 }: { idleThresholdMs?: number } = {},
): Promise<void> {
  const now = Date.now();
  for (const slice of store.listSlices(null, false)) {
    if (slice.status !== "ready_to_land" || slice.nudgeSentAt || !slice.parentAgentId) continue;
    if (await isSliceAlreadyLanded(slice)) {
      store.updateSlice(slice.key, { status: "landed", nudgeSentAt: now });
      continue;
    }
    const elapsedMs = now - slice.updatedAt;
    if (elapsedMs < idleThresholdMs) continue;
    try {
      const status = (await paseo.agents.ref(slice.parentAgentId).refresh())?.agent?.status;
      if (status !== "idle") continue;
      // Re-read live slice state after async refresh to prevent stale-snapshot nudges racing with slice_land.
      const latest = store.getSlice(slice.key);
      if (!latest || latest.status !== "ready_to_land" || latest.nudgeSentAt || !latest.parentAgentId) continue;
      if (store.findActiveInWorktree(latest.worktree).length > 0) continue;
      if (await isSliceAlreadyLanded(latest)) {
        store.updateSlice(latest.key, { status: "landed", nudgeSentAt: Date.now() });
        continue;
      }
      store.updateSlice(latest.key, { nudgeSentAt: Date.now() });
      const elapsedSec = Math.floor((Date.now() - latest.updatedAt) / 1000);
      try {
        await notifyParentQueued(
          paseo,
          latest.parentAgentId,
          `[pipeline-control] Reminder: slice \`${latest.branch}\` has been ready_to_land for ${elapsedSec}s while parent is idle. Run \`slice_land\` or inspect \`${latest.worktree}\`.`,
        );
      } catch (sendErr) {
        store.updateSlice(latest.key, { nudgeSentAt: null });
        throw sendErr;
      }
      emitTelemetry({ event: "watchdog", action: "orphan_slice_parent_nudge", branch: latest.branch, cwd: latest.repoRoot });
    } catch (err) {
      console.error("[pipeline-control] orphan slice check unavailable", slice.branch, String(err));
    }
  }
}

const NOT_FOUND_ERROR_RE = /\b(?:not[_\s-]?found|404|no such agent|unknown agent|missing agent|does not exist)\b/i;

export async function checkStaleWriters(store: ControlStateStore, paseo: PaseoApi): Promise<void> {
  const threshold = writerStallMs();
  for (const rec of store.listActiveAgents()) {
    if (!rec.inTurn || rec.access !== "writer" || rec.isOrchestrator) continue;
    const elapsed = Date.now() - (rec.lastActivityAt || rec.startedAt);
    if (elapsed < threshold) continue;
    let reconcileReason: string | null = null;
    try {
      const res = await paseo.agents.ref(rec.agentId).refresh();
      if (store.getAgent(rec.agentId) !== rec) continue;
      if (!res || !res.agent) {
        reconcileReason = "missing";
      } else if (res.agent.status && ["idle", "closed", "error"].includes(res.agent.status)) {
        reconcileReason = res.agent.status;
      }
    } catch (err) {
      const e = err as { code?: unknown; status?: unknown; message?: unknown };
      const msg = err instanceof Error ? err.message : String(err);
      const isNotFound =
        e?.code === "NOT_FOUND" ||
        e?.code === "ENOENT" ||
        e?.status === 404 ||
        NOT_FOUND_ERROR_RE.test(msg);
      if (!isNotFound) {
        console.error("[pipeline-control] stale writer check unavailable", rec.agentId, msg);
        continue;
      }
      if (store.getAgent(rec.agentId) !== rec) continue;
      reconcileReason = "not_found";
    }
    if (!reconcileReason) continue;
    const lease = store.findLeaseByAgent(rec.agentId);
    if (lease) {
      clearAgentGuardFile(lease.gitDir, rec.agentId);
      if (lease.status === "running") store.updateLease(lease.key, { status: "failed" });
    } else if (rec.cwd) {
      const wt = inspectWorktreeFast(rec.cwd);
      if (wt?.gitDir) clearAgentGuardFile(wt.gitDir, rec.agentId);
    }
    store.touchAgent(rec.agentId, { inTurn: false });
    emitTelemetry({
      event: "watchdog",
      action: "stale_writer_reconciled",
      agentId: rec.agentId,
      pair: rec.providerPair,
      status: reconcileReason,
      elapsedSec: Math.floor(elapsed / 1000),
      cwd: rec.cwd,
    });
  }
}

export async function reapExpiredRetainedSnapshots(
  store: ControlStateStore,
  paseo: PaseoApi,
  now = Date.now(),
): Promise<number> {
  const ttlMs = retainedSnapshotTtlMs();
  const allReviews = store.listReviews(null, true);
  const protectedWorktrees = new Set<string>();
  const protectedWorkspaces = new Set<string>();
  for (const r of allReviews) {
    const isFreshOrActive =
      r.status === "running"
      || (r.status === "completed" && r.verdict === "BLOCKED" && now - r.updatedAt <= ttlMs);
    if (!isFreshOrActive) continue;
    if (r.reviewWorktree) protectedWorktrees.add(realOr(r.reviewWorktree));
    if (r.workspaceId) protectedWorkspaces.add(r.workspaceId);
  }
  let reaped = 0;
  for (const review of allReviews) {
    if (review.status !== "completed" || review.verdict !== "BLOCKED") continue;
    if (!review.reviewWorktree || !fs.existsSync(review.reviewWorktree)) continue;
    if (now - review.updatedAt <= ttlMs) continue;
    const normWt = realOr(review.reviewWorktree);
    if (protectedWorktrees.has(normWt)) continue;
    if (!review.workspaceId || !protectedWorkspaces.has(review.workspaceId)) {
      await archiveWorkspaceSafe(paseo, review.workspaceId);
    }
    let removed = false;
    try {
      await execCommand("git", ["worktree", "remove", review.reviewWorktree], { cwd: review.repoRoot, timeout: 10_000 });
      removed = true;
    } catch {}
    if (removed) {
      reaped += 1;
      emitTelemetry({
        event: "watchdog",
        action: "retained_snapshot_reaped",
        branch: review.branch,
        sha: review.sha.slice(0, 12),
        cwd: review.repoRoot,
      });
    }
  }
  return reaped;
}

export function startWatchdog(store: ControlStateStore, notifications: PluginNotifications, getPaseo: () => PaseoApi | null) {
  let busy = false;
  const timer = setInterval(async () => {
    const paseo = getPaseo();
    if (busy || isPluginBypassed() || !paseo) return;
    busy = true;
    try {
      await checkReviewers(store, notifications, paseo);
      await checkStaleWriters(store, paseo);
      await checkOrphanSlices(store, paseo);
      await reapExpiredRetainedSnapshots(store, paseo);
    } finally {
      busy = false;
    }
  }, 30_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
