# Tier 2 Tasks

## Design Seams
- **Reused owners:** `docs/tier2-reviewer-brief.md` + `skills/paseo-pipeline/brief.mjs` (review brief), `skills/paseo-pipeline/lib/openspec.mjs` (`checkContractStructure`, `visibleLines`, `isTestPath`, `normalizeRelPath`), `skills/paseo-pipeline/plugin/server/watchdog.ts` (`finishReview`, `auditLeaseTurn`, `auditMainSessionTurn`, `parseReviewVerdictText`, `parseReviewFindingsText`), `skills/paseo-pipeline/lib/scorecard.mjs` (`buildScorecard`, `isFixtureTelemetryRow`), `skills/paseo-pipeline/lib/proof-of-work.mjs` (`readBranchTelemetrySummary`, `renderProofOfWorkMarkdown`).
- **Shared interface / seam:** Real `@getpaseo/protocol` `AgentUsage` (`inputTokens`, `cachedInputTokens`, `outputTokens`, `totalCostUsd`, `contextWindowMaxTokens`, `contextWindowUsedTokens`) normalized to `{ inputTokens, cachedInputTokens, outputTokens, totalCostUsd, contextWindowUsedTokens, contextWindowMaxTokens, contextPct }` and emitted on `change_turn_audit`, `review_completed`, and `lease_turn_completed`.
- **Out of scope:** D6 `humanReviewSec` timing, D8 Golden Eval replay, merging to `main`, `git push`, modifying `~/.paseo/` or `~/.claude/`, or reloading running Paseo plugin/daemon.

## 1. Review Contract & Mechanical Linters

- [x] 1.1 T-01 Add two-stage separated review instructions (Stage 1 Spec/Contract + Stage 2 Engineering/4 Baselines) to reviewer brief while preserving lines 1–3 output format and Recheck Delta Scope
  - Depends on: none
  - Write scope: docs/tier2-reviewer-brief.md, skills/paseo-pipeline/brief.mjs, skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/brief.mjs tier2-review --repo .`
  - Verify with: node --test skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs skills/paseo-pipeline/test/brief.test.mjs
  - Scenarios: SCEN-W1-01

- [x] 1.2 T-02 Add placeholder, broken doc link, and test telemetry isolation checks to `checkContractStructure`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs contract-check`
  - Verify with: node --test skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs
  - Scenarios: SCEN-W1-02, SCEN-W1-03

## 2. D5 Usage Telemetry & Reporting

- [x] 2.1 T-03 Add safe `readAgentUsageSnapshot`, emit `agentId`/`turnDurationMs`/`usage` on watchdog events, aggregate deduplicated D5 metrics in `scorecard`, surface in `proof-of-work`, and align north-star doc
  - Depends on: T-01, T-02
  - Write scope: skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/lib/scorecard.mjs, skills/paseo-pipeline/lib/proof-of-work.mjs, docs/architecture/harness-principles-and-north-star.md, skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs scorecard --days 7`
  - Verify with: node --test skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs skills/paseo-pipeline/test/scorecard-and-pow.test.mjs
  - Scenarios: SCEN-W1-04, SCEN-W1-05, SCEN-W1-06
