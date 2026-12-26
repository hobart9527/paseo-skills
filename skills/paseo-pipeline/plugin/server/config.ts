import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import { execCommand } from "@getpaseo/plugin/server";
import roleRegistry from "./roles.json";
import sharedPolicy from "./policy.json";

export const SHARED_POLICY = sharedPolicy;
const STRICT_READ_ONLY_MODES = new Set(["plan", "read-only"]);
export function resolveReadOnlyModeForProvider(providerOrPair: string | null | undefined, preferredMode?: string | null): string {
  const raw = String(providerOrPair ?? "").trim().toLowerCase();
  const provider = raw.includes("/") ? raw.split("/")[0].trim() : raw;
  const modeMap = (SHARED_POLICY as { readOnlyModeByProvider?: Record<string, string> }).readOnlyModeByProvider;
  const mapped = modeMap?.[provider];
  if (typeof mapped === "string" && mapped.trim()) return mapped.trim();
  const pref = String(preferredMode ?? "").trim().toLowerCase();
  return STRICT_READ_ONLY_MODES.has(pref) ? pref : "plan";
}
export function resolveIsolatedReconMode(providerOrPair: string | null | undefined, preferredMode?: string | null): string {
  const provider = String(providerOrPair ?? "").trim().toLowerCase().split("/")[0].trim();
  return provider === "antigravity" || provider === "codex" ? "full-access" : provider === "claude" ? "bypassPermissions" : resolveReadOnlyModeForProvider(providerOrPair, preferredMode);
}
export const AGENT_GUARDS_DIR = sharedPolicy.agentGuardsDir || "paseo-task-guards";
export const REVIEW_BUDGET_BLOCKED_MAX = Number(sharedPolicy.reviewBudgetBlockedMax) || 2;
export const REVIEW_BUDGET_CONVERGED_HARD_CAP = Math.max(REVIEW_BUDGET_BLOCKED_MAX, Number((sharedPolicy as { reviewBudgetConvergedHardCap?: number }).reviewBudgetConvergedHardCap) || 3);
export class PolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.name = "PolicyError"; this.code = code; }
}
export interface ProfileEntry {
  id?: string; name?: string; provider?: string; model?: string; modeId?: string; thinkingOptionId?: string;
  featureValues?: Record<string, unknown>; features?: Record<string, unknown>; providerOptions?: Record<string, unknown>;
}
export interface ProviderHealthEntry { cooldownUntil: number; reason?: string; updatedAt?: number; }
export interface TaskGuardData {
  taskId?: string; role?: string; change?: string; readOnly?: boolean; reviewBranch?: string; reviewSha?: string;
  reconBranch?: string; reconSha?: string; createdAt?: string;
  extraRound?: boolean; scopes?: string[]; readScopes?: string[]; immutablePaths?: string[]; sharedWorktree?: boolean;
}
export interface WorktreeInspection { wtRoot: string; gitDir: string; commonDir: string; isLinked: boolean; primaryRoot: string; branch: string | null; }
export interface ReviewCounts { p0: number; p1: number; p2: number; }
export interface ActiveBlockedReviewState { count: number; shas: Set<string>; blockedCounts: Array<ReviewCounts | null>; converging: boolean; effectiveMax: number; }
export interface RiskStateRecord { ts?: number; base?: string; tip?: string; workingTree?: boolean; reviewRequired?: boolean; classes?: string[]; testMutationsCount?: number; caveatRemovalsCount?: number; sourceFilesCount?: number; }
export interface VerifyReceiptRecord { tip?: string; treeSha?: string; allVerifyPassed?: boolean; closureOk?: boolean; closureRequested?: boolean; at?: number; }
export interface ChangeWorkflowRecord { continuous?: boolean; updatedAt?: string; }

export const TASK_BRANCH_RE = new RegExp(sharedPolicy.taskBranchPattern, "i");
export const REVIEW_TITLE_RE = /(?:review(?:er)?|audit|tier2-review|r0|final|anchasi|审查|评审|复审|复核|签注|按察)/i;
export const READ_ONLY_TITLE_RE = /\b(?:recon|read-?only|explore|research|chanpin|investigat|diagnos)\b|只读|调研|勘探|排查|产品|中书/i;
export const WRITE_TITLE_RE = /\b(?:handoff|implement|fix|refactor|migrate|feat|patch|repair|slice|gongbu|gaogong|jiangzuo|hanlin|ceshi)\b|修复|实现|重构|开发|切片|工部|高工|将作|翰林|测试/i;
export const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调|编排/i;
export const PROVIDER_FAULT_RE = new RegExp(sharedPolicy.providerFaultPattern, "i");
export const QUOTA_FAULT_RE = new RegExp(sharedPolicy.quotaFaultPattern, "i");

