# intent-scoped-golden-path Specification

## Purpose

Harden the ADR-0019 Direct-Worktree Golden Path into an intent-scoped Phase delivery sequence: enforce `tasks.md` closure and `tier2-verify` before final `slice_review`, add watermarked incremental Phase checkpoint reviews that never bypass final outer-gate signoff, self-heal missed async reviewer completions in the watchdog, keep `Auto-continue` strictly inside feature-branch execution, and block non-reviewer self-signed `PASS` recordings.

## Requirements

### Requirement: Ordered Outer Gate (`tasks.md` closure -> `tier2-verify` -> `slice_review`)
Final `slice_review` SHALL require checked `tasks.md`, static `contract-check --closure`, and a HEAD verify receipt (R1 full; R2/R3 may use `--incremental` over an ancestor full closure receipt). `tier2-ship` requires full `--closure`; `--incremental` MUST NOT overwrite `paseo-tier2-verify.json`. `wave_status` SHALL attach `proofOfWorkCommand` on final `PASS` and `incrementalVerifyHint` on non-exhausted `BLOCKED`. Raw `git merge` into `<default>` SHALL block unarchived OpenSpec changes.

#### Scenario: SCEN-ISGP-01 Pre-review closure and verify ordering gate
- **WHEN** `slice_review` is invoked without `incremental: true` on a bound change whose `tasks.md` has unchecked tasks or whose `paseo-tier2-verify.json` receipt is missing/stale for HEAD
- **THEN** `slice_review` rejects before snapshot creation with structured stage `pre-review-tasks` or `pre-review-verify` and actionable recovery instructions; once tasks are checked and a valid HEAD verify receipt exists (or when `incremental: true` is passed for a Phase checkpoint), dispatch proceeds.

#### Scenario: SCEN-ISGP-06 Incremental and repair-round verify reuse cached receipts
- **WHEN** `tier2-verify --incremental` runs twice on the same clean commit/tree SHA with matching commands, OR runs on a single-file repair after a previous PASS on unchanged sibling scopes
- **THEN** the unchanged tree hits the cached incremental verify receipt (`verifyCached: true`) without re-running the full baseline suite, while outer-gate `tier2-verify --closure` still enforces full suite + `immutableTests` GREEN verification

#### Scenario: SCEN-ISGP-07 R2/R3 incremental receipt acceleration without relaxing R1 or main merge gate
- **WHEN** `slice_review` is invoked at R1 (`blockedRounds === 0`) with only `paseo-tier2-verify-incremental.json`, OR at R2 (`blockedRounds > 0`) with an ancestor full closure PASS receipt plus a HEAD-matching `paseo-tier2-verify-incremental.json`
- **THEN** R1 rejects the incremental-only receipt with stage `pre-review-verify`, whereas R2 accepts the HEAD incremental receipt after HEAD static `contract-check --closure` passes; when R2 lacks a HEAD receipt but has an ancestor full closure receipt, the error message hints `--incremental` acceleration
- **AND** explicit `--incremental` verification without `--closure` MUST NOT overwrite `paseo-tier2-verify.json`, and `tier2-ship` into `main` MUST continue requiring full `--closure` verification

#### Scenario: SCEN-W2A1-03 Block unarchived OpenSpec raw git merge into default branch
- **WHEN** `pre-merge-commit-gate.mjs` evaluates a non-push raw `git merge` into `<default>` where `binding.mode === "openspec"` and `openspec/changes/<change>` still exists in `targetSha`
- **THEN** the merge is blocked with a message pointing to `pipeline-run.mjs tier2-ship <default> --auto-verify --closure --cleanup` (preserving `--no-verify` / `PIPELINE_ALLOW_RAW_MAIN_MERGE=1` override), and allowed once the change is archived

