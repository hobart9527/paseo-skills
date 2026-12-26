## ADDED Requirements

### Requirement: Tail-Scoped Stop Signals and Uncommitted Dirty-Edit Auto-Continue
`auditMainSessionTurn` SHALL evaluate `BLOCKED`/`INCOMPLETE` stop signals only as explicit standalone verdict lines in the stripped tail of `tailText` (not earlier prose or fenced code blocks), and SHALL auto-continue uncommitted real dirty edits via a deterministic `dirty:<12-hex>` fingerprint with non-merge/non-push guardrails.

#### Scenario: SCEN-W2A3-04 Tail-scoped STOP_SIGNAL_RE and uncommitted real dirty edits auto-continue
- **WHEN** an assistant response mentions `BLOCKED` or `INCOMPLETE` inside earlier prose or fenced code blocks while ending normally without a standalone verdict line or confirmation cue, OR a turn ends on a linked feature branch with no new commit (`!madeNewCommit`) while real non-scratch dirty files exist (`skills/paseo-pipeline/plugin/server/watchdog.ts:645,696,753`)
- **THEN** historical `BLOCKED`/`INCOMPLETE` mentions do NOT suppress auto-continue (while explicit standalone `BLOCKED`/`INCOMPLETE` verdict lines or confirmation/question cues in the stripped tail DO halt auto-continue)
- **AND** uncommitted real dirty edits trigger a bounded non-merging/non-pushing `auto_continue` directive keyed by a deterministic `dirty:<12-hex>` fingerprint (`reason: "uncommitted_edits"`), while a clean working tree with no new commit preserves `reason: "no_new_commit"`

### Requirement: Continuous Multi-Change Delivery Semantics and Wave Template Metadata
`change_start` SHALL accept optional `continuous` persisted in unified `<gitDir>/paseo-change-state.json` `workflow` (under shared dir-lock atomic RMW), `wave_status({ consumeReviewAgentId })` SHALL return `auto_ship_local_and_continue` on final PASS when `continuous === true`, and `paseo-tier2` `tasks.md`/`schema.yaml` SHALL include `Wave:` metadata and Wave-DAG planning guidance.

#### Scenario: SCEN-W2A3-03 Continuous multi-Change workflow state and auto_ship_local_and_continue on final PASS
- **WHEN** `change_start` is invoked with `continuous: true`, and later `wave_status({ consumeReviewAgentId })` consumes a final `PASS` (`!review.incremental && review.verdict === "PASS"`) (`skills/paseo-pipeline/lib/change-state.mjs:56`, `skills/paseo-pipeline/plugin/server/config.ts:55`, `skills/paseo-pipeline/plugin/server/tools.ts:232,917`)
- **THEN** `workflow: { continuous: true, updatedAt }` is persisted in `<gitDir>/paseo-change-state.json` under the shared directory lock with atomic tmp+rename (no legacy file), and `wave_status` returns `nextAction: "auto_ship_local_and_continue"`, `shipLocalCommand` (using local `tier2-ship --auto-verify --closure --cleanup` without `git push`), `proofOfWorkCommand`, and `continuous: true`
- **AND** when `continuous` is absent or `false`, `wave_status` preserves `nextAction: "ready_for_delivery_confirmation"`

#### Scenario: SCEN-W2A3-07 Wave metadata and DAG planning guidance in paseo-tier2 tasks template and schema
- **WHEN** `skills/paseo-pipeline/openspec-schema-tier2/templates/tasks.md` and `skills/paseo-pipeline/openspec-schema-tier2/schema.yaml` are inspected and validated with `contract-check`
- **THEN** `templates/tasks.md` includes `Wave:` metadata and guidance to keep one user intent in one `feat/*` worktree, freeze shared contracts in Wave 0, and dispatch disjoint modules concurrently via `wave_dispatch({ tasks: [...] })`
- **AND** `schema.yaml` stays concise and fully compatible with the existing `contract-check` parser
