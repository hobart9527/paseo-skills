# wave1-high-roi-gaps Specification

## Purpose

Strengthen Wave 1 harness quality and observability by separating independent review into Spec/Contract compliance and Engineering/Safety quality stages, adding sub-500ms deterministic feedforward contract linters, and wiring real Paseo SDK `AgentUsage` telemetry end-to-end into `scorecard` and `proof-of-work`.

**Invariants & Non-Goals:**
- Review output lines 1–3 (`PASS|BLOCKED|INCOMPLETE`, exact advisory disclaimer, `Counts: P0=<n> P1=<n> P2=<n>`) and `Recheck Delta Scope` MUST remain unchanged and 100% compatible with existing parsers.
- Mechanical linters MUST be deterministic, zero external dependency, `<500ms`, ignore fenced code blocks, and produce zero false positives on existing repository specs.
- Telemetry reads MUST never throw, never double-count cumulative `AgentUsage` across turns of the same `(branch, agentId)`, and MUST honestly return `null` / `UNVERIFIED` when `usageSamples === 0`.
- D6 `humanReviewSec` and D8 Golden Eval remain `[PLANNED]`.

## Requirements

### Requirement: Two-Stage Separated Review Contract
The tier2 reviewer brief SHALL structure review into **Stage 1: Spec & Contract Compliance** and **Stage 2: Engineering Quality & 4 Safety Baselines** while preserving lines 1–3 output and `Recheck Delta Scope`. `parseReviewFindingsText` SHALL parse Two-Stage finding headers without splitting sub-bullets into empty-location findings. Detached snapshots SHALL be retained at R2 `budgetExhausted` until `hardCapReached` with TTL reaping, and warm-reuse fallback SHALL log `warmFallbackReason`.

#### Scenario: SCEN-W1-01 Two-stage reviewer brief and parser compatibility
- **WHEN** `brief.mjs tier2-review` renders a review prompt and a reviewer returns a report containing `## Stage 1: Spec & Contract Compliance` and `## Stage 2: Engineering Quality & 4 Safety Baselines` alongside either `### P1 Blockers` list items or inline `P1:` lines
- **THEN** the rendered prompt includes both Stage 1 (Requirement matrix `MET|NOT_MET|UNVERIFIABLE`, `SCEN-*` coverage, Oracle & Contract fidelity) and Stage 2 (4 Safety Baselines: Data/Money, Auth/Security, Main-path Crash, Concurrency/Idempotency), preserves lines 1–3 output format and `Recheck Delta Scope` on `--prev-sha` delta rechecks, and `parseReviewVerdictText` + `parseReviewFindingsText` extract exact verdict, counts, and structured findings
- **AND** existing verdict escalation (`PASS` with `P0>0`/`P1>0` escalated to `BLOCKED`) and fenced-code-block ignoring remain intact.

#### Scenario: SCEN-W2A1-07 Two-Stage findings parser avoids empty findings and sub-bullet fragmentation
- **WHEN** `parseReviewFindingsText` parses a Two-Stage Review report containing `#### Finding 1 (P1)` blocks with `触发` / `根因` / `错误结果` / `验证` sub-bullets and `file:line` references
- **THEN** each finding is extracted once with its real severity and first `file:line` location, and continuation sub-bullets are not emitted as separate findings with empty locations

#### Scenario: SCEN-W2A1-08 R2 budgetExhausted warm snapshot retention, TTL reaping, and fallback logging
- **WHEN** a review records R2 `BLOCKED` with `budgetExhausted: true` and `hardCapReached: false`, followed by user-authorized R3 `extraRound: true`, OR warm reuse throws, OR a retained snapshot ages past `PIPELINE_RETAINED_SNAPSHOT_TTL_MS`
- **THEN** R2 retains the detached snapshot & workspace for R3 warm reuse; R3 `hardCapReached` releases & archives it; warm-reuse failure logs an error and records `warmFallbackReason` in `slice_review` telemetry; and expired retained snapshots are reaped by the watchdog

### Requirement: Sub-500ms Feedforward Mechanical Linters
`checkContractStructure` in `skills/paseo-pipeline/lib/openspec.mjs` SHALL execute three zero-dependency deterministic checks for unresolved template placeholders, broken local relative Markdown links, and test telemetry isolation.

