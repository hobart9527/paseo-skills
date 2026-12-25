# intent-scoped-golden-path Specification Delta

## MODIFIED Requirements

### Requirement: Ordered Outer Gate (`tasks.md` closure -> `tier2-verify` -> `slice_review`)
On a bound change, final `slice_review` SHALL require checked `tasks.md` and a HEAD `tier2-verify` PASS receipt before snapshot creation; `incremental: true` bypasses these checks, and `tier2-verify` SHALL reuse cached `treeSha` receipts on unchanged trees across both outer-gate and incremental runs.

#### Scenario: SCEN-ISGP-01 Pre-review closure and verify ordering gate
- **WHEN** `slice_review` is invoked without `incremental: true` on a bound change whose `tasks.md` has unchecked tasks or whose `paseo-tier2-verify.json` receipt is missing/stale for HEAD
- **THEN** `slice_review` rejects before snapshot creation with structured stage `pre-review-tasks` or `pre-review-verify` and actionable recovery instructions; once tasks are checked and a valid HEAD verify receipt exists (or when `incremental: true` is passed for a Phase checkpoint), dispatch proceeds.

#### Scenario: SCEN-ISGP-06 Incremental and repair-round verify reuse cached receipts
- **WHEN** `tier2-verify --incremental` runs twice on the same clean commit/tree SHA with matching commands, OR runs on a single-file repair after a previous PASS on unchanged sibling scopes
- **THEN** the unchanged tree hits the cached incremental verify receipt (`verifyCached: true`) without re-running the full baseline suite, while outer-gate `tier2-verify --closure` still enforces full suite + `immutableTests` GREEN verification
