# Living Repo Map

- Top-level directories: `docs`, `openspec`, `skills`
- Sampled files: 250

## Recent Churn Hotspots
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs` (13 recent touches)
- `skills/paseo-pipeline/SKILL.md` (9 recent touches)
- `skills/paseo-pipeline/lib/slice-dispatch.mjs` (8 recent touches)
- `skills/paseo-pipeline/plugin/server/watchdog.ts` (8 recent touches)
- `skills/paseo-pipeline/plugin/server/tools.ts` (7 recent touches)
- `skills/paseo-pipeline/plugin/server/config.ts` (6 recent touches)

## Core Module Signatures
### skills/paseo-pipeline/lib/hook-core.mjs
```
export const TASK_BRANCH_RE = /^(?:task|slice)\/[^/]+/;
export const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调/i;
export const READ_ONLY_AGENT_TITLE_RE = /(?:^|\b)(?:review|tier2-review|r0|final|recon|audit|anchasi|chanpin)(?:\b|$)|审查|评审|复审|复核|签注|按察司|...
export const WRITE_AGENT_TITLE_RE = /(?:^|\b)(?:handoff|implement|fix|refactor|migrate|feat|patch|gongbu|gaogong|jiangzuo|hanlin|ceshi)(?...
export const REVIEW_TITLE_RE = /(?:review|audit|tier2|r0|final|anchasi|审查|评审|复审|复核|签注|按察)/i;
```
### skills/paseo-pipeline/lib/git.mjs
```
export function runGit(cwd, args, { input, maxBuffer, encoding = 'utf8', env } = {})
export function gitMaybe(cwd, args)
export function listWorktrees(cwd)
export function listWorktreesMaybe(cwd) { try { return listWorktrees(cwd); } catch { return []; } }
export const worktreeForBranch = (cwd, branch) => listWorktreesMaybe(cwd).find((t) => t.branch === branch)?.path ?? null;
```
### skills/paseo-pipeline/lib/paths.mjs
```
export const DEFAULT_LIMIT = 3;
export const FIXTURE_DIR = /(?:^|\/)(?:fixtures?|testdata|__snapshots__)(?:\/|$)/i;
export function scopeKey(rel)
export function isTestPath(file)
export function isDocPath(file)
```
### skills/paseo-pipeline/lib/cli.mjs
```
export function argValue(args, name)
export function positionalArgs(args, valueFlags = [])
export function parseOptions(args, schema)
export const isMain = (metaUrl) => Boolean(process.argv[1]) && realPath(fileURLToPath(metaUrl)) === realPath(process.argv[1]);
export const emitOut = (json, payload, renderText) => (json ? console.log(JSON.stringify(payload, null, 2)) : renderText());
```
### skills/paseo-pipeline/lib/openspec.mjs
```
export const OPENSPEC_MIN_VERSION = '2.4.1';
export function readChangeBinding(gitDir)
export function writeChangeBinding(gitDir, binding)
export function clearChangeBinding(gitDir)
export function findOpenSpecChange({ cwd, root = null, base = null, change = null } = {})
```
### skills/paseo-pipeline/plugin/server/state.ts
```
export type AgentAccess = "writer" | "reviewer" | "reader";
export type SliceStatus = "prepared" | "running" | "ready_to_land" | "landing" | "landed" | "failed" | "canceled";
export interface TrackedAgentRecord
export interface TrackedSliceRecord
export class ControlStateStore
```
### skills/paseo-pipeline/lib/harness-config.mjs
```
export const harnessConfigPath = (repoRoot) => (repoRoot ? path.join(repoRoot, '.paseo', 'harness.json') : null);
export function loadHarnessConfig(repoRoot)
export function matchHarnessDomains(config, changedFiles)
export function matchHarnessRiskPaths(config, relPath)
```
### skills/paseo-pipeline/plugin/server/config.ts
```
export class PolicyError extends Error
export interface ProfileEntry
export interface ProviderHealthEntry
export interface TaskGuardData
export interface WorktreeInspection
```
### skills/paseo-pipeline/lib/roles.mjs
```
export const ROLES = JSON.parse(
export const ROLE_NAMES = Object.keys(ROLES);
export const IMPLEMENTER_ROLES = ROLE_NAMES.filter((id) => ROLES[id].isImplementer);
export const WRITER_ROLES = new Set(ROLE_NAMES.filter((id) => ROLES[id].isWriter));
export const profileIdOf = (role) => `agent_profile_${role}`;
```
### skills/paseo-pipeline/lib/slice-dispatch.mjs
```
export async function landSlice({ branch, base = null, verify = [], autoVerify = true, autoReview = false, cleanup = false, noArchive = f...
```
### skills/paseo-pipeline/plugin/server/merge-train.ts
```
export async function computeWaveNextCue(repoRoot: string, baseBranch: string | undefined): Promise<string>
export interface MergeTrainJob
export interface MergeTrainResult
export async function notifyParentQueued(paseo: PaseoApi, parentAgentId: string | null | undefined, message: string): Promise<void>
export class MergeTrain
```
### skills/paseo-pipeline/lib/verify-runner.mjs
```
export function proveVerifyCommand(raw)
export const isBroadVerifyCommand = (command) => BROAD_VERIFY_RE.test(String(command || '').trim());
export function worktreeFingerprint(cwd, { ephemeralPaths = [] } = {})
export function runShell(command, { cwd = process.cwd(), timeout = 120_000, capture = true, streamToStdout = false, maxBytes = 1024 * 102...
export function parseTestOutput(output)
```
