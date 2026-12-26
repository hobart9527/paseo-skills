# Tier 2 Tasks

## Design Seams
- **Reused owners:** `plugin/server/guards.ts` (permission classifier & role policy), `plugin/index.server.ts` (hook registration & deduped `handlePermissionRequest`), `plugin/server/watchdog.ts` (30s sweep calling `sweepReadOnlyPendingPermissions`), `lib/bash-guard.mjs` (`assessAiHumanAccept`, `assessSelfSignedReviewPass`, `splitSegments`, `tokenize`, `stripHeredocBodies`).
- **Shared interface / seam:** `isSafeReadOnlyShellCommand(command)`, `extractPermissionShellCommand(req)`, `evaluatePermissionBefore(req, role)` exported from `guards.ts`; `handlePermissionRequest(paseo, agentId, request, role, trigger)` injected from `index.server.ts` into `startWatchdog` / `sweepReadOnlyPendingPermissions` with bounded `requestId` dedupe.
- **Out of scope:** No new `.ts` files under `plugin/server/`, no `docs/ARCHITECTURE.md` edits, no downgrade of `antigravity` `plan` mode, no merge into `main`, no `git push`, no Paseo plugin reload or daemon restart.

## 1. Wave 1 — Disjoint Control Plane & Bash Guard Fix

- [x] 1.1 T-01 Add fail-closed read-only shell auto-approval hook and 30s watchdog sweep in plugin control plane
  - Wave: 1
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/plugin/server/watchdog.ts
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck
  - Scenarios: SCEN-RPA-01, SCEN-RPA-02

- [x] 1.2 T-02 Exempt read-only search/display commands from false-positive HUMAN_ACCEPT/PASS blocks in bash-guard
  - Wave: 1
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/lib/bash-guard.mjs
  - Verify with: node --test skills/paseo-pipeline/test/tool-guard-hook.test.mjs
  - Scenarios: SCEN-RPA-03, SCEN-RPA-04

## 2. Wave 2 — Verification Tests & Documentation Alignment

- [x] 2.1 T-03 Add SCEN-RPA-01..05 tests and align docs while preserving existing invariants
  - Wave: 2
  - Depends on: T-01, T-02
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/test/readonly-permission-autoapprove.test.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/architecture/harness-principles-and-north-star.md
  - Verify with: PIPELINE_TELEMETRY_FILE=/tmp/paseo-rpa-verify.jsonl node --test skills/paseo-pipeline/test/readonly-permission-autoapprove.test.mjs
  - Scenarios: SCEN-RPA-01, SCEN-RPA-02, SCEN-RPA-03, SCEN-RPA-04, SCEN-RPA-05
