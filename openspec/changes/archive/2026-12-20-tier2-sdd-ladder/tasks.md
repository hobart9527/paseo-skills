# Tier 2 Tasks

## 1. Wave 1 — Local Edge Guard Calibration & SDD Contract Kernel (Parallel)

- [x] 1.1 T-01 Calibrate Bash file-read guard, block bare `git merge slice/*` bypasses, and upgrade worker step budget to 60/90/120 tiers (`9178509`)
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/hooks/tool-output-hook.mjs, skills/paseo-pipeline/test/tool-guard-hook.test.mjs, skills/paseo-pipeline/test/tool-output-hook.test.mjs
  - Entry: Hook `node skills/paseo-pipeline/hooks/tool-guard-hook.mjs` & `node skills/paseo-pipeline/hooks/tool-output-hook.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/tool-guard-hook.test.mjs skills/paseo-pipeline/test/tool-output-hook.test.mjs
  - Scenarios: SCEN-SDD-01

- [x] 1.2 T-02 Implement branch-level contract binding, Tier 2-Spec mandatory gate, deterministic static R0 contract-check, targeted SCEN extraction, auto-checked tasks.md on land-slice, and Spec Closure gate (`6486364`)
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/tier2-verify.mjs, skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs` (`bind-change`, `contract-check`, `dispatch-slice`, `land-slice`, `tier2-verify`, `tier2-merge`)
  - Verify with: node --test skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs skills/paseo-pipeline/test/pipeline-run.test.mjs skills/paseo-pipeline/test/convergence.test.mjs
  - Scenarios: SCEN-SDD-02, SCEN-SDD-03, SCEN-SDD-04, SCEN-SDD-05, SCEN-SDD-06

## 2. Wave 2 — Reviewer SDD Injection, Plugin Silent-Empty Breaker & ADR-0016 Docs

- [x] 2.1 T-03 Inject bound OpenSpec SCEN/Invariants into `brief.mjs tier2-review`, add silent-empty-exit cooldown & `contractNone`/`boundChange` to plugin, and record ADR-0016 + updated authority docs (`55533b0`)
  - Depends on: T-02
  - Write scope: skills/paseo-pipeline/brief.mjs, skills/paseo-pipeline/plugin/server/watchdog.ts, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/plugin-control-plane.test.mjs, skills/paseo-pipeline/test/convergence.test.mjs, docs/adr/0016-tier2-progressive-sdd-ladder-and-plugin-closure.md, docs/adr/README.md, docs/tier2-contract.md, docs/tier2-reviewer-brief.md, skills/paseo-pipeline/SKILL.md
  - Entry: CLI `node skills/paseo-pipeline/brief.mjs tier2-review` & Paseo plugin `skills/paseo-pipeline/plugin`
  - Verify with: node --test skills/paseo-pipeline/test/convergence.test.mjs skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-SDD-07, SCEN-SDD-08
