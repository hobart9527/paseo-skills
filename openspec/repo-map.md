# Living Repo Map

- Top-level directories: `docs`, `openspec`, `skills`
- Sampled files: 250

## Recent Churn Hotspots
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs` (5 recent touches)
- `skills/paseo-pipeline/lib/slice-dispatch.mjs` (4 recent touches)
- `skills/paseo-pipeline/plugin/server/tools.ts` (4 recent touches)
- `skills/paseo-pipeline/lib/review-record.mjs` (3 recent touches)
- `skills/paseo-pipeline/plugin/server/config.ts` (3 recent touches)
- `skills/paseo-pipeline/test/convergence.test.mjs` (3 recent touches)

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
### skills/paseo-pipeline/lib/openspec.mjs
```
export const OPENSPEC_MIN_VERSION = '2.4.1';
export function readChangeBinding(gitDir)
export function writeChangeBinding(gitDir, binding)
export function computeSpecHash(dir)
export function checkSpecIntegrity({ dir, binding = null, changeName = null } = {})
```
### skills/paseo-pipeline/lib/cli.mjs
```
export function argValue(args, name)
export function positionalArgs(args, valueFlags = [])
export function parseOptions(args, schema)
export const isMain = (metaUrl) => Boolean(process.argv[1]) && realPath(fileURLToPath(metaUrl)) === realPath(process.argv[1]);
export const emitOut = (json, payload, renderText) => (json ? console.log(JSON.stringify(payload, null, 2)) : renderText());
```
### skills/paseo-pipeline/plugin/server/state.ts
```
export type AgentAccess = "writer" | "reviewer" | "reader";
export type SliceStatus = "prepared" | "running" | "ready_to_land" | "landing" | "landed" | "failed" | "canceled";
export type ReviewStatus = "running" | "completed" | "failed" | "canceled";
export interface TrackedAgentRecord
export interface TrackedSliceRecord
```
### skills/paseo-pipeline/lib/harness-config.mjs
```
export const harnessConfigPath = (repoRoot) => (repoRoot ? path.join(repoRoot, '.paseo', 'harness.json') : null);
export function loadHarnessConfig(repoRoot)
export function matchHarnessDomains(config, changedFiles)
export function matchHarnessRiskPaths(config, relPath)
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
export async function landSlice({ branch, base = null, verify = [], autoVerify = true, autoReview = false, cleanup = false, cleanupSlice ...
```
### skills/paseo-pipeline/lib/verify-runner.mjs
```
export function proveVerifyCommand(raw)
export const isBroadVerifyCommand = (command) => BROAD_VERIFY_RE.test(String(command || '').trim());
export const isStaticVerifyCommand = (command) => STATIC_VERIFY_RE.test(String(command || '').trim());
export function worktreeFingerprint(cwd, { ephemeralPaths = [] } = {})
export function runShell(command, { cwd = process.cwd(), timeout = 120_000, capture = true, streamToStdout = false, maxBytes = 1024 * 102...
```
### skills/paseo-pipeline/lib/bash-guard.mjs
```
export function stripHeredocBodies(cmd)
export function stripQuotedArgs(cmd)
export function extractRedirTargets(rawCommand)
export function assessBashWriteEscape(rawCommand, hookCwd)
export function assessSliceMergeBypass(command, hookCwd = null)
```
### skills/paseo-pipeline/lib/paseo.mjs
```
export const paseoHome = () => process.env.PASEO_HOME || path.join(os.homedir(), '.paseo');
export function loadProfiles({ configPath = null, home = null, strict = false } = {})
export const profilePair = (p) => (p?.provider && p?.model ? `${p.provider}/${p.model}` : null);
export function profileMatchTokens(profile, { strict = false } = {})
export function listPaseoWorkspaces({ timeout = 10_000 } = {})
```
