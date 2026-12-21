import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import roleRegistry from "./roles.json";

export class PolicyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "PolicyError";
    this.code = code;
  }
}

export interface ProfileEntry {
  id?: string;
  name?: string;
  provider?: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  features?: Record<string, unknown>;
  providerOptions?: Record<string, unknown>;
}

export interface ProviderHealthEntry {
  cooldownUntil: number;
  reason?: string;
  updatedAt?: number;
}

export interface TaskGuardData {
  taskId?: string;
  role?: string;
  change?: string;
  readOnly?: boolean;
  reviewBranch?: string;
  reviewSha?: string;
  extraRound?: boolean;
  scopes?: string[];
  readScopes?: string[];
  immutablePaths?: string[];
  sharedWorktree?: boolean;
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

function leasePatternMatches(pat: string, target: string): boolean {
  const esc = pat.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, "[^/]*").replace(/\u0000/g, ".*");
  return new RegExp(`^${esc}(?:/.*)?$`).test(target);
}

export function leaseScopesOverlap(a: readonly string[], b: readonly string[]): string[] {
  const hits: string[] = [];
  for (const x of a) {
    for (const y of b) {
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) { hits.push(`${x}<->${y}`); continue; }
      const xGlob = x.includes("*");
      const yGlob = y.includes("*");
      if ((xGlob && !yGlob && leasePatternMatches(x, y)) || (yGlob && !xGlob && leasePatternMatches(y, x))) {
        hits.push(`${x}<->${y}`);
      } else if (xGlob && yGlob) {
        const xPre = x.split("*")[0];
        const yPre = y.split("*")[0];
        if (xPre.startsWith(yPre) || yPre.startsWith(xPre)) hits.push(`${x}<->${y}`);
      }
    }
  }
  return hits;
}

export interface WorktreeInspection {
  wtRoot: string;
  gitDir: string;
  commonDir: string;
  isLinked: boolean;
  primaryRoot: string;
  branch: string | null;
}

export const TASK_BRANCH_RE = /^(?:task|slice)\/[^/]+/i;
export const REVIEW_TITLE_RE = /(?:review(?:er)?|audit|tier2-review|r0|final|anchasi|审查|评审|复审|复核|签注|按察)/i;
export const READ_ONLY_TITLE_RE = /\b(?:recon|read-?only|explore|research|chanpin|investigat|diagnos)\b|只读|调研|勘探|排查|产品|中书/i;
export const WRITE_TITLE_RE = /\b(?:handoff|implement|fix|refactor|migrate|feat|patch|repair|slice|gongbu|gaogong|jiangzuo|hanlin|ceshi)\b|修复|实现|重构|开发|切片|工部|高工|将作|翰林|测试/i;
export const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调|编排/i;

export const PROVIDER_FAULT_RE =
  /(?:unexpected status\s+(?:429|50[234])|503\s+Service\s+Unavailable|429\s+Too\s+Many\s+Requests|Individual\s+quota\s+reached|quota\s+(?:reached|exceeded)|rate[_\s-]?limit(?:ed)?|overloaded_error|ECONNRESET|service\s+unavailable)/i;
export const QUOTA_FAULT_RE = /(?:Individual\s+quota\s+reached|quota\s+(?:reached|exceeded))/i;

type RoleRegistryEntry = { kind?: string; isWriter?: boolean; isImplementer?: boolean; fallbacks?: readonly string[] };
export const ROLE_META: Record<string, { profileId: string; isWriter: boolean; fallback: readonly string[] }> =
  Object.fromEntries(
    Object.entries(roleRegistry as Record<string, RoleRegistryEntry>).map(([role, meta]) => [
      role,
      { profileId: `agent_profile_${role}`, isWriter: Boolean(meta.isWriter), fallback: meta.fallbacks ?? [] },
    ]),
  );

export function paseoHome(): string {
  return process.env.PASEO_HOME || path.join(os.homedir(), ".paseo");
}

export function isPluginBypassed(): boolean {
  const envVal = String(process.env.PIPELINE_PLUGIN_BYPASS ?? "").trim().toLowerCase();
  if (envVal === "1" || envVal === "true" || envVal === "yes") return true;
  try {
    return fs.existsSync(path.join(paseoHome(), "pipeline-plugin.disabled"));
  } catch {
    return false;
  }
}

export function maxConcurrentWriters(): number {
  const n = Number(process.env.PIPELINE_MAX_CONCURRENT_WRITERS ?? 3);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 3;
}

export function reviewStallMs(): number {
  const n = Number(process.env.PIPELINE_REVIEW_STALL_MS ?? 4 * 60_000);
  return Number.isFinite(n) && n >= 10_000 ? Math.floor(n) : 4 * 60_000;
}