#### Scenario: SCEN-W2A1-04 Proof-of-work and incremental hints plus contract telemetry suppression
- **WHEN** `wave_status({ consumeReviewAgentId })` consumes a final `PASS` verdict or a non-exhausted `BLOCKED` verdict, OR `checkContractStructure` runs with default vs `emitSizeTelemetry: true`
- **THEN** final `PASS` returns `nextAction: "ready_for_delivery_confirmation"` and `proofOfWorkCommand`; non-exhausted `BLOCKED` returns `incrementalVerifyHint`; and `contract_scope_override` / `contract_change_oversized` telemetry is emitted only when `emitSizeTelemetry === true` while returned `advisories` remain unchanged

### Requirement: Watermarked Incremental Phase Review Isolation
The review ledger and `tier2-review` brief compiler SHALL support recording mid-intent incremental reviews (`incremental: true`) as PASS watermarks (`--since <sha>`) for subsequent reviews without allowing an incremental PASS to satisfy the final `feat/* -> main` outer gate.

#### Scenario: SCEN-ISGP-02 Watermarked incremental review and final outer-gate isolation
- **WHEN** a Phase checkpoint review completes with `incremental: true` and verdict `PASS` at commit `P1`, and a later commit `P2` is submitted for final `slice_review`
- **THEN** `recordReview` stores `incremental: true` on `P1`, `findReviewSignoff` ignores `incremental: true` records (so `P1` never satisfies outer-gate merge signoff), and `slice_review` / `brief.mjs` automatically passes `--since <P1>` so the subsequent review focuses on `P1...P2` plus cross-phase integration.

### Requirement: Watchdog Self-Healing for Missed Async Review Completions
The plugin watchdog SHALL reconcile running `TrackedReviewRecord` entries whose reviewer agent transitioned to `idle` or `closed` without delivering `agent.turn.after`.

#### Scenario: SCEN-ISGP-03 Watchdog reconciles missed reviewer completion
- **WHEN** a tracked `running` review's reviewer agent reports status `idle` (e.g., after missed hook delivery or daemon restart) and `checkReviewers()` ticks
- **THEN** `checkReviewers()` invokes completion reconciliation, parses the reviewer verdict, writes it to `paseo-reviews.jsonl`, releases the snapshot, updates review status to `completed`, and queues the parent notification without waiting for the stall timeout.

### Requirement: Safe `Auto-continue` Boundaries and Expanded Stop Cues
`auditMainSessionTurn` SHALL recognize explicit Chinese merge/confirmation stop phrases (`需你确认`, `是否合入`, `是否合并`, `是否执行`, `是否推送`, `关闭点`, `请决定`) and SHALL append an explicit non-merge/non-push guardrail to every `Auto-continue` directive.

#### Scenario: SCEN-ISGP-04 Expanded stop cues and non-merge Auto-continue guardrail
- **WHEN** an assistant turn ends with `需你确认是否执行 tier2-ship` (even without a trailing question mark)
- **THEN** `auditMainSessionTurn` halts with reason `stop_or_question_signal` and queues no `Auto-continue`; when `Auto-continue` does fire for unfinished work on a feature branch, its directive explicitly forbids merging into `<default>` or running `git push`.

### Requirement: Separation of Powers on `record-review --verdict PASS`
Non-reviewer Claude sessions SHALL be blocked by `tool-guard-hook` from executing `record-review --verdict PASS` directly.

#### Scenario: SCEN-ISGP-05 Block self-signed PASS in non-reviewer sessions
- **WHEN** a Bash tool call in a normal/orchestrator worktree runs `pipeline-run.mjs record-review --verdict PASS`
- **THEN** `tool-guard-hook` denies with reasonCode `self_signed_review_pass`, while `anchasi` / review-snapshot worktree calls and explicit `HUMAN_ACCEPT` with valid `--reason` remain permitted.

### Requirement: Review turn handoff and version-bound results
The orchestrator SHALL release its turn after successful asynchronous review dispatch when no independent work remains and resume automatically from a non-interrupting notification. A notification is not authority to act or merge.

