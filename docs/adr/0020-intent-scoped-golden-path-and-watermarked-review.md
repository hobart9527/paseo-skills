# ADR-0020: Intent-Scoped Phase Delivery, Ordered Outer Gate & Watermarked Incremental Review

- **Status:** Accepted
- **Date:** 2026-12-24
- **Amends:** [ADR-0017](0017-golden-path-hardening-async-review-and-pruning.md), [ADR-0019](0019-direct-worktree-golden-path-and-lease-concurrency.md)
- **Scope:** `skills/paseo-pipeline/{plugin/server/{tools,watchdog,config,state}.ts,lib/{review-record,bash-guard,merge-ops}.mjs,hooks/tool-guard-hook.mjs,brief.mjs,pipeline-run.mjs,SKILL.md}`, `~/.claude/CLAUDE.md`

## Context

Real multi-phase sessions (`5dcb3978`, 2026-12-23–24) surfaced four structural ordering defects on top of ADR-0019:
1. **5-in-1 coupling (Phase == Gate == Merge == Human Stop == Session Reset):** Splitting a cohesive multi-phase user intent into premature `tier2-ship -> main` cycles forced repeated mid-intent merge prompts and "start a fresh session" brakes before the original intent was finished.
2. **Inverted Gate sequence:** `slice_review` was dispatched before `tasks.md` closure and `tier2-verify --auto-verify --closure`, wasting review rounds on untraced `SCEN-*` / test failures and causing post-`PASS` `tasks.md` commits to drift HEAD.
3. **Missed async review completions & self-signed `PASS`:** `checkReviewers()` cleared `inTurn: false` on `idle`/`closed` reviewers without invoking `handleReviewTurnCompleted()`, stranding parent sessions and prompting a non-reviewer session to run `record-review --verdict PASS` directly.
4. **Over-eager `Auto-continue`:** `STOP_SIGNAL_RE` missed explicit Chinese merge confirmations (`需你确认`, `是否合入`, `关闭点`), and `Auto-continue` directives lacked an explicit prohibition against merging into `<default>` or pushing.

## Decision

1. **Intent-Scoped Delivery & Decoupled Session Handoff:** Keep all Phases of one cohesive user intent on a single `feat/<intent>` worktree using local commit checkpoints (`typecheck` + targeted tests + `risk-scan` per Phase) and stop **once** at the end of the entire intent to ask for merge + `git push`. Context hygiene hands off via `handoff-progress.md` on the **same** unmerged `feat/*` worktree instead of forcing premature merges to `<default>`.
2. **Ordered Outer Gate (`tasks.md` closure → `tier2-verify` → `slice_review`):** On bound changes, final `slice_review` (`incremental !== true`) rejects before snapshot creation when `tasks.md` has unchecked tasks (`pre-review-tasks`) or `paseo-tier2-verify.json` lacks a matching HEAD PASS receipt (`pre-review-verify`).
3. **Watermarked Incremental Phase Review (`incremental: true`, `--since <sha>`):** High-risk, contract-freeze, or `>8` behavioral-file Phases may dispatch an autonomous mid-intent `slice_review({ incremental: true })` (never pausing for merge/push). Its `PASS` records `incremental: true` as a delta watermark for subsequent reviews (`sinceSha...HEAD`) while being ignored by `findReviewSignoff` / `isReviewSatisfiedAtSha` so it never bypasses final outer-gate signoff.
4. **Watchdog Self-Healing & Safe `Auto-continue`:** `checkReviewers()` reconciles `idle`/`closed` running reviews via `handleReviewTurnCompleted()` (idempotent across `handleTurnAfter` and watchdog ticks); `STOP_SIGNAL_RE` covers explicit merge/confirmation cues and every `Auto-continue` directive explicitly forbids merging into `<default>` or `git push`.
5. **No Self-Signed `PASS`:** `tool-guard-hook` blocks non-reviewer sessions from running `record-review --verdict PASS` (`self_signed_review_pass`), preserving separation of powers while keeping `anchasi` / snapshot reviewers and explicit `HUMAN_ACCEPT` intact.

## Kill / Review Criteria

- Re-evaluate after 30 days: target zero premature mid-intent `main` merges, zero `pre-review-verify` escapes, zero dropped `idle` review verdicts, and `<5%` false blocks on `STOP_SIGNAL_RE`.
