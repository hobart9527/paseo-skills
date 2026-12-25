# Proposal: W2-A1 P0 Fixes, Lease SSOT & Scorecard Accuracy

Close four P0/P1 operational defects discovered in live multi-agent sessions inside `paseo-pipeline`:

1. **T-01 (`chanpin` on `main`, atomic `wave_extend_lease`, zero false-positive lease audits):** Allow pure read-only `wave_dispatch(role: "chanpin")` on default branches while keeping writer tasks blocked; reject writer scopes overlapping the frozen `openspec/changes/<change>` directory upfront (`FROZEN_CONTRACT_IN_SCOPE`); add `wave_extend_lease` atomically updating both store lease and per-agent guard file + tracked `writeScope`; export `isEphemeralScratchPath` to exempt tracked/untracked scratch files in `auditLeaseTurn`; and add `active_child_lease_parent_write` guard in `tool-guard-hook.mjs`.
2. **T-02 (Delivery gate escapes, `proof-of-work`/`--incremental` wiring, telemetry spam suppression):** Block raw `git merge` into `<default>` when a bound OpenSpec change remains unarchived at `targetSha`; attach `proofOfWorkCommand` / `nextAction: "ready_for_delivery_confirmation"` on final `PASS` and `incrementalVerifyHint` on non-exhausted `BLOCKED` in `wave_status({ consumeReviewAgentId })`; surface `wave_extend_lease`, `proof-of-work`, and `--incremental` concisely in `toolReminder` and `SKILL.md`; gate `contract_scope_override` / `contract_change_oversized` telemetry behind `emitSizeTelemetry`.
3. **T-03 (Scorecard accuracy & single-source lease admission telemetry):** Skip duplicate `same_worktree_lease_admitted` telemetry in `guards.ts` for `wave_dispatch`-managed agents; fix `scorecard.mjs` `--repo` filtering, `agentId`-level cumulative USD cost dedup with `PARTIAL` status, `waveDispatch` enqueue/admission dedup, and branch-deduped `largeBranchDelegationRate`.
4. **T-04 (Two-Stage findings parser, R3 `extraRound` warm snapshot retention, cold-fallback logging):** Extend `parseReviewFindingsText` for Two-Stage Review headings without splitting sub-bullets; retain detached snapshots at R2 `budgetExhausted` until `hardCapReached` with TTL reaping of stale retained snapshots; log `warmFallbackReason` on warm-reuse fallback in `slice_review`.

## Non-Goals

- No merge into `main`, no `tier2-ship`, no `git push`.
- No Paseo plugin reload or daemon restart.
- No edits to `~/.paseo/config.json`, `~/.claude/CLAUDE.md`, `~/.paseo/task-routing.md`, or `/Users/hobart/Codex/approval-hub`.
- No self-signed `record-review --verdict PASS` or `HUMAN_ACCEPT`.
