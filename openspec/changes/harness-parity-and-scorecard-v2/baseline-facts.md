# Baseline Facts

- Generated: 2026-12-26T02:53:38.880Z | Change: `harness-parity-and-scorecard-v2` | Branch: `feat/harness-parity-and-scorecard-v2` | HEAD: `cfb3d4585115` | Dirty: 1 (pre-seeded `docs/architecture/harness-principles-and-north-star.md`)

## Existing Capabilities

Reuse existing capabilities via `ADDED` deltas only (preserving existing scenarios unchanged):

- `paseo-scheduler-plane` (`openspec/specs/paseo-scheduler-plane/spec.md`)
- `intent-scoped-golden-path` (`openspec/specs/intent-scoped-golden-path/spec.md`)
- `harness-scorecard-and-principles` (`openspec/specs/harness-scorecard-and-principles/spec.md`)
- `harness-hardening` (`openspec/specs/harness-hardening/spec.md`)

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/guards.ts:42` defines `ClassifiedAgentIntent` without `parentAgentId` or `via`, so `classifyCreateIntent` (`skills/paseo-pipeline/plugin/server/guards.ts:174`) drops `metaControl?.parentAgentId` and `metaControl?.via`.
- `skills/paseo-pipeline/plugin/server/guards.ts:236` checks `intent.parentAgentId && a.agentId === intent.parentAgentId && normalizeLeaseScope(intent.writeScope).length > 0` during `checkAdmission`, which never fires during `agent.create.before` because `classifyCreateIntent` omits `parentAgentId`.
- `skills/paseo-pipeline/plugin/server/guards.ts:498` builds `toolReminder` in `evaluateAgentOpenBefore` without mentioning `plan-wave`, `fromTasks: true`, or `change_start({ continuous: true })`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:632` (`auditMainSessionTurn`) suppresses `Auto-continue` at line 649 when active leases/reviews/`chanpin` readers exist, but does not check whether another active agent (`a.agentId !== agent.id`) is occupying `wt.wtRoot`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:718` emits `change_turn_audit` with `delegated: Boolean(hasBranchLeases)`, missing autonomous sub-orchestrator provenance.
- `skills/paseo-pipeline/lib/scorecard.mjs:61` (`summarizeUsageRows`) tracks token counts without aggregating `totalInputTokens`, `totalCachedInputTokens`, `totalOutputTokens`, or `cacheHitRate`.
- `skills/paseo-pipeline/lib/scorecard.mjs:125` (`computeD7Loc`) reports baseline `productionLoc: 13338` across 36 files against `targetLoc: 7000`, with no `milestoneLoc`, `featureActivation`, or `zeroCallFeatures`.
- `skills/paseo-pipeline/lib/scorecard.mjs:134` (`computeD3Reviews`) lacks `recheckAttempts`, `warmReusedCount`, and `warmReuseRate`; `buildScorecard` (`skills/paseo-pipeline/lib/scorecard.mjs:174`) and `renderScorecardMarkdown` (`skills/paseo-pipeline/lib/scorecard.mjs:372`) lack `d2.concurrency`, `d3.tier2Verify.incrementalVerifyRatio`, `d3.recent48h`, `d4.tier2Ship`, `d4.leaseDiffViolations`, `d4.unarchivedChanges`, and `d6.proofOfWorkRuns` / `powCoverageRate`.
- `skills/paseo-pipeline/lib/merge-ops.mjs:413` (`runTier2Ship`), `skills/paseo-pipeline/lib/wave-plan.mjs:124` (`runPlanWave`), `skills/paseo-pipeline/lib/entropy-gc.mjs:102` (`runEntropyGc`), and `skills/paseo-pipeline/lib/proof-of-work.mjs:378` (`runProofOfWork`) do not call `emitTelemetry`.
- `skills/paseo-pipeline/lib/hook-core.mjs:460` (`emitTelemetry`) already respects `PIPELINE_TELEMETRY=0|off|false`, `PIPELINE_TELEMETRY_FILE`, and fixture isolation.
- `skills/paseo-pipeline/plugin/server/tools.ts:912` emits `slice_review` with `reviewRound` and `reviewerReused`; `skills/paseo-pipeline/plugin/server/watchdog.ts:408` emits `review_completed` with `reviewRound` and `reviewerReused`; `skills/paseo-pipeline/plugin/server/watchdog.ts:528` emits `lease_turn_completed` with `branch`, `turnDurationMs`, and `cwd`; `skills/paseo-pipeline/plugin/server/watchdog.ts:530` emits `lease_diff_violation`.

## Affected Existing Tests

- `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs` (`SCEN-HSP-01..05`; asserts `docs/ARCHITECTURE.md` contains `2026-12-25` and `d4.mergeTrain` remains present).
- `skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs` (`SCEN-W1-06`; asserts `docs/architecture/harness-principles-and-north-star.md` matches `\*\*D5.*已采集.*AgentUsage`, `\*\*D6.*\[PLANNED`, `\*\*D8.*\[PLANNED`).
- `skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs` (`SCEN-W2A3-02`, `SCEN-W2A3-08`; asserts `toolReminder` turn-end handoff and docs keywords).
- `skills/paseo-pipeline/test/golden-path-scheduler.test.mjs` (line 708 asserts `toolReminder` includes `ADR-0021`, `fast_path_inline`, `chanpin`).
- `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs` (`SCEN-GPS-06`; asserts `change_turn_audit.delegated` is `false` without leases and `true` with branch leases).

## Project Domain Constitution

- ADR-0015 zero-bloat pruning discipline: keep `skills/paseo-pipeline/` production LOC `<= 13,338` (net `<= 0`).
- ADR-0019/0021 direct-worktree golden path: no new `.ts` files under `skills/paseo-pipeline/plugin/server/`.
- Preserve `docs/ARCHITECTURE.md` untouched (`SCEN-HSP-05` asserts `2026-12-25`).
- Pure builders (`buildProofOfWork`, `compileWavePlan`, `runEntropyGcData`) stay zero-side-effect; `emitTelemetry` only runs inside CLI entrypoints.
