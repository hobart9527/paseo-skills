# Tier 2 Tasks

## Design Seams
- **Reused owners:** review records, watchdog, wave_status, existing busy-wait guard.
- **Shared interface / seam:** successful slice_review yields; notification identifies one reviewer attempt for validated result consumption.
- **Out of scope:** provider changes, queue mutation, review policy changes, deployment.

## 1. Async reviewer handoff

- [x] 1.1 T-01 Yield the parent turn after dispatch, deliver a recoverable wake and return current results once
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs, skills/paseo-pipeline/test/plugin-control-plane.test.mjs, skills/paseo-pipeline/SKILL.md
  - Entry: Plugin `slice_review`, `wave_status` and reviewer completion hooks
  - Verify with: node --test skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs && node skills/paseo-pipeline/pipeline-run.mjs tier2-verify main --auto-verify --closure
  - Acceptance: Dispatch against real Git worktrees; exercise delayed and duplicate delivery, failed send recovery and long BLOCKED reports with only the host boundary substituted.
  - Scenarios: SCEN-RTY-01, SCEN-RTY-02, SCEN-RTY-03