export function writerStallMs(): number {
  const n = Number(process.env.PIPELINE_WRITER_STALL_MS ?? 10 * 60_000);
  return Number.isFinite(n) && n >= 10_000 ? Math.floor(n) : 10 * 60_000;
}

let cachedPipelineHome: string | null = null;
export function resolvePipelineHome(): string {
  // A linked checkout can be newer than the CLI exported by the login shell.
  const config = readJsonObject<{ plugins?: Record<string, { path?: string }> }>(path.join(paseoHome(), "config.json"));
  const installed = config?.plugins?.["paseo-pipeline-control"]?.path;
  if (typeof installed === "string" && path.isAbsolute(installed) && path.basename(installed) === "plugin") {
    const sibling = path.dirname(realOr(installed));
    if (fs.existsSync(path.join(sibling, "pipeline-run.mjs"))) return sibling;
  }
  if (process.env.PIPELINE_HOME && fs.existsSync(path.join(process.env.PIPELINE_HOME, "pipeline-run.mjs"))) {
    return process.env.PIPELINE_HOME;
  }
  if (cachedPipelineHome && fs.existsSync(path.join(cachedPipelineHome, "pipeline-run.mjs"))) {
    return cachedPipelineHome;
  }
  const candidates: string[] = [];
  try {
    const zshenv = fs.readFileSync(path.join(os.homedir(), ".zshenv"), "utf8");
    const m = zshenv.match(/export\s+PIPELINE_HOME=["']?([^"'\n]+)["']?/);
    if (m?.[1]) candidates.push(m[1].trim());
  } catch {}
  candidates.push(path.join(os.homedir(), "Codex", "paseo-skills", "skills", "paseo-pipeline"));
  for (const c of candidates) {
    if (c && fs.existsSync(path.join(c, "pipeline-run.mjs"))) {
      cachedPipelineHome = c;
      return c;
    }
  }
  return candidates[0] || path.join(os.homedir(), "Codex", "paseo-skills", "skills", "paseo-pipeline");
}

export function realOr(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function readJsonObject<T = Record<string, unknown>>(file: string): T | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as T) : null;
  } catch {
    return null;
  }
}

const TELEMETRY_MAX_BYTES = 5 * 1024 * 1024;

export function emitTelemetry(record: Record<string, unknown>): void {
  try {
    const flag = String(process.env.PIPELINE_TELEMETRY ?? "").trim().toLowerCase();
    if (flag === "0" || flag === "off" || flag === "false") return;
    if (!process.env.PIPELINE_TELEMETRY_FILE && process.env.NODE_TEST_CONTEXT) return;
    const file = process.env.PIPELINE_TELEMETRY_FILE || path.join(paseoHome(), "harness-metrics.jsonl");
    const { cwd, ...rest } = record;
    let repo = typeof rest.repo === "string" ? rest.repo : "";
    if (!repo && typeof cwd === "string" && cwd) {
      const wt = inspectWorktreeFast(cwd);
      repo = path.basename(wt ? wt.primaryRoot : cwd);
    }
    const payload = { ts: Date.now(), source: "paseo-plugin", ...rest, ...(repo ? { repo } : {}) };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try { if (fs.statSync(file).size >= TELEMETRY_MAX_BYTES) fs.renameSync(file, `${file}.1`); } catch {}
    fs.appendFileSync(file, `${JSON.stringify(payload)}\n`, "utf8");
  } catch {}
}

let profileCache: { file: string; mtimeMs: number; profiles: ProfileEntry[] } | null = null;
export function loadProfiles(home = paseoHome()): ProfileEntry[] {
  const file = path.join(home, "config.json");
  try {
    const mtimeMs = fs.statSync(file).mtimeMs;
    if (profileCache && profileCache.file === file && profileCache.mtimeMs === mtimeMs) {
      return profileCache.profiles;
    }
    const raw = readJsonObject<{ daemon?: { agentProfiles?: unknown } }>(file);
    const list = Array.isArray(raw?.daemon?.agentProfiles) ? (raw.daemon.agentProfiles as ProfileEntry[]) : [];
    profileCache = { file, mtimeMs, profiles: list };
    return list;
  } catch {
    return [];
  }
}

export function profilePair(p: ProfileEntry | null | undefined): string | null {
  return p?.provider && p?.model ? `${p.provider}/${p.model}` : null;
}

