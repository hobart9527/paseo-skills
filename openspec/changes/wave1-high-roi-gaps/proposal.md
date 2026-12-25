# Proposal: Wave 1 High-ROI Gaps

Close three high-ROI Wave 1 harness gaps in `paseo-pipeline` with minimal, cohesive edits reusing existing modules:

1. **D3 Two-Stage Separated Review Contract:** Guide `anchasi` through explicit **Stage 1: Spec & Contract Compliance** and **Stage 2: Engineering Quality & 4 Safety Baselines** while strictly preserving lines 1–3 verdict/advisory/counts output, `Recheck Delta Scope`, and full compatibility with `parseReviewVerdictText` and `parseReviewFindingsText`.
2. **D1/D3/D5 `<500ms` Feedforward Mechanical Linters:** Extend `checkContractStructure` in `skills/paseo-pipeline/lib/openspec.mjs` with three zero-dependency deterministic checks: unresolved template placeholders (`ERR_UNRESOLVED_PLACEHOLDER`), broken local relative Markdown links (`ERR_BROKEN_DOC_LINK`), and test telemetry isolation (`ERR_TEST_PROD_TELEMETRY_WRITE` / `ADVISORY_TEST_TELEMETRY_UNISOLATED`).
3. **D5 Real Context / Token / Cost Telemetry:** Read `paseo.agents.ref(agentId).refresh()` `agent.lastUsage` (`AgentUsage`) safely inside `watchdog.ts`, emit normalized `usage`, `agentId`, and `turnDurationMs` on `change_turn_audit`, `review_completed`, and `lease_turn_completed`, aggregate deduplicated per `(branch, agentId)` in `scorecard.mjs` (honest `null`/`UNVERIFIED` when no samples exist), surface summary fields in `proof-of-work.mjs`, and update `docs/architecture/harness-principles-and-north-star.md` (keeping D6 timing and D8 Golden Eval marked `[PLANNED]`).

## Non-Goals

- No merge to `main`, no `git push`, no changes to `~/.paseo/` or `~/.claude/`, no daemon reload.
- No fabricated token estimates or fallback prices when `AgentUsage` is absent.
- No D6 `humanReviewSec` or D8 Golden Eval implementation.
