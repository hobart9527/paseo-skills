## ADDED Requirements

### Requirement: Calibrated Scorecard v2 Metrics and Zero-Side-Effect CLI Telemetry
`scorecard.mjs` SHALL keep all legacy JSON keys while adding calibrated D2 concurrency, D3 warm reuse/incremental verify/`recent48h`, D4 `tier2_ship`/`leaseDiffViolations`/`unarchivedChanges`, D5 `cacheHitRate`, D6 `proofOfWorkRuns`/`powCoverageRate`, and D7 `milestoneLoc`/`featureActivation`/`zeroCallFeatures`. CLI entrypoints SHALL emit minimal telemetry via `emitTelemetry` while pure builders stay side-effect free and honor `PIPELINE_TELEMETRY=0`.

#### Scenario: SCEN-HPS-04 Scorecard v2 computes calibrated D2-D7 metrics with legacy compatibility
- **WHEN** `buildScorecard` and `renderScorecardMarkdown` evaluate telemetry and review ledger fixtures spanning overlapping leases, warm R2+ reviews, incremental verifies, `tier2_ship`, `lease_diff_violation`, both token/cache conventions, and `proof_of_work` events
- **THEN** all calibrated fields report exact values (`d2.concurrency`, `d3.reviews.warmReuseRate`, `d3.tier2Verify.incrementalVerifyRatio`, `d3.recent48h`, `d4.tier2Ship`, `d4.leaseDiffViolations`, `d4.unarchivedChanges`, `d5.cacheHitRate`, `d6.proofOfWorkRuns`, `d6.powCoverageRate`, `d7.milestoneLoc`, `d7.featureActivation`, `d7.zeroCallFeatures`) while legacy keys (`d4.mergeTrain`, `d6.humanReviewSec`, `d7.targetLoc`, D5 USD/context keys) stay intact

#### Scenario: SCEN-HPS-05 CLI entrypoints emit telemetry while pure builders and opt-out emit zero rows
- **WHEN** `runTier2Ship`, `runPlanWave`, `runEntropyGc`, and `runProofOfWork` execute with an isolated `PIPELINE_TELEMETRY_FILE`
- **THEN** each emits its corresponding event (`tier2_ship`, `plan_wave`, `entropy_gc`, `proof_of_work`); pure builders (`buildProofOfWork`, `compileWavePlan`, `runEntropyGcData`) and calls with `PIPELINE_TELEMETRY=0` emit zero telemetry rows
