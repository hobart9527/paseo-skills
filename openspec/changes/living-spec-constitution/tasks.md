# Tier 2 Tasks

## 0. Immutable Red Oracle (`ceshi`)

- [x] 0.1 T-00 Write failing Red acceptance tests covering SCEN-LSC-01 through SCEN-LSC-04
  - Depends on: none
  - Write scope: skills/paseo-pipeline/test/living-spec-constitution.test.mjs
  - Entry: `node --test skills/paseo-pipeline/test/living-spec-constitution.test.mjs`
  - Verify with: `node --test skills/paseo-pipeline/test/living-spec-constitution.test.mjs`
  - Scenarios: SCEN-LSC-01, SCEN-LSC-02, SCEN-LSC-03, SCEN-LSC-04

## 1. Living Spec Helpers & Authoring Inventory

- [x] 1.1 T-01 Add `listExistingCapabilities` and `readProjectConstitution` in `lib/openspec.mjs` and integrate into `prepare-author`
  - Depends on: T-00
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/lib/worktree-ops.mjs
  - Entry: `node skills/paseo-pipeline/pipeline-run.mjs prepare-author`
  - Verify with: `node --test skills/paseo-pipeline/test/living-spec-constitution.test.mjs skills/paseo-pipeline/test/pipeline-run.test.mjs`
  - Scenarios: SCEN-LSC-01, SCEN-LSC-02

## 2. Brief & Worker Constitution Injection

- [x] 2.1 T-02 Inject `readProjectConstitution` into `dispatch-slice` worker briefs and `brief.mjs` (`tier2` & `tier2-review`)
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/brief.mjs
  - Entry: `node skills/paseo-pipeline/brief.mjs tier2-review` / `dispatch-slice`
  - Verify with: `node --test skills/paseo-pipeline/test/living-spec-constitution.test.mjs skills/paseo-pipeline/test/brief.test.mjs skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs`
  - Scenarios: SCEN-LSC-02

## 3. Schema/Template Guidance, Dogfood Constitution & Docs

- [x] 3.1 T-03 Update `paseo-tier2` schema/template, add `openspec/config.yaml`, and sync `docs/tier2-contract.md` and `SKILL.md`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/openspec-schema-tier2/schema.yaml, skills/paseo-pipeline/openspec-schema-tier2/templates/spec.md, openspec/config.yaml, docs/tier2-contract.md, skills/paseo-pipeline/SKILL.md
  - Entry: `openspec schema validate paseo-tier2`
  - Verify with: `bash skills/paseo-pipeline/test/run-all.sh`
  - Scenarios: SCEN-LSC-03, SCEN-LSC-04
