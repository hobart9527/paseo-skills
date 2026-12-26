# Tier 2 Tasks

## Design Seams
- **Reused owners:** `plugin/server/scheduler.ts` (`archiveWorkspaceSafe`, `prepareWorkerSession`), `plugin/server/tools.ts` (`change_start`, `slice_review`), `plugin/server/watchdog.ts` (`startWatchdog`), `lib/merge-ops.mjs` (`runTier2Ship`, `archivePaseoWorkspaces`), `lib/entropy-gc.mjs` (`runEntropyGcData`), `lib/scorecard.mjs` (`matchesRepoFilter`).
- **Shared interface / seam:** `openOrCreateWorktreeWorkspace(paseo, { wtRoot, primaryRoot, title?, background? })` returns a Paseo workspace handle attached to primary `projectId` (or falls back to `paseo.workspaces.open`); `reapOrphanManagedWorkspaces(store, paseo)` archives missing-dir derived pipeline workspaces; `archivePaseoWorkspaces(dirs)` is shared by `merge-ops.mjs` and `entropy-gc.mjs`.
- **Out of scope:** No new `.ts` files under `plugin/server/`, no `docs/ARCHITECTURE.md` edits, no `git push`/merge into `main`, no Paseo plugin reload/daemon restart, and no net production LOC increase above `13,333`.

## 1. Wave 1 — Disjoint Control Plane & CLI Exit Lifecycle

- [ ] 1.1 T-01 Add zero-zombie `openOrCreateWorktreeWorkspace` and `reapOrphanManagedWorkspaces` in plugin server
  - Wave: 1
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/plugin/server/scheduler.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/watchdog.ts
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck
  - Scenarios: SCEN-WWL-01, SCEN-WWL-02

- [ ] 1.2 T-02 Complete `tier2-ship --cleanup`, `entropy-gc` baseline/scratch cleanup, and scorecard repo folding
  - Wave: 1
  - Depends on: none
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/lib/entropy-gc.mjs, skills/paseo-pipeline/lib/scorecard.mjs
  - Verify with: node --test skills/paseo-pipeline/test/scorecard-and-pow.test.mjs skills/paseo-pipeline/test/harness-parity-scorecard-v2.test.mjs
  - Scenarios: SCEN-WWL-03, SCEN-WWL-04, SCEN-WWL-05

## 2. Wave 2 — Lifecycle Verification Tests & Documentation Alignment

- [ ] 2.1 T-03 Add `SCEN-WWL-01..06` tests and align lifecycle docs within D7 LOC budget
  - Wave: 2
  - Depends on: T-01, T-02
  - Role: gongbu
  - Write scope: skills/paseo-pipeline/test/worktree-workspace-lifecycle.test.mjs, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/plugin/OVERVIEW.md, docs/architecture/harness-principles-and-north-star.md
  - Verify with: PIPELINE_TELEMETRY_FILE=/tmp/paseo-wwl-verify.jsonl node --test skills/paseo-pipeline/test/worktree-workspace-lifecycle.test.mjs
  - Scenarios: SCEN-WWL-01, SCEN-WWL-02, SCEN-WWL-03, SCEN-WWL-04, SCEN-WWL-05, SCEN-WWL-06