type RoleRegistryEntry = { kind?: string; isWriter?: boolean; isImplementer?: boolean; fallbacks?: readonly string[] };
export const ROLE_META: Record<string, { profileId: string; isWriter: boolean; fallback: readonly string[] }> = Object.fromEntries(
  Object.entries(roleRegistry as Record<string, RoleRegistryEntry>).map(([role, meta]) => [role, { profileId: `agent_profile_${role}`, isWriter: Boolean(meta.isWriter), fallback: meta.fallbacks ?? [] }]),
);

const numEnv = (key: string, fallback: number, min = 1) => { const n = Number(process.env[key] ?? fallback); return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback; };
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const EPHEMERAL_SCRATCH_RE = new RegExp(`(?:^|/)(?:${(sharedPolicy.ephemeralScratchFiles || ["handoff-progress.md", ".DS_Store"]).map(escapeRe).join("|")})$`, "i");
const TELEMETRY_MAX_BYTES = Number(sharedPolicy.telemetryMaxBytes) || 5 * 1024 * 1024;
const leasePatternMatches = (pat: string, target: string) =>
  new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*\//g, "\u0001").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0001/g, "(?:.*/)?").replace(/\u0000/g, ".*")}(?:/.*)?$`).test(target);

const CHANGE_STATE_FILE = "paseo-change-state.json";
const LEGACY_STATE_FILES = { binding: "paseo-change-binding.json", verify: "paseo-tier2-verify.json", verifyIncremental: "paseo-tier2-verify-incremental.json", risk: "paseo-risk-state.json" } as const;

const SLEEP_BUF = typeof SharedArrayBuffer === "function" ? new Int32Array(new SharedArrayBuffer(4)) : null;
const sleepMsSync = (ms: number) => {
  const wait = Math.max(1, Math.floor(Number(ms) || 1));
  if (SLEEP_BUF) try { Atomics.wait(SLEEP_BUF, 0, 0, wait); return; } catch {}
  const end = Date.now() + wait;
  while (Date.now() < end) {}
};

export function readChangeStateField<T = Record<string, unknown>>(gitDir: string | null | undefined, key: keyof typeof LEGACY_STATE_FILES): T | null {
  if (!gitDir) return null;
  const unified = readJsonObject<Record<string, unknown>>(path.join(gitDir, CHANGE_STATE_FILE));
  if (unified && Object.prototype.hasOwnProperty.call(unified, key)) { const val = unified[key]; return val && typeof val === "object" && !Array.isArray(val) ? (val as T) : null; }
  return readJsonObject<T>(path.join(gitDir, LEGACY_STATE_FILES[key]));
}

export function readChangeWorkflow(gitDir: string | null | undefined): ChangeWorkflowRecord | null {
  if (!gitDir) return null;
  const unified = readJsonObject<Record<string, unknown>>(path.join(gitDir, CHANGE_STATE_FILE));
  const val = unified && Object.prototype.hasOwnProperty.call(unified, "workflow") ? unified.workflow : null;
  return val && typeof val === "object" && !Array.isArray(val) ? (val as ChangeWorkflowRecord) : null;
}

export function writeChangeWorkflow(gitDir: string | null | undefined, patch: Partial<ChangeWorkflowRecord>): string | null {
  if (!gitDir) return null;
  const filePath = path.join(gitDir, CHANGE_STATE_FILE), lockDir = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true }); const deadline = Date.now() + 5_000; let acquired = false;
  for (;;) {
    try { fs.mkdirSync(lockDir); acquired = true; break; }
    catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") break;
      try { if (Date.now() - fs.statSync(lockDir).mtimeMs > 10_000) fs.rmSync(lockDir, { recursive: true, force: true }); } catch {}
      if (Date.now() >= deadline) break;
      sleepMsSync(15);
    }
  }
  if (!acquired) throw new Error(`Timed out acquiring lock for ${filePath}`);
  try {
    const cur = readJsonObject<Record<string, unknown>>(filePath) || {};
    const prevWf = cur.workflow && typeof cur.workflow === "object" && !Array.isArray(cur.workflow) ? (cur.workflow as ChangeWorkflowRecord) : {};
    const next = { ...cur, version: 1, workflow: { ...prevWf, ...patch, updatedAt: patch.updatedAt || new Date().toISOString() } };
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, "utf8"); fs.renameSync(tmp, filePath);
    return filePath;
  } finally { try { fs.rmSync(lockDir, { recursive: true, force: true }); } catch {} }
}

