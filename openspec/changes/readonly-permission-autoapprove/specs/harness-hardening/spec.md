## ADDED Requirements

### Requirement: Skip Read-Only Search and Display Commands in Review-Pass Bash Guards
`bash-guard.mjs` SHALL skip segments whose primary command (after stripping leading `VAR=val` assignments) is a read-only search or display command (`rg`, `grep`, `egrep`, `fgrep`, `ag`, `ack`, `echo`, `printf`, or `git` with subcommand `grep`, `log`, `show`, `diff`) inside `assessAiHumanAccept` and `assessSelfSignedReviewPass`.

#### Scenario: SCEN-RPA-03 Read-only search/display commands containing HUMAN_ACCEPT or PASS are not blocked
- **WHEN** `assessAiHumanAccept` or `assessSelfSignedReviewPass` inspects a command whose primary command in the segment is `rg`, `grep`, `egrep`, `fgrep`, `ag`, `ack`, `echo`, `printf`, or `git grep`/`log`/`show`/`diff` mentioning `record-review`, `HUMAN_ACCEPT`, or `--verdict PASS`
- **THEN** both guards return `null` (no false-positive block).

#### Scenario: SCEN-RPA-04 Real record-review invocations remain strictly blocked across chains and prefixes
- **WHEN** `assessAiHumanAccept` or `assessSelfSignedReviewPass` inspects a real `record-review` invocation using `HUMAN_ACCEPT` without a valid `--reason` or `--verdict PASS` from a non-reviewer session, including after `cd ... &&`, `VAR=1 node ...`, or chained after `rg ... && node pipeline-run.mjs record-review ...`
- **THEN** the matching guard still blocks with `ai_human_accept_unconfirmed` or `self_signed_review_pass`.
