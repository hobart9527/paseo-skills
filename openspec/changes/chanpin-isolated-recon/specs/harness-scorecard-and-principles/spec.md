## ADDED Requirements

### Requirement: Doc Alignment, Zero New Server TS Files, and D7 LOC Ceiling
Documentation (`SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`) SHALL reflect isolated `paseo-recon-*` recon snapshots, dirty-worktree zero-dirty audit, upgraded `isSafeReadOnlyShellCommand`, and `bash-guard.mjs` `cd` tracking with valid links and all prior doc invariants intact, without modifying `docs/ARCHITECTURE.md`, adding `.ts` files under `plugin/server/`, or exceeding D7 `productionLoc <= 13312`.

#### Scenario: SCEN-CIR-06 Docs aligned, zero new server TS files, and D7 productionLoc within budget
- **WHEN** documentation, server TypeScript inventory, and `scorecard --days 7 --json` are verified on `feat/chanpin-isolated-recon`
- **THEN** all links in `SKILL.md`, `OVERVIEW.md`, and `harness-principles-and-north-star.md` resolve, all existing doc-alignment assertions and `marks missing signals UNVERIFIED` remain preserved, `docs/ARCHITECTURE.md` is untouched, zero new `.ts` files exist under `skills/paseo-pipeline/plugin/server/`, and `d7.productionLoc <= 13312`
