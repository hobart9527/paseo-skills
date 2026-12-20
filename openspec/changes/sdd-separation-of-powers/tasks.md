# Tier 2 Tasks

## 0. Immutable Red Oracle (`ceshi`)

- [x] 0.1 T-00 Write failing Red acceptance tests covering SCEN-SOP-01 through SCEN-SOP-07
  - Depends on: none
  - Write scope: skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs
  - Entry: `node --test skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs`
  - Verify with: `node --test skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs`
  - Scenarios: SCEN-SOP-01, SCEN-SOP-02, SCEN-SOP-03, SCEN-SOP-04, SCEN-SOP-05, SCEN-SOP-06, SCEN-SOP-07

## 1. Core Spec Freeze, Closure & Red/Immutable-Test Gates

- [x] 1.1 T-01 Enforce Spec-Before-Code, frozen `specHash` binding, and hard SCEN closure
  - Depends on: T-00
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/tier2-verify.mjs
  - Entry: `node skills/paseo-pipeline/pipeline-run.mjs bind-change` / `tier2-verify --closure`
  - Verify with: `node --test skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs`
  - Scenarios: SCEN-SOP-01, SCEN-SOP-04

- [x] 1.2 T-02 Implement `ceshi` Red slice dispatch/landing, Red-before-code gate, and `immutableTests` locking
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/lib/merge-ops.mjs
  - Entry: `node skills/paseo-pipeline/pipeline-run.mjs dispatch-slice` / `land-slice`
  - Verify with: `node --test skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs skills/paseo-pipeline/test/rw-scope-and-audit.test.mjs`
  - Scenarios: SCEN-SOP-02, SCEN-SOP-03

- [ ] 1.3 T-03 Enforce orchestrator direct-edit lock and block AI self-signed `HUMAN_ACCEPT`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/review-record.mjs, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/lib/bash-guard.mjs, skills/paseo-pipeline/hooks/tool-guard-hook.mjs
  - Entry: `skills/paseo-pipeline/hooks/tool-guard-hook.mjs` / `pipeline-run.mjs record-review`
  - Verify with: `node --test skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs skills/paseo-pipeline/test/tool-guard-hook.test.mjs skills/paseo-pipeline/test/pipeline-run.test.mjs`
  - Scenarios: SCEN-SOP-05, SCEN-SOP-06

## 2. Plugin Control Plane, Test Alignment & SSOT Docs

- [ ] 2.1 T-04 Expose `ceshi` in plugin `slice_dispatch`, `immutableTests` in `wave_status`, and align existing tests
  - Depends on: T-02, T-03
  - Write scope: skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/plugin/server/config.ts, skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs, skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Entry: `skills/paseo-pipeline/plugin/server/tools.ts`
  - Verify with: `bash skills/paseo-pipeline/test/run-all.sh`
  - Scenarios: SCEN-SOP-02, SCEN-SOP-04, SCEN-SOP-07

- [ ] 2.2 T-05 Record ADR-0018 and sync runtime docs and `paseo-tier2` schema
  - Depends on: T-04
  - Write scope: skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/openspec-schema-tier2/schema.yaml, docs/tier2-contract.md, docs/ARCHITECTURE.md, docs/adr/0018-sdd-separation-of-powers-and-immutable-red-oracle.md, docs/adr/README.md
  - Entry: `docs/ARCHITECTURE.md` / `skills/paseo-pipeline/SKILL.md`
  - Verify with: `bash skills/paseo-pipeline/test/run-all.sh`
  - Scenarios: SCEN-SOP-07