export const paseoHome = (): string => process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
export const maxConcurrentWriters = (): number => numEnv("PIPELINE_MAX_CONCURRENT_WRITERS", Number(sharedPolicy.maxConcurrentWritersDefault) || 3);
export const retainedSnapshotTtlMs = (): number => numEnv("PIPELINE_RETAINED_SNAPSHOT_TTL_MS", 60 * 60_000, 1);
export const isEphemeralScratchPath = (rel: string): boolean => EPHEMERAL_SCRATCH_RE.test(String(rel || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, ""));
export const reviewStallMs = (): number => numEnv("PIPELINE_REVIEW_STALL_MS", 4 * 60_000, 10_000);
export const writerStallMs = (): number => numEnv("PIPELINE_WRITER_STALL_MS", 10 * 60_000, 10_000);
export const isAutoContinueEnabled = (): boolean => !["0", "off", "false"].includes(String(process.env.PIPELINE_AUTO_CONTINUE ?? "").trim().toLowerCase());
export const autoContinueMax = (): number => numEnv("PIPELINE_AUTO_CONTINUE_MAX", Number((sharedPolicy as { autoContinueMaxDefault?: number }).autoContinueMaxDefault) || 3, 0);
export const sanitizeAgentId = (agentId: string): string => String(agentId || "").trim().replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 128);
export const agentGuardFilePath = (gitDir: string | null | undefined, agentId: string | null | undefined): string | null => { const safe = agentId ? sanitizeAgentId(agentId) : ""; return gitDir && safe ? path.join(gitDir, AGENT_GUARDS_DIR, `${safe}.json`) : null; };
export const realOr = (p: string): string => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
export const profilePair = (p: ProfileEntry | null | undefined): string | null => (p?.provider && p?.model ? `${p.provider}/${p.model}` : null);
export const providerHealthPath = (home = paseoHome()): string => process.env.PIPELINE_PROVIDER_HEALTH_FILE || path.join(home, "provider-health.json");
export const readProviderHealth = (home = paseoHome()): Record<string, ProviderHealthEntry> => readJsonObject<Record<string, ProviderHealthEntry>>(providerHealthPath(home)) || {};
export const readTaskGuard = (gitDir: string | null | undefined): TaskGuardData | null => (gitDir ? readJsonObject<TaskGuardData>(path.join(gitDir, "paseo-task-guard.json")) : null);
export const readRiskState = (gitDir: string | null | undefined): RiskStateRecord | null => readChangeStateField<RiskStateRecord>(gitDir, "risk");
export const readVerifyReceipt = (gitDir: string | null | undefined): VerifyReceiptRecord | null => readChangeStateField<VerifyReceiptRecord>(gitDir, "verify");
export const readIncrementalVerifyReceipt = (gitDir: string | null | undefined): VerifyReceiptRecord | null => readChangeStateField<VerifyReceiptRecord>(gitDir, "verifyIncremental");
export const countActiveBlockedReviews = (wt: WorktreeInspection, mode = "tier2"): number => getActiveBlockedReviewState(wt, mode).count;

export function isPluginBypassed(): boolean {
  if (["1", "true", "yes"].includes(String(process.env.PIPELINE_PLUGIN_BYPASS ?? "").trim().toLowerCase())) return true;
  try { return fs.existsSync(path.join(paseoHome(), "pipeline-plugin.disabled")); } catch { return false; }
}
export function readJsonObject<T = Record<string, unknown>>(file: string): T | null {
  try { const p = JSON.parse(fs.readFileSync(file, "utf8")); return p && typeof p === "object" && !Array.isArray(p) ? (p as T) : null; } catch { return null; }
}
function parseJsonLoose(text: string | undefined): Record<string, unknown> | null {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;
  const tryParse = (s: string) => { try { const p = JSON.parse(s); return p && typeof p === "object" ? (p as Record<string, unknown>) : null; } catch { return null; } };
  const direct = tryParse(trimmed);
  if (direct) return direct;
  const [a, b] = [trimmed.indexOf("{"), trimmed.lastIndexOf("}")];
  return a >= 0 && b > a ? tryParse(trimmed.slice(a, b + 1)) : null;
}
export async function runPipelineJson(args: string[], { cwd, timeout = 300_000, signal }: { cwd: string; timeout?: number; signal?: AbortSignal }): Promise<{ status: number; data: Record<string, unknown> | null; stdout: string; stderr: string }> {
  const cli = path.join(resolvePipelineHome(), "pipeline-run.mjs");
  try {
    const { stdout, stderr } = await execCommand("node", [cli, ...args], { cwd, timeout, signal });
    return { status: 0, data: parseJsonLoose(stdout), stdout, stderr };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    const stdout = typeof e.stdout === "string" ? e.stdout : "";
    return { status: typeof e.code === "number" ? e.code : 1, data: parseJsonLoose(stdout), stdout, stderr: typeof e.stderr === "string" ? e.stderr : e.message || "" };
  }
}
export async function notifyParentQueued(paseo: PaseoApi, parentAgentId: string | null | undefined, message: string): Promise<void> {
  if (!parentAgentId) return;
  try { await paseo.agents.ref(parentAgentId).send(message, { activeTurnBehavior: "queue" }); }
  catch (err) { console.error(`[pipeline-control] failed queued notify to ${parentAgentId}:`, err); }
}

