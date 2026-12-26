# Baseline Facts

- Generated: 2026-12-26T01:08:44.413Z | Change: `w2-a4-chain-invariants` | Branch: `feat/w2-a4-chain-invariants` | HEAD: `5c21d2b16117` | Dirty: 0

## Existing Capabilities

Reused via `## ADDED Requirements` deltas so unmodified historical `SCEN-*` IDs are NOT pulled into changed-test closure checks:

- `paseo-scheduler-plane` (`openspec/specs/paseo-scheduler-plane/spec.md`)
- `harness-hardening` (`openspec/specs/harness-hardening/spec.md`)
- `intent-scoped-golden-path` (`openspec/specs/intent-scoped-golden-path/spec.md`)
- `harness-scorecard-and-principles` (`openspec/specs/harness-scorecard-and-principles/spec.md`)

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/policy.json:1-16`: canonical shared policy has no `readOnlyModeByProvider` mapping yet.
- `skills/paseo-pipeline/lib/hook-core.mjs:9-27`: `POLICY` fallback object mirrors `policy.json` keys and does not yet export `resolveReadOnlyModeForProvider`.
- `skills/paseo-pipeline/plugin/server/config.ts:1-12`: exports `SHARED_POLICY` and does not yet export `resolveReadOnlyModeForProvider`.
- `skills/paseo-pipeline/plugin/server/scheduler.ts:397-405`: `dispatchReadOnlyWorker` falls back to hardcoded `"read-only"` when `candidateMode` is neither `"plan"` nor `"read-only"`.
- `skills/paseo-pipeline/plugin/server/guards.ts:381-393`: `evaluateAgentCreateBefore` sets `readOnlyMode = STRICT_READ_ONLY_MODES.has(originalMode) ? originalModeId : "read-only"` during read-only failover regardless of target provider mode catalog.
- `skills/paseo-pipeline/hooks/tool-guard-hook.mjs:199-206`: `applyProviderCircuitBreaker` sets `nextSettings.modeId = 'read-only'` during read-only failover regardless of target provider mode catalog.
- `skills/paseo-pipeline/plugin/server/tools.ts:510-530`: single-`chanpin` dispatch text falls back to `"read-only"`, and batch `wave_dispatch` returns `{ ok: true, dispatchMode: "queued_dag" }` even when `dispatched.length === 0 && !queued.some((q) => q.status === "queued")` (total batch failure).
- `skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs:87-115`: `SCEN-P0-04` currently asserts `'read-only'` for `codex/new` failover (invalid on real Codex v0.22.4 mode catalog `["auto", "auto-review", "full-access"]`).
- `skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs:211-258`: `handlePrePush` evaluates the entire `remoteSha..localSha` push as a single range without segmenting multi-Change pushes into contiguous per-Change ranges.
- `skills/paseo-pipeline/tier2-verify.mjs:496-538`: `tier2-verify` JSON report and stdout output omit `proofOfWorkCommand` when `verdict === 'PASS' && !workingTreeMode && closureRequested`.
- Verified real Paseo provider mode catalogs on this host (`v0.22.4`):
  - `antigravity`: `["default", "accept-edits", "auto", "plan", "full-access"]` -> read-only = `"plan"` (no `"read-only"`).
  - `claude`: `["plan", "default", "acceptEdits", "auto", "bypassPermissions"]` -> read-only = `"plan"` (no `"read-only"`).
  - `codex`: `["auto", "auto-review", "full-access"]` -> safest non-full-access = `"auto"` (neither `"plan"` nor `"read-only"` exists).

## Affected Existing Tests

- `skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs` (`SCEN-P0-04` updated to expect `'auto'` on `codex/new` failover while keeping `antigravity` -> `'plan'` and `openai` -> `'plan'`).
- `skills/paseo-pipeline/test/chain-invariants.test.mjs` (new executable invariants suite for `SCEN-W2A4-01..06` and `INV-01..10`).

## Project Domain Constitution

- ADR-0015 zero-bloat pruning discipline: one schema (`paseo-tier2`), two hard hooks, lean telemetry, zero-friction Tier 2-Lite.
- ADR-0019 direct-worktree golden path: 1 Change = 1 `feat/*` worktree, enabling inner loop, strict `feat/* -> main` outer gate (`tier2-verify --closure`, live `risk-scan`, heterogeneous `anchasi`, human-only `HUMAN_ACCEPT`).
- Policy SSOT lives in `skills/paseo-pipeline/plugin/server/policy.json`, mirrored across `config.ts` and `lib/hook-core.mjs`.
