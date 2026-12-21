# harness-hardening Specification Delta (Phase 0)

## ADDED Requirements

### Requirement: Narrow Slice Verification for Feature Landings
`landSlice` SHALL default to `--incremental` verification when landing a `slice/*` branch onto a non-default feature branch so unimplemented sibling `immutableTests` or `AUTO_FULL_VERIFY` do not block slice landing; full suite + all `immutableTests` GREEN verification SHALL run at feature closure (`--closure` or default branch).

#### Scenario: SCEN-P0-09 Narrow slice landing prevents multi-slice Red oracle deadlock
- **WHEN** a bound `Tier 2-Spec` feature branch has landed `ceshi` Red tests for multiple tasks and `landSlice` lands an implemented `slice/*` branch with its own passing narrow verify command onto that feature branch
- **THEN** `landSlice` passes `--incremental` to `runTier2Ship`/`runTier2Verify`, does NOT run unimplemented sibling `immutableTests` or `AUTO_FULL_VERIFY`, and lands cleanly onto the feature branch while `tier2-verify <default> --closure` still enforces full GREEN on all `immutableTests`

### Requirement: Provable Subpackage Verify Commands and Base-Worktree Context Compilation
`lib/verify-runner.mjs` SHALL accept `--prefix`, `--filter`, `--cwd`, `-C`, and `--workspace` value-taking flags in `proveVerifyCommand` and execute generated monorepo subpackage Vitest/Jest narrow commands from the subpackage cwd. `dispatchSlice` SHALL compile context, RW-Scope dependencies, and incremental verify commands from `baseWt` when present rather than `originRoot`.

#### Scenario: SCEN-P0-06 Verify-runner accepts value-taking flags and fixes subpackage cwd
- **WHEN** `proveVerifyCommand` validates commands containing `--prefix <dir>`, `--filter <pkg>`, or `--cwd <dir>` (including commands emitted by `buildNarrowTestCommandsForFiles` / `discoverIncrementalVerifyCommands` for subpackage Vitest/Jest)
- **THEN** `proveVerifyCommand` returns `ok: true` and generated subpackage narrow commands change working directory to the subpackage so relative test paths resolve cleanly

#### Scenario: SCEN-P0-10 dispatchSlice compiles context and RW-Scope from target base worktree
- **WHEN** `dispatchSlice` runs for a slice targeting a non-default feature branch whose linked worktree (`baseWt`) contains newly landed modules/exports/tests not present on `main`
- **THEN** `readScopes`, `scopeOutline`, `importedSigs`, `repoMap`, `harnessCfg`, and `discoverIncrementalVerifyCommands` are read from `baseWt` rather than `originRoot`

### Requirement: Single Risk-Scan Non-Behavioral Filter (One-In, One-Out)
`lib/risk-scan.mjs` SHALL retire the permissive `NON_BEHAVIORAL_LINE` regex and unify on `STRICT_NON_BEHAVIORAL` so arbitrary `console.log(...)` / `logger.info(...)` calls can never downgrade hard risk hits.

#### Scenario: SCEN-P0-05 Arbitrary logging calls cannot downgrade hard risk hits
- **WHEN** `scanChanges` evaluates a modified `auth` or `concurrency` file whose hunk contains `console.log(doSecretMutation())` or `logger.info(tokenValue)`
- **THEN** `reviewRequired` remains `true` with the hard risk class preserved, and the permissive `NON_BEHAVIORAL_LINE` filter is retired in favor of `STRICT_NON_BEHAVIORAL`