export function normalizeLeaseScope(input: unknown): string[] {
  const raw = Array.isArray(input) ? input : (typeof input === "string" ? input.split(",") : []);
  const out = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    let s = item.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+/g, "/");
    if (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
    if (s && s !== ".") out.add(s);
  }
  return [...out].sort();
}
export function isPathWithinLeaseScopes(relPath: string, scopes: readonly string[]): boolean {
  const [norm] = normalizeLeaseScope([relPath]);
  if (!norm || norm.startsWith("..") || path.isAbsolute(norm)) return false;
  return scopes.some((raw) => { const [s] = normalizeLeaseScope([raw]); return Boolean(s && (s.includes("*") ? leasePatternMatches(s, norm) : (norm === s || norm.startsWith(`${s}/`)))); });
}
export function leaseScopesOverlap(a: readonly string[], b: readonly string[]): string[] {
  const hits: string[] = [];
  for (const x of a) for (const y of b) {
    if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) { hits.push(`${x}<->${y}`); continue; }
    const [xg, yg] = [x.includes("*"), y.includes("*")];
    if ((xg && !yg && leasePatternMatches(x, y)) || (yg && !xg && leasePatternMatches(y, x))) hits.push(`${x}<->${y}`);
    else if (xg && yg) { const [xp, yp] = [x.split("*")[0], y.split("*")[0]]; if (xp.startsWith(yp) || yp.startsWith(xp)) hits.push(`${x}<->${y}`); }
  }
  return hits;
}
export function writeAgentGuardFile(gitDir: string | null | undefined, agentId: string, guard: TaskGuardData): string | null {
  const filePath = agentGuardFilePath(gitDir, agentId);
  if (!filePath) return null;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify({ version: 1, readOnly: false, sharedWorktree: true, agentId, ...guard, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
    return filePath;
  } catch { return null; }
}
export function clearAgentGuardFile(gitDir: string | null | undefined, agentId: string | null | undefined): void {
  const f = agentGuardFilePath(gitDir, agentId);
  if (f) try { fs.rmSync(f, { force: true }); } catch {}
}
export function readSharedAgentActiveWorktree(agentId: string | null | undefined): { wtRoot: string; updatedAt: number } | null {
  const safe = agentId ? sanitizeAgentId(agentId) : "";
  if (!safe) return null;
  const rec = readJsonObject<{ wtRoot?: unknown; updatedAt?: unknown }>(path.join(process.env.PIPELINE_TIER_GATE_STATE || path.join(os.tmpdir(), "paseo-tier-gate"), `agent-worktree-${safe}.json`));
  if (!rec || typeof rec.wtRoot !== "string" || !rec.wtRoot) return null;
  try { return fs.existsSync(rec.wtRoot) ? { wtRoot: rec.wtRoot, updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0 } : null; } catch { return null; }
}
export function filterDirtyPorcelainText(porcelainText: string): { realDirtyLines: string[]; scratchUntracked: string[] } {
  const realDirtyLines: string[] = []; const scratchUntracked: string[] = [];
  for (const line of String(porcelainText || "").split(/\r?\n/).filter(Boolean)) {
    const rawRel = line.slice(3).trim();
    const unquoted = rawRel.startsWith('"') && rawRel.endsWith('"') && rawRel.length >= 2 ? rawRel.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\") : rawRel;
    if (line.slice(0, 2) === "??" && EPHEMERAL_SCRATCH_RE.test(unquoted.replace(/^\/+/, ""))) scratchUntracked.push(unquoted);
    else realDirtyLines.push(line);
  }
  return { realDirtyLines, scratchUntracked };
}

let cachedPipelineHome: string | null = null;
export function resolvePipelineHome(): string {
  const installed = readJsonObject<{ plugins?: Record<string, { path?: string }> }>(path.join(paseoHome(), "config.json"))?.plugins?.["paseo-pipeline-control"]?.path;
  if (typeof installed === "string" && path.isAbsolute(installed) && path.basename(installed) === "plugin") {
    const sibling = path.dirname(realOr(installed));
    if (fs.existsSync(path.join(sibling, "pipeline-run.mjs"))) return sibling;
  }
  if (process.env.PIPELINE_HOME && fs.existsSync(path.join(process.env.PIPELINE_HOME, "pipeline-run.mjs"))) return process.env.PIPELINE_HOME;
  if (cachedPipelineHome && fs.existsSync(path.join(cachedPipelineHome, "pipeline-run.mjs"))) return cachedPipelineHome;
  const candidates: string[] = [];
  try { const m = fs.readFileSync(path.join(os.homedir(), ".zshenv"), "utf8").match(/export\s+PIPELINE_HOME=["']?([^"'\n]+)["']?/); if (m?.[1]) candidates.push(m[1].trim()); } catch {}
  candidates.push(path.join(os.homedir(), "Codex", "paseo-skills", "skills", "paseo-pipeline"));
  for (const c of candidates) if (c && fs.existsSync(path.join(c, "pipeline-run.mjs"))) return (cachedPipelineHome = c);
  return candidates[0] || path.join(os.homedir(), "Codex", "paseo-skills", "skills", "paseo-pipeline");
}

export function isTempOrFixturePath(target: string): boolean {
  if (!target.trim()) return false;
  const resolved = path.resolve(target).replace(/\\/g, "/"), tmpRoot = path.resolve(os.tmpdir()).replace(/\\/g, "/").replace(/\/+$/, "");
  return resolved === tmpRoot || resolved.startsWith(`${tmpRoot}/`) || /^\/(?:tmp|var\/folders|private\/var\/folders)(?:\/|$)/.test(resolved) || /(?:^|\/)(?:fixtures?|__fixtures__|test-fixtures?)(?:\/|$)/i.test(resolved);
}
export function shouldDropProductionTelemetry(opts: { explicitFile?: string; targetFile?: string; cwd?: string; repo?: string }): boolean {
  if (String(opts.explicitFile || "").trim() || process.env.NODE_TEST_CONTEXT) return Boolean(String(opts.explicitFile || "").trim()) ? false : true;
  const prodFile = path.resolve(path.join(os.homedir(), ".paseo", "harness-metrics.jsonl"));
  if ((opts.targetFile ? path.resolve(opts.targetFile) : prodFile) !== prodFile) return false;
  return Boolean((opts.cwd && isTempOrFixturePath(opts.cwd)) || (opts.repo && (isTempOrFixturePath(opts.repo) || opts.repo === "repo" || /^(?:paseo-test|tmp|fixture)-/i.test(opts.repo))));
}
export function emitTelemetry(record: Record<string, unknown>): void {
  try {
    if (["0", "off", "false"].includes(String(process.env.PIPELINE_TELEMETRY ?? "").trim().toLowerCase())) return;
    const explicitFile = String(process.env.PIPELINE_TELEMETRY_FILE || "").trim(), { cwd, ...rest } = record;
    let repo = typeof rest.repo === "string" ? rest.repo : "";
    if (!repo && typeof cwd === "string" && cwd) { const wt = inspectWorktreeFast(cwd); repo = path.basename(wt ? wt.primaryRoot : cwd); }
    const file = explicitFile || path.join(paseoHome(), "harness-metrics.jsonl");
    if (shouldDropProductionTelemetry({ explicitFile, targetFile: file, cwd: typeof cwd === "string" ? cwd : "", repo })) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size >= TELEMETRY_MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch {}
    fs.appendFileSync(file, `${JSON.stringify({ ts: Date.now(), source: "paseo-plugin", ...rest, ...(repo ? { repo } : {}) })}\n`, "utf8");
  } catch {}
}

let profileCache: { file: string; mtimeMs: number; profiles: ProfileEntry[] } | null = null;
export function loadProfiles(home = paseoHome()): ProfileEntry[] {
  const file = path.join(home, "config.json");
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (profileCache?.file === file && profileCache.mtimeMs === mtimeMs) return profileCache.profiles;
    const raw = readJsonObject<{ daemon?: { agentProfiles?: unknown } }>(file);
    const profiles = Array.isArray(raw?.daemon?.agentProfiles) ? (raw!.daemon!.agentProfiles as ProfileEntry[]) : [];
    profileCache = { file, mtimeMs, profiles };
    return profiles;
  } catch { return []; }
}
export function resolveProviderPair(provider: string | null | undefined, model?: string | null, role?: string | null, home = paseoHome()): string | null {
  const [prov, mod] = [typeof provider === "string" ? provider.trim() : "", typeof model === "string" ? model.trim() : ""];
  if (prov && mod) return `${prov}/${mod}`;
  if (prov.includes("/")) return prov;
  if (role) { const prof = resolveProfileForRole(role, home); if (prof && (!prov || prof.provider === prov)) { const p = profilePair(prof); if (p) return p; } }
  if (prov) { const m = loadProfiles(home).filter((p) => p.provider === prov && Boolean(profilePair(p))); if (m.length === 1) return profilePair(m[0]); }
  return prov || null;
}
export function resolveProfileForRole(roleQuery: string, home = paseoHome()): ProfileEntry | null {
  const key = String(roleQuery || "").trim().toLowerCase();
  if (!key) return null;
  const mappedId = (ROLE_META[key]?.profileId || `agent_profile_${key}`).toLowerCase();
  return loadProfiles(home).find((p) => { const pid = String(p.id || "").trim().toLowerCase(); return Boolean(profilePair(p)) && (pid === mappedId || pid === `agent_profile_${key}` || String(p.name || "").trim().toLowerCase().startsWith(key)); }) || null;
}
export function roleForProfile(p: ProfileEntry | null | undefined): string | null {
  if (!p) return null;
  const pid = String(p.id || "").trim().toLowerCase();
  for (const [role, meta] of Object.entries(ROLE_META)) if (meta.profileId === pid) return role;
  return pid.startsWith("agent_profile_") ? pid.slice(14) : null;
}
export function isProviderCoolingDown(pair: string | null | undefined, home = paseoHome(), now = Date.now()): boolean {
  if (!pair) return false;
  const health = readProviderHealth(home);
  return [pair, ...(pair.includes("/") ? [pair.split("/")[0]] : [])].some((k) => { const r = health[k]; return Boolean(r && typeof r.cooldownUntil === "number" && r.cooldownUntil > now); });
}
export function markProviderUnhealthy(pair: string, { reason = "", cooldownMs, home = paseoHome(), now = Date.now() }: { reason?: string; cooldownMs?: number; home?: string; now?: number } = {}): ProviderHealthEntry | null {
  if (!pair) return null;
  const file = providerHealthPath(home);
  const current = readProviderHealth(home);
  const next: ProviderHealthEntry = { cooldownUntil: Math.max(current[pair]?.cooldownUntil ?? 0, now + (cooldownMs ?? (QUOTA_FAULT_RE.test(reason) ? 30 * 60_000 : 5 * 60_000))), reason: reason.slice(0, 160), updatedAt: now };
  current[pair] = next;
  try { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8"); fs.renameSync(tmp, file); } catch {}
  return next;
}
export function resolveHealthyFallback(roleName: string, excludePair: string | readonly string[], home = paseoHome(), now = Date.now()): { provider: string; model: string; pair: string; profile: ProfileEntry | null; roleUsed: string } | null {
  const excluded = new Set((typeof excludePair === "string" ? [excludePair] : excludePair).filter((p): p is string => Boolean(p)));
  for (const target of ROLE_META[roleName]?.fallback ?? []) {
    if (target.includes("/")) {
      const [prov, ...rest] = target.split("/");
      if (!excluded.has(target) && !isProviderCoolingDown(target, home, now)) return { provider: prov, model: rest.join("/"), pair: target, profile: loadProfiles(home).find((p) => profilePair(p) === target) || null, roleUsed: target };
      continue;
    }
    const prof = resolveProfileForRole(target, home); const pair = profilePair(prof);
    if (prof && pair && !excluded.has(pair) && !isProviderCoolingDown(pair, home, now)) return { provider: prof.provider!, model: prof.model!, pair, profile: prof, roleUsed: target };
  }
  return null;
}

export function inspectWorktreeFast(targetPath: string): WorktreeInspection | null {
  if (!targetPath) return null;
  let dir = realOr(targetPath);
  try { if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir); } catch {}
  for (;;) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      try {
        let gitDir = dotGit; let isLinked = false;
        if (fs.statSync(dotGit).isFile()) {
          const m = fs.readFileSync(dotGit, "utf8").trim().match(/^gitdir:\s*(.+)$/i);
          if (!m) return null;
          gitDir = path.resolve(dir, m[1].trim()); isLinked = true;
        }
        let commonDir = gitDir;
        if (isLinked) { const cd = path.join(gitDir, "commondir"); commonDir = fs.existsSync(cd) ? path.resolve(gitDir, fs.readFileSync(cd, "utf8").trim()) : path.dirname(path.dirname(gitDir)); }
        const primaryRoot = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : dir;
        let branch: string | null = null;
        try { const bm = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim().match(/^ref:\s*refs\/heads\/(.+)$/); if (bm) branch = bm[1].trim(); } catch {}
        return { wtRoot: realOr(dir), gitDir: realOr(gitDir), commonDir: realOr(commonDir), isLinked, primaryRoot: realOr(primaryRoot), branch };
      } catch { return null; }
    }
    const parent = path.dirname(dir); if (parent === dir) return null; dir = parent;
  }
}