export function resolveProviderPair(
  provider: string | null | undefined,
  model?: string | null,
  role?: string | null,
  home = paseoHome(),
): string | null {
  const prov = typeof provider === "string" ? provider.trim() : "";
  const mod = typeof model === "string" ? model.trim() : "";
  if (prov && mod) return `${prov}/${mod}`;
  if (prov.includes("/")) return prov;
  if (role) {
    const prof = resolveProfileForRole(role, home);
    if (prof && (!prov || prof.provider === prov)) {
      const pair = profilePair(prof);
      if (pair) return pair;
    }
  }
  if (prov) {
    const matching = loadProfiles(home).filter((p) => p.provider === prov && Boolean(profilePair(p)));
    if (matching.length === 1) return profilePair(matching[0]);
  }
  return prov || null;
}

export function resolveProfileForRole(roleQuery: string, home = paseoHome()): ProfileEntry | null {
  const key = String(roleQuery || "").trim().toLowerCase();
  if (!key) return null;
  const mappedId = (ROLE_META[key]?.profileId || `agent_profile_${key}`).toLowerCase();
  return (
    loadProfiles(home).find((p) => {
      const pid = String(p.id || "").trim().toLowerCase();
      const pname = String(p.name || "").trim().toLowerCase();
      return Boolean(profilePair(p)) && (pid === mappedId || pid === `agent_profile_${key}` || pname.startsWith(key));
    }) || null
  );
}

export function roleForProfile(p: ProfileEntry | null | undefined): string | null {
  if (!p) return null;
  const pid = String(p.id || "").trim().toLowerCase();
  for (const [role, meta] of Object.entries(ROLE_META)) {
    if (meta.profileId === pid) return role;
  }
  return pid.startsWith("agent_profile_") ? pid.slice(14) : null;
}

export function providerHealthPath(home = paseoHome()): string {
  return process.env.PIPELINE_PROVIDER_HEALTH_FILE || path.join(home, "provider-health.json");
}

export function readProviderHealth(home = paseoHome()): Record<string, ProviderHealthEntry> {
  return readJsonObject<Record<string, ProviderHealthEntry>>(providerHealthPath(home)) || {};
}

export function isProviderCoolingDown(pair: string | null | undefined, home = paseoHome(), now = Date.now()): boolean {
  if (!pair) return false;
  const health = readProviderHealth(home);
  const keys = [pair, ...(pair.includes("/") ? [pair.split("/")[0]] : [])].filter(Boolean);
  return keys.some((k) => {
    const rec = health[k];
    return Boolean(rec && typeof rec.cooldownUntil === "number" && rec.cooldownUntil > now);
  });
}

