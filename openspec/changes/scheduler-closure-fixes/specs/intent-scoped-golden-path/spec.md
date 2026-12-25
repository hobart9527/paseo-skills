## MODIFIED Requirements

### Requirement: Ordered Outer Gate (`tasks.md` closure -> `tier2-verify` -> `slice_review`)
On a bound change, final `slice_review` SHALL require checked `tasks.md`, passing HEAD static `contract-check --closure`, and a HEAD verify PASS receipt before snapshot creation. R1 requires a full closure receipt; R2/R3 (`blockedRounds > 0`) MAY accept a HEAD incremental receipt when an ancestor full closure PASS receipt exists. `tier2-ship` into `main` always requires full `--closure`, and explicit `--incremental` runs MUST NOT overwrite `paseo-tier2-verify.json`.

#### Scenario: SCEN-ISGP-01 Pre-review closure and verify ordering gate
- **WHEN** `slice_review` is invoked without `incremental: true` on a bound change whose `tasks.md` has unchecked tasks or whose `paseo-tier2-verify.json` receipt is missing/stale for HEAD
- **THEN** `slice_review` rejects before snapshot creation with structured stage `pre-review-tasks` or `pre-review-verify` and actionable recovery instructions; once tasks are checked and a valid HEAD verify receipt exists (or when `incremental: true` is passed for a Phase checkpoint), dispatch proceeds.

#### Scenario: SCEN-ISGP-06 Incremental and repair-round verify reuse cached receipts
- **WHEN** `tier2-verify --incremental` runs twice on the same clean commit/tree SHA with matching commands, OR runs on a single-file repair after a previous PASS on unchanged sibling scopes
- **THEN** the unchanged tree hits the cached incremental verify receipt (`verifyCached: true`) without re-running the full baseline suite, while outer-gate `tier2-verify --closure` still enforces full suite + `immutableTests` GREEN verification

#### Scenario: SCEN-ISGP-07 R2/R3 incremental receipt acceleration without relaxing R1 or main merge gate
- **WHEN** `slice_review` is invoked at R1 (`blockedRounds === 0`) with only `paseo-tier2-verify-incremental.json`, OR at R2 (`blockedRounds > 0`) with an ancestor full closure PASS receipt plus a HEAD-matching `paseo-tier2-verify-incremental.json`
- **THEN** R1 rejects the incremental-only receipt with stage `pre-review-verify`, whereas R2 accepts the HEAD incremental receipt after HEAD static `contract-check --closure` passes; when R2 lacks a HEAD receipt but has an ancestor full closure receipt, the error message hints `--incremental` acceleration
- **AND** explicit `--incremental` verification without `--closure` MUST NOT overwrite `paseo-tier2-verify.json`, and `tier2-ship` into `main` MUST continue requiring full `--closure` verification