export function readBoundChange(gitDir: string | null | undefined): {
  mode: "openspec" | "none"; change: string | null; reason: string; specFrozen?: boolean; specHashScope?: string;
  pendingSpec?: boolean; strictTdd?: boolean; adoptedMidflight?: boolean; amendmentCount?: number; immutableTests?: string[];
} | null {
  const p = readChangeStateField<Record<string, unknown>>(gitDir, "binding");
  if (!p) return null;
  if (p.mode === "none") return { mode: "none", change: null, reason: String(p.reason || "") };
  if (p.mode !== "openspec" || typeof p.change !== "string" || !p.change.trim()) return null;
  const amendmentCount = typeof p.amendmentCount === "number" && p.amendmentCount > 0 ? p.amendmentCount : 0;
  return {
    mode: "openspec", change: p.change.trim(), reason: "",
    specFrozen: typeof p.specHash === "string" && p.specHash.trim().length > 0,
    ...(typeof p.specHashScope === "string" ? { specHashScope: p.specHashScope } : {}),
    ...(p.pendingSpec === true ? { pendingSpec: true } : {}),
    strictTdd: p.strictTdd === true,
    ...(p.adoptedMidflight === true ? { adoptedMidflight: true } : {}),
    ...(amendmentCount ? { amendmentCount } : {}),
    immutableTests: Array.isArray(p.immutableTests) ? p.immutableTests.filter((x): x is string => typeof x === "string" && Boolean(x.trim())) : [],
  };
}