#### Scenario: SCEN-W1-02 Placeholder and broken doc link linters with zero false positives
- **WHEN** `checkContractStructure` inspects an OpenSpec change containing unresolved placeholders (e.g. `<R1..R5>`, `<SCEN-...>`, `<TODO>`, `<TBD>`, or bare `TODO:`/`TBD:`) on normative `WHEN`/`THEN` lines outside fenced code blocks, or broken local relative Markdown links `[label](target)` in `openspec/changes/<name>/**/*.md` or existing `tasks.md` `Write scope` `.md` files (excluding `http(s)://`, `file://`, `mailto:`, pure `#anchor`, and fenced code blocks)
- **THEN** it reports hard-fail `ERR_UNRESOLVED_PLACEHOLDER` and `ERR_BROKEN_DOC_LINK` respectively, strips `#fragment` before checking file existence inside the repository, completes in under 500ms, and produces zero false positives on valid existing repository specs and fenced code examples
- **AND** external URLs, `mailto:`, `file://`, and pure `#anchor` links are never flagged as broken.

#### Scenario: SCEN-W1-03 Test telemetry isolation static check
- **WHEN** `checkContractStructure` inspects existing test files (`isTestPath(p)`) listed in `tasks.md` `Write scope`
- **THEN** it emits hard-fail `ERR_TEST_PROD_TELEMETRY_WRITE` when a test file directly hardcodes writes to `.paseo/harness-metrics.jsonl`, and emits `ADVISORY_TEST_TELEMETRY_UNISOLATED` when a test file references `harness-metrics.jsonl` or spawns `pipeline-run.mjs`, `tier2-verify`, `tool-guard-hook`, or `tool-output-hook` without configuring `PIPELINE_TELEMETRY`, `PIPELINE_TELEMETRY_FILE`, or `PASEO_HOME`
- **AND** properly isolated test files produce neither error nor advisory.

### Requirement: D5 Real AgentUsage Telemetry, Scorecard Aggregation, and Proof-of-Work
The plugin watchdog SHALL safely sample real Paseo SDK `agent.lastUsage` (`AgentUsage`) on turn completion and emit normalized usage telemetry, while `scorecard` and `proof-of-work` aggregate deduplicated per `(branch, agentId)` metrics with honest `UNVERIFIED`/`null` reporting when no samples exist.

#### Scenario: SCEN-W1-04 Safe SDK AgentUsage sampling and turn telemetry emission
- **WHEN** `readAgentUsageSnapshot(paseo, agentId)` is called against real SDK `{ agent?: { lastUsage?: AgentUsage } }` shapes (including partial fields, zero-max context window, missing agent, or rejected `refresh()`), and `change_turn_audit`, `review_completed`, and `lease_turn_completed` events are emitted
- **THEN** valid usage is normalized to `{ inputTokens, cachedInputTokens, outputTokens, totalCostUsd, contextWindowUsedTokens, contextWindowMaxTokens, contextPct }` without throwing, missing/invalid usage returns `null` (and is omitted from telemetry), and each emitted event includes `agentId`, `turnDurationMs` (when derivable), and non-null `usage`
- **AND** no fabricated token counts or fallback prices are emitted when `lastUsage` is absent.

#### Scenario: SCEN-W1-05 Scorecard deduplicated D5 aggregation and honest UNVERIFIED fallback
- **WHEN** `pipeline-run.mjs scorecard` runs against telemetry containing multiple cumulative usage snapshots for the same `(branch, agentId)` across turns as well as distinct agents/branches, and separately runs against telemetry with zero usage samples
- **THEN** cumulative snapshots are deduplicated per `(branch, agentId)` by taking the max/latest snapshot without double-counting `totalCostUsd` or tokens; `d5` outputs `usageSamples`, `totalCostUsd`, `avgCostPerBranchUsd`, `peakContextPct`, `p90ContextPct` (annotated against the 40% context sweet spot), and `avgTurnDurationMs`; and when `usageSamples === 0` those fields are honestly `null` / `UNVERIFIED`
- **AND** fixture/test rows remain excluded before D5 aggregation.

#### Scenario: SCEN-W1-06 Proof-of-Work telemetry summary and architecture doc alignment
- **WHEN** `pipeline-run.mjs proof-of-work` runs on a branch with D5 usage telemetry (and separately on a branch without it), and `docs/architecture/harness-principles-and-north-star.md` is inspected
- **THEN** Section 5 Telemetry displays `peakContextPct`, `estCostUsd`, and `avgTurnDurationMs` when present (without inventing values when absent), and the principles document updates D5 and Wave 1 status to reflect landed usage telemetry while keeping D6 `humanReviewSec` and D8 Golden Eval marked `[PLANNED]`
- **AND** existing `proof-of-work` readiness warnings and read-only guarantees remain unchanged.
