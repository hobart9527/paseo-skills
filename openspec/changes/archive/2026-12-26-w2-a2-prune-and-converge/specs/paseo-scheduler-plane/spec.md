## MODIFIED Requirements

### Requirement: Workspace Lifecycle Archiving & Zero-Bloat Pruning
Releasing a review snapshot or temporary worker workspace SHALL archive its Paseo workspace. `createPipelineTools` SHALL expose only the 5 Golden Path tools, strip legacy `slices` on save, prune completed records after `6h` (`24h` continuations), and clear `findingsReportSummary` on consumed terminal non-retained reviews. Production LOC in `skills/paseo-pipeline/` MUST drop at least `-1,500` from the `14,699` baseline (`<= 13,000` target).

#### Scenario: SCEN-GPS-04 Snapshot release archives workspace and routing metadata stays explicit
- **WHEN** a review snapshot finishes or fails during dispatch, OR `change_start` / `wave_status` reports orchestration state
- **THEN** `releaseSnapshotWorktree` invokes workspace archive cleanup alongside `git worktree remove` (tolerating archive errors without blocking release), and `change_start`/`wave_status` expose routing mode (`<=3` files fast-path vs delegated wave), queue depth, active leases, and reviewer reuse metadata; prod LOC strictly decreases below the 13,004 baseline

#### Scenario: SCEN-W2A2-01 Only 5 Golden Path tools exposed and legacy slices stripped
- **WHEN** `createPipelineTools(store)` is called and a `pipeline-control-state.json` containing a legacy `slices` map is loaded and saved
- **THEN** only `change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, and `wave_status` are returned with zero `slice_dispatch`/`slice_land`/`MergeTrain`, and the saved state omits `slices`.

#### Scenario: SCEN-W2A2-03 Control-state compaction and summary clearing
- **WHEN** `ControlStateStore.prune()` runs with completed reviews/leases/queue older than `6h` and continuations older than `24h`, and `wave_status({ consumeReviewAgentId })` consumes a terminal non-retained review
- **THEN** stale records are pruned and `findingsReportSummary` is cleared on the consumed review record.
