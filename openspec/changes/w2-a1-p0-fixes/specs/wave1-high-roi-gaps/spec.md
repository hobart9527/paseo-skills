## MODIFIED Requirements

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
