## ADDED Requirements

### Requirement: Closure `PASS` `proofOfWorkCommand` Surfacing
`tier2-verify.mjs` SHALL emit `proofOfWorkCommand` in both the JSON report and human stdout (`NEXT: <cmd>`) when `verdict === 'PASS' && !workingTreeMode && closureRequested`, without altering the `nextActions` array.

#### Scenario: SCEN-W2A4-04 `tier2-verify` surfaces `proofOfWorkCommand` on closure PASS only
- **WHEN** `tier2-verify --auto-verify --closure` finishes with `verdict === 'PASS'` on a clean committed zero-review branch, versus `--working-tree` mode or when closure is not requested (`skills/paseo-pipeline/tier2-verify.mjs:496`)
- **THEN** the closure `PASS` JSON report contains `proofOfWorkCommand` and stdout prints `NEXT: node "$PIPELINE_HOME/pipeline-run.mjs" proof-of-work <base>` with `nextActions` left unchanged, while `--working-tree` and non-closure runs omit `proofOfWorkCommand`
