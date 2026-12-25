# Baseline Facts: w2-a1-p0-fixes

## Verified Code Facts
- `skills/paseo-pipeline/plugin/server/tools.ts:429` rejects all `wave_dispatch` invocations (including read-only `role: "chanpin"`) when `!wt.branch || DEFAULT_BRANCHES.has(wt.branch)` before splitting `readerTasks` from writer tasks.
- `skills/paseo-pipeline/plugin/server/tools.ts:1244` catches warm reviewer reuse errors silently (`catch {}`) and clears `reusedAgentId = null` without logging or reporting `warmFallbackReason` in `slice_review` telemetry.
- `skills/paseo-pipeline/plugin/server/tools.ts:1446` handles `wave_status({ consumeReviewAgentId })` without attaching `proofOfWorkCommand` / `nextAction: "ready_for_delivery_confirmation"` on final `PASS` or `incrementalVerifyHint` on non-exhausted `BLOCKED`.
- `skills/paseo-pipeline/plugin/server/config.ts:48` defines `EPHEMERAL_SCRATCH_RE` privately, and `filterDirtyPorcelainText` at `skills/paseo-pipeline/plugin/server/config.ts:129` only skips untracked (`??`) scratch files rather than tracked scratch files such as `handoff-progress.md`.
- `skills/paseo-pipeline/plugin/server/guards.ts:261` emits `same_worktree_lease_admitted` telemetry unconditionally even when `isManagedProvenance(intent)` is true and `scheduler.ts` already emitted it with `dispatchMode`.
- `skills/paseo-pipeline/plugin/server/guards.ts:499` builds `toolReminder` without mentioning `wave_extend_lease`, `proof-of-work`, or `tier2-verify --incremental`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:251` defines `parseReviewFindingsText` which only matches inline `P[012]` lines or list items under severity headings and does not parse Two-Stage `#### Finding N (P1)` headers or fold sub-bullets (`触发`/`根因`/`错误结果`/`验证`).
- `skills/paseo-pipeline/plugin/server/watchdog.ts:373` sets `retainForWarmRecheck` with `budget?.budgetExhausted !== true && budget?.hardCapReached !== true`, releasing snapshots at R2 `budgetExhausted` before a user-authorized R3 `extraRound: true` warm reuse.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:451` defines `auditLeaseTurn` which relies solely on `filterDirtyPorcelainText` and does not exempt tracked ephemeral scratch paths.
- `skills/paseo-pipeline/hooks/tool-guard-hook.mjs:239` defines `findRunningReviewForWorktree` to block parent edits during running reviews, but has no corresponding guard denying unleased parent edits while child leases are running.
- `skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs:88` defines `evaluateRangeGate` without checking whether a bound `openspec` change directory still exists unarchived in `targetSha` during raw `git merge` into `<default>`.
- `skills/paseo-pipeline/lib/openspec.mjs:763` emits `contract_scope_override` (and line `783` emits `contract_change_oversized`) on every `checkContractStructure` call rather than only on explicit binding/amend/CLI invocations.
- `skills/paseo-pipeline/lib/scorecard.mjs:61` defines `summarizeUsageRows` deduplicating cumulative cost per `${branch}::${agentId}` rather than unique `agentId`, and omits `PARTIAL` status when non-USD providers exist.
- `skills/paseo-pipeline/lib/scorecard.mjs:339` increments `waveDispatch.queuedDag` on `event === 'wave_dispatch'` enqueue rows in addition to `same_worktree_lease_admitted` admission rows at line `351`, and does not filter by `--repo` or report branch-deduped delegation rate.
- `skills/paseo-pipeline/lib/review-record.mjs:284` releases detached snapshots at R2 `budgetExhausted` (`!budgetExhausted && !hardCapReached`) instead of retaining until `hardCapReached`.