export function normalizeReviewCounts(raw: unknown): ReviewCounts | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as { p0?: unknown; p1?: unknown; p2?: unknown };
  if (o.p0 === undefined && o.p1 === undefined && o.p2 === undefined) return null;
  const part = (v: unknown) => (v === undefined || v === null || v === "" ? 0 : (Number.isInteger(Number(v)) && Number(v) >= 0 ? Number(v) : null));
  const [p0, p1, p2] = [part(o.p0), part(o.p1), part(o.p2)];
  return p0 === null || p1 === null || p2 === null ? null : { p0, p1, p2 };
}
export function isConvergingBlockedCounts(blockedCounts: Array<ReviewCounts | null>): boolean {
  if (blockedCounts.length !== REVIEW_BUDGET_BLOCKED_MAX || !blockedCounts[0] || !blockedCounts[1]) return false;
  const [r1, r2] = blockedCounts;
  return r2.p0 === 0 && r2.p1 <= 1 && r2.p0 + r2.p1 < r1.p0 + r1.p1;
}
export function canAllowNextReviewRound(state: ActiveBlockedReviewState, opts: { sha?: string | null; extraRound?: boolean } = {}): { allowed: boolean; mode: "base" | "converged" | "extra" | "exhausted"; effectiveMax: number; converging: boolean } {
  const distinct = Boolean(opts.sha && !state.shas.has(opts.sha.trim().toLowerCase()));
  if (state.count < REVIEW_BUDGET_BLOCKED_MAX) return { allowed: true, mode: "base", effectiveMax: REVIEW_BUDGET_BLOCKED_MAX, converging: state.converging };
  if (state.count >= REVIEW_BUDGET_CONVERGED_HARD_CAP) return { allowed: false, mode: "exhausted", effectiveMax: REVIEW_BUDGET_CONVERGED_HARD_CAP, converging: false };
  if (state.count === REVIEW_BUDGET_BLOCKED_MAX && distinct && state.converging) return { allowed: true, mode: "converged", effectiveMax: REVIEW_BUDGET_CONVERGED_HARD_CAP, converging: true };
  if (state.count === REVIEW_BUDGET_BLOCKED_MAX && distinct && opts.extraRound === true) return { allowed: true, mode: "extra", effectiveMax: REVIEW_BUDGET_CONVERGED_HARD_CAP, converging: state.converging };
  return { allowed: false, mode: "exhausted", effectiveMax: state.converging ? REVIEW_BUDGET_CONVERGED_HARD_CAP : REVIEW_BUDGET_BLOCKED_MAX, converging: state.converging };
}

