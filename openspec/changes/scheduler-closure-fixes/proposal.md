# Proposal: Scheduler Closure Fixes (ADR-0021 Follow-Up)

## Background
Post-merge audit of ADR-0021 (`7fc6970`) identified 4 deterministic execution breaks and zero-adoption escapes:
1. Warm/cold review recheck loses findings when `codex/gpt` puts severity in Markdown section headings (`## P1 Blockers`), `consumeReviewAgentId` clears `result`, and `brief.mjs --snapshot` loses the source worktree's `paseo-change-binding.json`.
2. Queue/lease recovery gaps: `reconcileOnBoot()` ignores `dispatched` queue entries, `releaseAgent` bypasses `auditLeaseTurn` (no drain/wake), `pickReadyQueuedTasksForRepo` ignores `listImmediateReservations`, and `auditLeaseTurn` over-excludes 60-minute historical non-overlapping leases.
3. `wave_dispatch` adoption friction: `toolReminder` and `Auto-continue` lack ADR-0021 routing cues, `change_turn_audit` lacks `delegated`, constrained module globs are undocumented, and `role: "chanpin"` read-only parallel recon is unsupported.
4. R2/R3 repair rechecks always force a full 192s `tier2-verify --closure` run even when an ancestor full closure PASS receipt and HEAD static `contract-check --closure` already passed.

## Scope
Fix only these 4 deterministic breaks with minimal surgical edits and behavioral regression tests. Keep `tier2-ship` full closure verification for `feat/* -> main` unchanged.

## Boundaries & Non-Goals
- **MUST NOT** merge into `main`, `git push`, modify `~/.paseo/config.json` / `~/.claude/CLAUDE.md` / `~/.paseo/task-routing.md`, or reload the running Paseo plugin / restart the daemon.
- Preserve existing bare-directory rejection in `wave_dispatch` (while documenting and validating constrained module globs).
