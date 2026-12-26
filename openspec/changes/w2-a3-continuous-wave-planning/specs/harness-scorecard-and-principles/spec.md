## ADDED Requirements

### Requirement: Scorecard D2 Wave Concurrency Metrics and W2-A3 Doc Alignment
`scorecard` SHALL aggregate `wave_plan` telemetry into `d2.wavePlans` (honestly `null`/`UNVERIFIED` when empty, excluding `guidance_requested` from `total`), and `SKILL.md`, `plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` SHALL stay aligned with W2-A3.

#### Scenario: SCEN-W2A3-06 Scorecard aggregates D2 wavePlans concurrency and overload metrics honestly
- **WHEN** `buildScorecard` / `renderScorecardMarkdown` runs against telemetry containing `wave_plan` events (`verdict: "scheduled"` and `verdict: "guidance_requested"`), and separately with zero `wave_plan` events (`skills/paseo-pipeline/lib/scorecard.mjs:348,508`)
- **THEN** `guidance_requested` increments `overloadGuidedCount` only (without inflating `total`), `scheduled` increments `total` plus `multiTaskWaves`, `concurrentWaves`, and `singleWriterOverloadCount`, `parallelWaveRate` equals `pct(concurrentWaves, total)` (or `null` / `UNVERIFIED` when `total === 0`), and Markdown renders the `wave concurrency (parallel / overload)` row

#### Scenario: SCEN-W2A3-08 SKILL.md, OVERVIEW.md, and principles doc aligned with W2-A3
- **WHEN** `skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` are inspected
- **THEN** `SKILL.md` documents `change_start(..., continuous: true)`, `wave_dispatch` `yield_turn` + `singleWriterReason` + Wave DAG planning, and `detached: true, subscribe: true` for multi-round sub-orchestrators (plus checking `list_agent_subscriptions` on intermediate `idle`)
- **AND** `plugin/OVERVIEW.md` reflects `continuous`, `yield_turn`, `singleWriterReason`, `wave_plan`, `auto_ship_local_and_continue`, and tail-scoped `STOP_SIGNAL_RE` + uncommitted dirty edits; and `harness-principles-and-north-star.md` lists `parallelWaveRate` and `singleWriterOverloadCount` under D2 and notes the W2-A3 closure