#### Scenario: SCEN-RTY-01 Yield without polling
- **WHEN** an orchestrator dispatches a review successfully
- **THEN** both text and structured responses direct it to end the turn without polling, sleeping or asking for input; standalone long Node timer waits are rejected without blocking normal scripts.

#### Scenario: SCEN-RTY-02 Recover a missed wake
- **WHEN** the reviewer completes and the host rejects the first wake
- **THEN** the watchdog retries a pending wake across restart without recording another verdict or duplicating a successful send. Wake delivery never interrupts the parent or contains executable repair or approval instructions.

#### Scenario: SCEN-RTY-03 Guard result consumption
- **WHEN** the dispatching parent redeems the reviewer attempt for its current branch and SHA
- **THEN** it receives the complete captured report including late findings and structured verdict, counts, phase and budget information; an unrelated caller, duplicate, replaced attempt or outdated checkout receives no actionable result.

### Requirement: Long-Lived Session Hygiene Warning on Multi-Change Sessions
`change_start` SHALL track `changesStartedBranches` on orchestrator agent records and emit `sessionHygieneWarning` with `sessionChangesCount` when the same orchestrator session starts a 2nd+ distinct feature branch.

#### Scenario: SCEN-W2A2-06 Session hygiene warning on 2nd feature branch
- **WHEN** the same orchestrator agent invokes `change_start` for a 2nd distinct `feat/*` branch
- **THEN** the response text and `structuredContent` include `sessionHygieneWarning` and `sessionChangesCount: 2`.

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

### Requirement: Executable Golden Path Chain Invariants (`INV-01..10`)
The repository SHALL maintain an executable chain-invariants test suite (`skills/paseo-pipeline/test/chain-invariants.test.mjs`) and matching architecture document (`docs/architecture/execution-chain-and-invariants.md`) locking SSOT parity, non-polling handoff, pending-spec lock, GC safety, and continuous vs confirmation completion contracts.

#### Scenario: SCEN-W2A4-05 Executable handoff, pending-spec lock, and GC safety invariants
- **WHEN** `chain-invariants.test.mjs` exercises `INV-05..07`: `wave_dispatch` handoff contract, `bind-change --pending` write-boundary enforcement, and `entropy-gc` dry-run/apply safety (`skills/paseo-pipeline/plugin/server/tools.ts:505`, `skills/paseo-pipeline/lib/hook-core.mjs:270`)
- **THEN** `wave_dispatch` returns `{ nextAction: "yield_turn", resume: "automatic", requiresUserInput: false }`, `bind-change --pending` blocks non-`openspec/` writes until binding completes, and `entropy-gc` never deletes dirty/unmerged worktrees or local branches

#### Scenario: SCEN-W2A4-06 Executable review-consumption completion contract and SSOT lockstep
- **WHEN** `chain-invariants.test.mjs` exercises `INV-08..10`: `wave_status({ consumeReviewAgentId })` on final `PASS` with `continuous: true` vs `false`, plus read-only mode SSOT parity across `policy.json`, `lib/hook-core.mjs`, and `plugin/server/config.ts`
- **THEN** `continuous: true` returns `auto_ship_local_and_continue` while `false`/absent returns `ready_for_delivery_confirmation` with `proofOfWorkCommand`, and all three SSOT sources return identical read-only mode mappings

### Requirement: Active Peer Worktree Suppression in Turn-End Auto-Continue
`auditMainSessionTurn` SHALL suppress turn-end audit and `Auto-continue` whenever another active agent (`a.agentId !== agent.id`) is currently occupying `wt.wtRoot` (either via `store.findActiveInWorktree(wt.wtRoot)` or an `inTurn` agent whose `activeWorktree` matches `wt.wtRoot`), while preserving single-agent `Auto-continue` behavior. `change_turn_audit.delegated` SHALL accurately attribute branch leases and autonomous orchestrator provenance without breaking existing tests.