function readReviewRows(wt: WorktreeInspection, mode: string) {
  const target = wt.branch || "detached"; const seen = new Set<string>();
  const rows: Array<{ ts: number; verdict: string; sha: string; counts: ReviewCounts | null; incremental: boolean }> = [];
  for (const d of [...new Set([wt.commonDir, wt.gitDir].filter(Boolean))]) {
    let raw = ""; try { raw = fs.readFileSync(path.join(d, "paseo-reviews.jsonl"), "utf8"); } catch { continue; }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let rec: { ts?: number; mode?: string; branch?: string; verdict?: string; sha?: string; reviewer?: string; counts?: unknown; incremental?: boolean };
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.mode !== mode || (rec.branch || "detached") !== target) continue;
      const key = `${rec.ts || 0}:${rec.verdict}:${rec.sha || ""}:${rec.reviewer || ""}`;
      if (seen.has(key)) continue; seen.add(key);
      rows.push({ ts: Number(rec.ts) || 0, verdict: String(rec.verdict || "").toUpperCase(), sha: String(rec.sha || "").trim(), counts: normalizeReviewCounts(rec.counts), incremental: rec.incremental === true });
    }
  }
  return rows.sort((a, b) => a.ts - b.ts);
}
export function getActiveBlockedReviewState(wt: WorktreeInspection, mode = "tier2"): ActiveBlockedReviewState {
  let blocked = 0; let shas = new Set<string>(); let blockedCounts: Array<ReviewCounts | null> = [];
  for (const r of readReviewRows(wt, mode)) {
    if (r.verdict === "PASS" || r.verdict === "HUMAN_ACCEPT") { blocked = 0; shas = new Set(); blockedCounts = []; }
    else if (r.verdict === "BLOCKED") { blocked += 1; if (r.sha) shas.add(r.sha.toLowerCase()); blockedCounts.push(r.counts); }
  }
  const converging = isConvergingBlockedCounts(blockedCounts);
  return { count: blocked, shas, blockedCounts, converging, effectiveMax: converging ? REVIEW_BUDGET_CONVERGED_HARD_CAP : REVIEW_BUDGET_BLOCKED_MAX };
}
export function isReviewSatisfiedAtSha(wt: WorktreeInspection, sha: string, mode = "tier2"): boolean {
  const t = sha.toLowerCase();
  return Boolean(t) && readReviewRows(wt, mode).some((r) => !r.incremental && (r.verdict === "PASS" || r.verdict === "HUMAN_ACCEPT") && Boolean(r.sha) && (r.sha.toLowerCase() === t || (r.sha.length >= 7 && t.startsWith(r.sha.toLowerCase()))));
}
export const listPassReviewShas = (wt: WorktreeInspection, mode = "tier2"): string[] => readReviewRows(wt, mode).filter((r) => r.verdict === "PASS" && r.sha).map((r) => r.sha);

