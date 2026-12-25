# Baseline Facts

- Generated: 2026-12-25T02:53:23.166Z | Change: `harness-scorecard-and-principles` | Branch: `feat/harness-scorecard-and-principles` | HEAD: `8caae888e4fb` | Dirty: 0

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `harness-hardening` (openspec/specs/harness-hardening/spec.md): Harden the Paseo micro-slice golden path, control-plane deadlocks, telemetry isolation, and pruning.
- `sdd-contract-ladder` (openspec/specs/sdd-contract-ladder/spec.md): Progressive Tier 2 SDD Contract Ladder (`Tier 2-Lite` / `Tier 2-Spec`) and Enabling Harness loop.
- All other IDs: `intent-scoped-golden-path`, `living-spec-constitution`, `paseo-scheduler-plane`, `sdd-contract-enforcement`, `sdd-gate-state-closure`, `sdd-separation-of-powers`

## Verified Code Facts

- `skills/paseo-pipeline/pipeline-run.mjs:7` defines `USAGE` and `skills/paseo-pipeline/pipeline-run.mjs:33` defines `DIRECT` dispatch map; neither contains `scorecard` or `proof-of-work`.
- `skills/paseo-pipeline/lib/hook-core.mjs:464` exports `isTempOrFixturePath`, `skills/paseo-pipeline/lib/hook-core.mjs:473` exports `shouldDropProductionTelemetry`, and `skills/paseo-pipeline/lib/hook-core.mjs:81` exports `readJsonObject`.
- `skills/paseo-pipeline/lib/git.mjs:76` exports `repoTopLevel`, `gitDirOf` (`:73`), `commonGitDir` (`:74`), `defaultBranchOf` (`:96`), `resolveCommit` (`:91`), `porcelainRaw` (`:130`), and `parseNameStatusZ` (`:132`).
- `skills/paseo-pipeline/lib/openspec.mjs:22` exports `readChangeBinding`, `findOpenSpecChange` (`:342`), `parseTier2Tasks` (`:428`), `scanScenarios` (`:423`), `checkSpecClosure` (`:970`), and `readProposalAmendments` (`:151`).
- `skills/paseo-pipeline/lib/review-record.mjs:76` exports `readReviewLedger` and `findReviewSignoff` (`:426`); `skills/paseo-pipeline/lib/risk-scan.mjs:184` exports `scanRepo`.
- `skills/paseo-pipeline/tier2-verify.mjs:342` writes `paseo-tier2-verify.json` (and `paseo-tier2-verify-incremental.json` for incremental rounds); `skills/paseo-pipeline/tier2-verify.mjs:550` emits `tier2_verify` telemetry.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:648` emits `change_turn_audit`; `skills/paseo-pipeline/plugin/server/tools.ts:378` emits `change_start`; `skills/paseo-pipeline/plugin/server/scheduler.ts:346` and `:403` emit lease/reader dispatch telemetry.
- `docs/ARCHITECTURE.md:3` (dated 2026-12-22) links ADR-0015 through ADR-0020 and omits ADR-0021 and `docs/architecture/harness-principles-and-north-star.md`.
- `skills/paseo-pipeline/SKILL.md:35` Tools table omits `scorecard` and `proof-of-work`.

## Affected Existing Tests

- `skills/paseo-pipeline/test/run-all.sh` runs all `test/*.test.mjs` with isolated `PIPELINE_TELEMETRY_FILE`.
- Existing tests remain untouched; new isolated test file `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs` covers all `SCEN-HSP-*` scenarios.

## Project Domain Constitution

context:
  paseo-skills domain constitution (permanent ADRs).
  ADR-0015 zero-bloat pruning discipline: one schema (paseo-tier2), two hard hooks, lean telemetry, zero-friction Tier 2-Lite.
  ADR-0019 direct-worktree golden path: 1 Change = 1 feat/* worktree by default, enabling inner loop, strict feat->main outer gate.
  ADR-0021 native scheduling plane, convergent review loop, hard telemetry isolation, One-In-One-Out pruning.