#### Scenario: SCEN-HPS-02 Active peer in worktree suppresses false parent Auto-continue and preserves single-agent behavior
- **WHEN** `auditMainSessionTurn` runs while another active agent (`a.agentId !== agent.id`) occupies `wt.wtRoot` (either registered in `findActiveInWorktree` or `inTurn` with matching `activeWorktree`)
- **THEN** it returns `{ audited: false, continued: false }` without emitting `auto_continue`; when no peer occupies `wt.wtRoot`, single-agent `Auto-continue` and `delegated` telemetry continue operating as expected

### Requirement: Worktree & Workspace Lifecycle Documentation Alignment
`SKILL.md`, `plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` SHALL document zero-zombie project-attached workspaces, watchdog orphan reaping, `tier2-ship --cleanup` branch/archive lifecycle, and `entropy-gc` baseline/scratch cleanup while preserving all existing assertions and relative links.

#### Scenario: SCEN-WWL-06 Aligned lifecycle docs and preserved invariants
- **WHEN** documentation alignment checks inspect `skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`, and `docs/ARCHITECTURE.md`
- **THEN** all relative markdown links resolve to existing files, lifecycle updates (`openOrCreateWorktreeWorkspace`, `reapOrphanManagedWorkspaces`, `--keep-branch`, `paseo-baseline-`) are documented accurately, and `docs/ARCHITECTURE.md` remains untouched (`2026-12-25`)
- **AND** total `skills/paseo-pipeline/` production LOC remains `<= 13,333` with no new `.ts` files under `skills/paseo-pipeline/plugin/server/`.

### Requirement: Read-Only Permission Auto-Approve Documentation Alignment
`skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` SHALL document the read-only permission auto-approval hook/watchdog sweep and `bash-guard.mjs` search/display exemption while preserving all existing assertions and relative links.

#### Scenario: SCEN-RPA-05 Aligned docs, valid links, preserved invariants, and zero new server TS files
- **WHEN** documentation and repository invariant checks inspect `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`, and `docs/ARCHITECTURE.md`
- **THEN** all relative markdown links resolve, `marks missing signals UNVERIFIED` remains in `SKILL.md`, `docs/ARCHITECTURE.md` remains untouched (`2026-12-25`), and all prior scorecard, Wave 1, W2-A3, parity, and lifecycle documentation assertions pass
- **AND** no new `.ts` files exist under `skills/paseo-pipeline/plugin/server/`.

### Requirement: Upgraded Fail-Closed Read-Only Shell Classifier for Recon
`isSafeReadOnlyShellCommand` SHALL auto-approve multiline pure read-only commands, controlled static `for` loops, `git -C` with read-only subcommands, multi-range `sed -n`, safe read-only utilities, standard system bin prefixes, and runtime `--version` checks while remaining strictly fail-closed on bypass vectors.

#### Scenario: SCEN-CIR-04 Multiline read-only commands and static for loops auto-approved with strict bypass rejection
- **WHEN** `isSafeReadOnlyShellCommand` evaluates read-only recon shell commands including all 8 real `68ee2024` patterns (multiline `grep`/`cat`, static `for` loops over spec names/symbols/globs, `sed -n '1,10p;20,30p'`, `git -C dir check-ignore`, `test`/`[ ... ]`/`command -v`/`type`/`tree`/`fd`/`ag`/`ack`/`date -u`/`uname`/`du`/`df`, `/usr/bin/grep`, `node --version`)
- **THEN** every safe command returns `true`
- **AND** every bypass vector (`cat <<EOF`, `ls\nrm -rf x`, `for x in -O; ...`, `for x in *.md; ...`, leaked `$x` after `done`, `$GREP_OPTS`, `command rm`, `tree -o`, `fd -x`/`-X`, `ag --pager`, `date -s`, `sed 's/a/b/'`, `uniq - -out`, `git grep -1O`, `GIT_CONFIG_COUNT=...`, `node -e`, `awk`, `xargs`, `env`, unknown commands, arbitrary `/` command paths) returns `false`