export function readTasksSummary(wtRoot: string, changeName: string): { ready: string[]; unchecked: string[]; allChecked: boolean } | null {
  let raw = ""; try { raw = fs.readFileSync(path.join(wtRoot, "openspec", "changes", changeName, "tasks.md"), "utf8"); } catch { return null; }
  const tasks: Array<{ id: string; checked: boolean; deferred: boolean; dependsOn: string[] }> = [];
  let cur: (typeof tasks)[number] | null = null; let fence: string | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const fOpen = line.match(/^\s*(`{3,}|~{3,})/); if (fOpen) { fence = fence ? (fOpen[1][0] === fence ? null : fence) : fOpen[1][0]; continue; }
    if (fence) continue;
    if (/^#{1,3}\s/.test(line)) { if (cur) { tasks.push(cur); cur = null; } continue; }
    const m = line.match(/^\s*-\s*\[([ xX])\]\s*(.*)$/);
    if (m) { if (cur) tasks.push(cur); const b = m[2].trim(); const id = b.match(/\b(T-[A-Z0-9]+)\b/i); cur = { id: id ? id[1].toUpperCase() : `TASK-${tasks.length + 1}`, checked: m[1].toLowerCase() === "x", deferred: /\[deferred\]|\(deferred\)/i.test(b), dependsOn: [] }; continue; }
    if (!cur) continue;
    const dep = line.match(/^\s*(?:[-*]\s*)?Depends on\s*:\s*(.*)$/i);
    if (dep) cur.dependsOn = dep[1].split(",").map((s) => s.trim().toUpperCase()).filter((s) => s && !/^(?:NONE|-|—|N\/A)$/i.test(s));
    else if (/^\s*(?:[-*]\s*)?Deferred\s*:\s*(?:yes|true)/i.test(line)) cur.deferred = true;
  }
  if (cur) tasks.push(cur);
  if (!tasks.length) return null;
  const done = new Set(tasks.filter((t) => t.checked || t.deferred).map((t) => t.id));
  const open = tasks.filter((t) => !t.checked && !t.deferred);
  return { ready: open.filter((t) => t.dependsOn.every((d) => done.has(d))).map((t) => t.id), unchecked: open.map((t) => t.id), allChecked: open.length === 0 };
}
