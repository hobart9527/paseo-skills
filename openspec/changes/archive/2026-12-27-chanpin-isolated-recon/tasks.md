# Tier 2 Tasks

## Design Seams
- **Reused owners:** `config.ts` (`resolveReadOnlyModeForProvider`, `filterDirtyPorcelainText`, `readTaskGuard`), `scheduler.ts` (`openOrCreateWorktreeWorkspace`, `archiveWorkspaceSafe`, `captureDirtyBaseline`, `dispatchReadOnlyWorker`), `watchdog.ts` (`auditLeaseTurn`, `maybeWakeReaderBatchComplete`, `reapOrphanManagedWorkspaces`), `guards.ts` (`checkAdmission`, `isSafeReadOnlyShellCommand`), `bash-guard.mjs` (`assessBashWriteEscape`), `entropy-gc.mjs` (`isTmpReviewSnapshot`).
- **Shared interface / seam:**
  - `config.ts#resolveIsolatedReconMode(providerOrPair)` — returns `"full-access"` for `antigravity`/`codex`, `"bypassPermissions"` for `claude`, else `resolveReadOnlyModeForProvider(...)`.
  - `state.ts#TrackedAgentRecord` — adds optional `readerSnapshotWorktree`, `readerSnapshotWorkspaceId`, `readerSourceWorktree`, `readerBaselineHashes`, `readerBaselineDirty`.
  - `watchdog.ts#collectChangedFilesAgainstBaseline` — shared dirty-diff helper used by both `auditLeaseTurn` and `auditReaderTurn`; `finalizeReaderSettlement` handles idempotent snapshot audit + cleanup (`cleaningReaderBatches` Set) + parent wake.
- **Out of scope:** Changing `policy.json#readOnlyModeByProvider`, adding new `.ts` files under `plugin/server/`, touching `docs/ARCHITECTURE.md`, merging/pushing/reloading Paseo.

## 1. Wave 0 — Core Guards & Isolated Recon Control Plane (parallel)

- [x] 1.1 T-01 Upgrade fail-closed `isSafeReadOnlyShellCommand`, block non-readers from `recon:` snapshots, add literal `cd` tracking in `bash-guard.mjs`, and extend `entropy-gc.mjs` for `paseo-recon-*`
  - Wave: 0 (parallel with T-02)
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/lib/entropy-gc.mjs
  - Entry: `node --test skills/paseo-pipeline/test/chanpin-isolated-recon.test.mjs`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/entropy-gc.test.mjs
  - Scenarios: SCEN-CIR-03, SCEN-CIR-04, SCEN-CIR-05

- [x] 1.2 T-02 Implement clean-worktree detached `paseo-recon-*` snapshot isolation, dirty-worktree zero-dirty audit, idempotent batch cleanup, orphan workspace reaper protection, and shared `collectChangedFilesAgainstBaseline` helper
  - Wave: 0 (parallel with T-01)
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/index.server.ts
  - Entry: `node --test skills/paseo-pipeline/test/chanpin-isolated-recon.test.mjs`
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/chain-invariants.test.mjs
  - Scenarios: SCEN-CIR-01, SCEN-CIR-02, SCEN-CIR-03

## 2. Wave 1 — Verification Tests & Doc Alignment

- [x] 2.1 T-03 Add `chanpin-isolated-recon.test.mjs` covering `SCEN-CIR-01..06` (including all 8 real `68ee2024` commands), update `SCEN-RPA-01` multiline expectation, and align `SKILL.md`, `OVERVIEW.md`, and `harness-principles-and-north-star.md` within D7 `productionLoc <= 13312`
  - Wave: 1 (after Wave 0)
  - Depends on: T-01, T-02
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/test/chanpin-isolated-recon.test.mjs, skills/paseo-pipeline/test/readonly-permission-autoapprove.test.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/architecture/harness-principles-and-north-star.md
  - Entry: `bash skills/paseo-pipeline/test/run-all.sh`
  - Verify with: node --test skills/paseo-pipeline/test/chanpin-isolated-recon.test.mjs && node --test skills/paseo-pipeline/test/readonly-permission-autoapprove.test.mjs
  - Scenarios: SCEN-CIR-01, SCEN-CIR-02, SCEN-CIR-03, SCEN-CIR-04, SCEN-CIR-05, SCEN-CIR-06
