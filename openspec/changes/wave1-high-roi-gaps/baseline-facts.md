# Baseline Facts

- Generated: 2026-12-25 | Change: `wave1-high-roi-gaps` | Branch: `feat/wave1-high-roi-gaps` | Base: `main` @ `084e593`

## Verified Code Facts

- `docs/tier2-reviewer-brief.md:21` defines `## Review Craft & Scope` and `docs/tier2-reviewer-brief.md:38` defines `## Output` (lines 1–3 exact format: verdict, advisory disclaimer, `Counts: P0=<n> P1=<n> P2=<n>`), without explicit Stage 1 / Stage 2 separated review headings.
- `skills/paseo-pipeline/brief.mjs:159` appends `## Recheck Delta Scope` for `tier2-review` delta rechecks; `skills/paseo-pipeline/brief.mjs:192` appends `## Spec Contract & Scenarios`.
- `skills/paseo-pipeline/lib/openspec.mjs:561` exports `checkContractStructure`, which checks SCEN traceability, `baseline-facts.md`, `Write scope` anti-patterns, `## Design Seams`, and UI acceptance, without checks for unresolved template placeholders, broken local Markdown links, or test telemetry isolation.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:157` exports `parseReviewVerdictText` and `skills/paseo-pipeline/plugin/server/watchdog.ts:251` exports `parseReviewFindingsText` (resets heading severity on any markdown heading without `P0`/`P1`/`P2`, and matches inline `P0`/`P1`/`P2` lines).
- `skills/paseo-pipeline/plugin/server/watchdog.ts:293` defines `finishReview` (emits `review_completed` at line 308 without `agentId`, `turnDurationMs`, or `usage`).
- `skills/paseo-pipeline/plugin/server/watchdog.ts:397` defines `auditLeaseTurn` (emits `lease_diff_violation` on escape, no `lease_turn_completed` telemetry event).
- `skills/paseo-pipeline/plugin/server/watchdog.ts:562` defines `auditMainSessionTurn` (emits `change_turn_audit` at line 649 without `agentId`, `turnDurationMs`, or `usage`).
- `skills/paseo-pipeline/lib/scorecard.mjs:154` exports `buildScorecard`, currently returning `d5.tokenCostPerChange: null` and `UNVERIFIED (pending Wave 1 instrumentation)` without reading `usage` or `turnDurationMs`.
- `skills/paseo-pipeline/lib/proof-of-work.mjs:148` defines `readBranchTelemetrySummary`, currently counting only `turns`, `delegatedTurns`, `waveDispatches`, and `queuedDispatches`.
- `docs/architecture/harness-principles-and-north-star.md:26` marks D5 `tokenCostPerChange` as `[PLANNED — Wave 1]`; line 44 summarizes Wave 1 roadmap.

## Affected Existing Tests

- `skills/paseo-pipeline/test/brief.test.mjs`
- `skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs`
- `skills/paseo-pipeline/test/golden-path-scheduler.test.mjs`
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs`
- `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs`
