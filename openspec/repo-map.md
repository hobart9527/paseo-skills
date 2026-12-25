# Living Repo Map

- Top-level directories: `docs`, `openspec`, `skills`
- Sampled files: 250

## Recent Churn Hotspots
- `skills/paseo-pipeline/lib/merge-ops.mjs` (8 recent touches)
- `skills/paseo-pipeline/plugin/server/tools.ts` (8 recent touches)
- `skills/paseo-pipeline/lib/review-record.mjs` (7 recent touches)
- `skills/paseo-pipeline/plugin/server/watchdog.ts` (7 recent touches)
- `skills/paseo-pipeline/test/merge-ergonomics.test.mjs` (7 recent touches)
- `skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs` (6 recent touches)

## Core Module Signatures
### skills/paseo-pipeline/lib/hook-core.mjs
```
export const SHARED_POLICY = POLICY;
export const TASK_BRANCH_RE = new RegExp(POLICY.taskBranchPattern, 'i');
export const AGENT_GUARDS_DIR = POLICY.agentGuardsDir || 'paseo-task-guards';
export const ORCHESTRATOR_TITLE_RE = /\b(?:shangshu|orchestrator|coordinator)\b|尚书|协调|编排/i;
export const READ_ONLY_AGENT_TITLE_RE = /(?:^|\b)(?:review|tier2-review|r0|final|recon|audit|anchasi|chanpin)(?:\b|$)|审查|评审|复审|复核|签注|按察司|...
```
### skills/paseo-pipeline/lib/git.mjs
```
export function runGit(cwd, args, { input, maxBuffer, encoding = 'utf8', env } = {})
export function gitMaybe(cwd, args)
export function listWorktrees(cwd)
export function listWorktreesMaybe(cwd) { try { return listWorktrees(cwd); } catch { return []; } }
export const worktreeForBranch = (cwd, branch) => listWorktreesMaybe(cwd).find((t) => t.branch === branch)?.path ?? null;
```
### skills/paseo-pipeline/lib/openspec.mjs
```
export const OPENSPEC_MIN_VERSION = '2.4.1';
export function readChangeBinding(gitDir)
export function writeChangeBinding(gitDir, binding, { allowInternal = false } = {})
export function computeSpecHash(dir, { includeTasks = false } = {})
export function checkSpecIntegrity({ dir, binding = null, changeName = null } = {})
```
### skills/paseo-pipeline/lib/paths.mjs
```
export const DEFAULT_LIMIT = 3;
export const FIXTURE_DIR = /(?:^|\/)(?:fixtures?|testdata|__snapshots__)(?:\/|$)/i;
export function scopeKey(rel)
export function isTestPath(file)
export function isDocPath(file)
```
### skills/paseo-pipeline/lib/review-record.mjs
```
export const REVIEW_MODES = ['tier2', 'tier1'];
export const REVIEW_VERDICTS = ['PASS', 'BLOCKED', 'INCOMPLETE', 'HUMAN_ACCEPT'];
export const REVIEW_BUDGET_BLOCKED_MAX = Number(SHARED_POLICY.reviewBudgetBlockedMax) || 2;
export const REVIEW_BUDGET_CONVERGED_HARD_CAP = Math.max(REVIEW_BUDGET_BLOCKED_MAX, Number(SHARED_POLICY.reviewBudgetConvergedHardCap) ||...
export function normalizeReviewCounts(raw)
```
### skills/paseo-pipeline/lib/risk-scan.mjs
```
export const RISK_CLASSES = ['auth', 'concurrency', 'persistence', 'money', 'external-write'];
export const isTestFile = isTestPath;
export function parseUnifiedDiff(diffText)
export function scanChanges({ entries = [], diffText = '', untrackedContents = new Map(), harnessConfig = null } = {})
export function scanRepo({ cwd = process.cwd(), base, head = null, workingTree = false, files = null, trackedOnly = false, binding } = {})
```
### skills/paseo-pipeline/lib/bash-guard.mjs
```
export function stripHeredocBodies(cmd)
export function stripQuotedArgs(cmd)
export function extractRedirTargets(rawCommand)
export function assessBashWriteEscape(rawCommand, hookCwd)
export function assessSliceMergeBypass(command, hookCwd = null)
```
### skills/paseo-pipeline/plugin/server/config.ts
```
export const SHARED_POLICY = sharedPolicy;
export const AGENT_GUARDS_DIR = sharedPolicy.agentGuardsDir || "paseo-task-guards";
export const REVIEW_BUDGET_BLOCKED_MAX = Number(sharedPolicy.reviewBudgetBlockedMax) || 2;
export const REVIEW_BUDGET_CONVERGED_HARD_CAP = Math.max(
export class PolicyError extends Error
```
### skills/paseo-pipeline/lib/verify-runner.mjs
```
export function proveVerifyCommand(raw)
export const isBroadVerifyCommand = (command) => BROAD_VERIFY_RE.test(String(command || '').trim());
export const isStaticVerifyCommand = (command) => STATIC_VERIFY_RE.test(String(command || '').trim());
export function worktreeFingerprint(cwd, { ephemeralPaths = [] } = {})
export const DEFAULT_MAX_RSS_MB = 4096;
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
export type LeaseStatus = "running" | "completed" | "violation" | "failed" | "canceled";
export interface TrackedLeaseRecord
```
### skills/paseo-pipeline/lib/harness-config.mjs
```
export const harnessConfigPath = (repoRoot) => (repoRoot ? path.join(repoRoot, '.paseo', 'harness.json') : null);
export function loadHarnessConfig(repoRoot)
export function matchHarnessDomains(config, changedFiles)
export function matchHarnessRiskPaths(config, relPath)
```
