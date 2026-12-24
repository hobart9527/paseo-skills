# Baseline Facts

- Generated: 2026-12-24 | Change: `intent-scoped-golden-path` | Branch: `feat/intent-scoped-golden-path` | Base: `main` (`8d664d491dea`)

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `harness-hardening` (`openspec/specs/harness-hardening/spec.md`): 1-hop `slice_review`, watchdog reconciliation, control-plane liveness, and hook pruning.
- `sdd-separation-of-powers` (`openspec/specs/sdd-separation-of-powers/spec.md`): separation of powers, non-agent `HUMAN_ACCEPT`, review budget caps.
- `living-spec-constitution`, `sdd-contract-ladder`.

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/tools.ts:810-1035`: `slice_review` enforces clean HEAD, active-review deduplication, review budget, heterogeneity, and static `untracedScenarios`, but does NOT require `tasks.md` closure or `tier2-verify` PASS receipt at HEAD on bound changes, and has no `incremental` / `sinceSha` watermark support.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:403-404,515-522`: `STOP_SIGNAL_RE` misses `需你确认`/`是否合入`/`是否执行`/`是否推送`/`关闭点`, and `Auto-continue` directives omit an explicit prohibition against running `tier2-ship`/merging into `<default>`/`git push`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:686-705`: `checkReviewers()` only iterates `listActiveAgents()` past `reviewStallMs` (240s) and clears `inTurn: false` on `idle`/`closed` without calling `handleReviewTurnCompleted()`, causing missed `agent.turn.after` events to drop verdicts and stall parent sessions indefinitely.
- `skills/paseo-pipeline/lib/review-record.mjs:193-286,395-445`: `recordReview()` and `findReviewSignoff()` do not distinguish mid-intent incremental checkpoint PASS watermarks (`incremental: true`) from final outer-gate signoffs.
- `skills/paseo-pipeline/brief.mjs:33-53,115-136`: `tier2-review` supports `--snapshot`, `--base`, `--sha`, `--change`, `--extra-round`, but has no `--since` watermark or `--incremental` framing.
- `skills/paseo-pipeline/lib/bash-guard.mjs:372-389` & `skills/paseo-pipeline/hooks/tool-guard-hook.mjs:279-280`: `assessAiHumanAccept` guards `HUMAN_ACCEPT`, but non-reviewer sessions are not blocked from executing `record-review --verdict PASS` directly.
- `skills/paseo-pipeline/lib/merge-ops.mjs:377`: `tier2-ship` prints `'Change closed; start a fresh session for the next Change.'`, coupling session reset with merging to `main`.

## Affected Existing Tests

- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs` (`SCEN-HH-07`, `checkReviewers`)
- `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs` (`auditMainSessionTurn`, `Auto-continue`, `STOP_SIGNAL_RE`)
- `skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs` (`record-review`, `HUMAN_ACCEPT`)
- `skills/paseo-pipeline/test/brief.test.mjs` (`tier2-review` snapshot brief)
- `skills/paseo-pipeline/test/tool-guard-hook.test.mjs` (Bash guard hooks)