export function markProviderUnhealthy(
  pair: string,
  { reason = "", cooldownMs, home = paseoHome(), now = Date.now() }: { reason?: string; cooldownMs?: number; home?: string; now?: number } = {},
): ProviderHealthEntry | null {
  if (!pair) return null;
  const ms = cooldownMs ?? (QUOTA_FAULT_RE.test(reason) ? 30 * 60_000 : 5 * 60_000);
  const file = providerHealthPath(home);
  const current = readProviderHealth(home);
  const nextEntry: ProviderHealthEntry = {
    cooldownUntil: Math.max(current[pair]?.cooldownUntil ?? 0, now + ms),
    reason: reason.slice(0, 160),
    updatedAt: now,
  };
  current[pair] = nextEntry;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(current, null, 2)}\n`, "utf8");
    fs.renameSync(tmp, file);
  } catch {}
  return nextEntry;
}

export function resolveHealthyFallback(
  roleName: string,
  excludePair: string | readonly string[],
  home = paseoHome(),
  now = Date.now(),
): { provider: string; model: string; pair: string; profile: ProfileEntry | null; roleUsed: string } | null {
  const excluded = new Set(
    (typeof excludePair === "string" ? [excludePair] : excludePair).filter((p): p is string => Boolean(p)),
  );
  const chain = ROLE_META[roleName]?.fallback ?? [];
  for (const target of chain) {
    if (target.includes("/")) {
      const [prov, ...rest] = target.split("/");
      const model = rest.join("/");
      const prof = loadProfiles(home).find((p) => profilePair(p) === target) || null;
      if (!excluded.has(target) && !isProviderCoolingDown(target, home, now)) {
        return { provider: prov, model, pair: target, profile: prof, roleUsed: target };
      }
      continue;
    }
    const prof = resolveProfileForRole(target, home);
    const pair = profilePair(prof);
    if (prof && pair && !excluded.has(pair) && !isProviderCoolingDown(pair, home, now)) {
      return { provider: prof.provider!, model: prof.model!, pair, profile: prof, roleUsed: target };
    }
  }
  return null;
}

export function inspectWorktreeFast(targetPath: string): WorktreeInspection | null {
  if (!targetPath) return null;
  let dir = realOr(targetPath);
  try {
    if (fs.existsSync(dir) && fs.statSync(dir).isFile()) dir = path.dirname(dir);
  } catch {}
  for (;;) {
    const dotGit = path.join(dir, ".git");
    if (fs.existsSync(dotGit)) {
      try {
        const st = fs.statSync(dotGit);
        let gitDir = dotGit;
        let isLinked = false;
        if (st.isFile()) {
          const line = fs.readFileSync(dotGit, "utf8").trim();
          const m = line.match(/^gitdir:\s*(.+)$/i);
          if (!m) return null;
          gitDir = path.isAbsolute(m[1].trim()) ? m[1].trim() : path.resolve(dir, m[1].trim());
          isLinked = true;
        }
        let commonDir = gitDir;
        if (isLinked) {
          const cdFile = path.join(gitDir, "commondir");
          if (fs.existsSync(cdFile)) {
            const relCd = fs.readFileSync(cdFile, "utf8").trim();
            commonDir = path.isAbsolute(relCd) ? relCd : path.resolve(gitDir, relCd);
          } else {
            commonDir = path.dirname(path.dirname(gitDir));
          }
        }
        const primaryRoot = path.basename(commonDir) === ".git" ? path.dirname(commonDir) : dir;
        let branch: string | null = null;
        try {
          const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
          const bm = head.match(/^ref:\s*refs\/heads\/(.+)$/);
          if (bm) branch = bm[1].trim();
        } catch {}
        return { wtRoot: realOr(dir), gitDir: realOr(gitDir), commonDir: realOr(commonDir), isLinked, primaryRoot: realOr(primaryRoot), branch };
      } catch {
        return null;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readTaskGuard(gitDir: string | null | undefined): TaskGuardData | null {
  if (!gitDir) return null;
  return readJsonObject<TaskGuardData>(path.join(gitDir, "paseo-task-guard.json"));
}

export function readBoundChange(gitDir: string | null | undefined): {
  mode: "openspec" | "none";
  change: string | null;
  reason: string;
  specFrozen?: boolean;
  strictTdd?: boolean;
  amendmentCount?: number;
  immutableTests?: string[];
} | null {
  if (!gitDir) return null;
  const parsed = readJsonObject<Record<string, unknown>>(path.join(gitDir, "paseo-change-binding.json"));
  if (!parsed) return null;
  if (parsed.mode === "none") return { mode: "none", change: null, reason: String(parsed.reason || "") };
  if (parsed.mode === "openspec" && typeof parsed.change === "string" && parsed.change.trim()) {
    const specFrozen = typeof parsed.specHash === "string" && parsed.specHash.trim().length > 0;
    const strictTdd = parsed.strictTdd === true;
    const amendmentCount = typeof parsed.amendmentCount === "number" && parsed.amendmentCount > 0 ? parsed.amendmentCount : 0;
    const immutableTests = Array.isArray(parsed.immutableTests)
      ? parsed.immutableTests.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
      : [];
    return { mode: "openspec", change: parsed.change.trim(), reason: "", specFrozen, strictTdd, ...(amendmentCount ? { amendmentCount } : {}), immutableTests };
  }
  return null;
}

export function getActiveBlockedReviewState(wt: WorktreeInspection, mode = "tier2"): { count: number; shas: Set<string> } {
  const dirs = [...new Set([wt.commonDir, wt.gitDir].filter(Boolean))];
  const seen = new Set<string>();
  const rows: Array<{ ts: number; verdict: string; sha: string }> = [];
  const targetBranch = wt.branch || "detached";
  for (const d of dirs) {
    const file = path.join(d, "paseo-reviews.jsonl");
    if (!fs.existsSync(file)) continue;
    let raw = "";
    try { raw = fs.readFileSync(file, "utf8"); } catch { continue; }
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      let rec: { mode?: string; branch?: string; verdict?: string; sha?: string; reviewer?: string; ts?: number };
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.mode !== mode) continue;
      if ((rec.branch || "detached") !== targetBranch) continue;
      const key = `${rec.ts || 0}:${rec.verdict}:${rec.sha || ""}:${rec.reviewer || ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({ ts: Number(rec.ts) || 0, verdict: String(rec.verdict || "").toUpperCase(), sha: String(rec.sha || "").toLowerCase() });
    }
  }
  rows.sort((a, b) => a.ts - b.ts);
  let blocked = 0;
  let shas = new Set<string>();
  for (const r of rows) {
    if (r.verdict === "PASS" || r.verdict === "HUMAN_ACCEPT") {
      blocked = 0;
      shas = new Set<string>();
    } else if (r.verdict === "BLOCKED") {
      blocked += 1;
      if (r.sha) shas.add(r.sha);
    }
  }
  return { count: blocked, shas };
}

export function countActiveBlockedReviews(wt: WorktreeInspection, mode = "tier2"): number {
  return getActiveBlockedReviewState(wt, mode).count;
}
