# Tier 2 Tasks

## Design Seams
- **Reused owners:** `lib/openspec.mjs` (`writeChangeBinding`, `clearChangeBinding`, `checkContractStructure`, `checkSpecClosure`), `pipeline-run.mjs` (`bind-change`), `tier2-verify.mjs` (receipt writer/cache), `lib/merge-ops.mjs` (`shaOk`), `hooks/pre-merge-commit-gate.mjs` (native gate), `plugin/server/tools.ts` (`slice_review` prechecks), `plugin/server/watchdog.ts` (Auto-continue text), `lib/risk-scan.mjs` (`scanRepo`).
- **Shared interface / seam:** Binding transition guard (`{ allowInternal = false }` reserved for post-merge/archive cleanup only); verify receipt field `closureRequested: boolean`; spec-locked Scenario bullet `- **Acceptance waiver:** <reason>=10 chars`; hard error codes `ERR_INVALID_BASELINE_FACTS`, `ERR_MISSING_DESIGN_SEAMS`, `ERR_MISSING_UI_ACCEPTANCE`, `BINDING_STATE_LOCKED`; risk trigger `lite-oversize`.
- **Out of scope:** No ban on non-pending `--adopt-existing` on genuinely unbound branches; no ban on `amend-change` (P2 deferred); no change to hard-risk domain classes in `risk-scan`.

## 1. Phase 1: Binding State Machine & Escape-Hatch Closure

- [x] 1.1 T-01 Enforce monotonic binding transitions, remove env adopt override, and clean watchdog guidance
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/plugin/server/watchdog.ts
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs bind-change`
  - Verify with: node --test skills/paseo-pipeline/test/sdd-gate-state-closure.test.mjs
  - Acceptance: Run `bind-change --none` and `--clear` on a pending/bound test worktree and confirm non-zero `BINDING_STATE_LOCKED` with binding file unchanged; confirm `PIPELINE_ALLOW_ADOPT_EXISTING=1` adopt on pending exits 48.
  - Scenarios: SCEN-GSC-01, SCEN-GSC-02

## 2. Phase 2: Non-Forgeable UI Acceptance & StrictTdd Parity

- [x] 2.1 T-02 Remove evidence-to-trace injection and `!strictTdd` exemption, require artifact files and spec-frozen waivers
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/openspec-schema-tier2/templates/spec.md, skills/paseo-pipeline/openspec-schema-tier2/templates/tasks.md
  - Entry: `node --test` exercising `checkSpecClosure`
  - Verify with: node --test skills/paseo-pipeline/test/sdd-gate-state-closure.test.mjs
  - Acceptance: Run `checkSpecClosure` against untraced SCEN with fake `command` evidence, self-written waiver, and strictTdd UI task without evidence — all fail; spec-frozen `Acceptance waiver` passes UI check.
  - Scenarios: SCEN-GSC-03, SCEN-GSC-04, SCEN-GSC-05

## 3. Phase 3: Closure-Authenticated Verify Receipts & Pre-Review Closure

- [x] 3.1 T-03 Persist `closureRequested` in receipts, guard cache hit and all outer-gate consumers, and enforce `pre-review-closure` `closure.ok`
  - Depends on: T-02
  - Write scope: skills/paseo-pipeline/tier2-verify.mjs, skills/paseo-pipeline/lib/merge-ops.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs
  - Entry: CLI `node skills/paseo-pipeline/tier2-verify.mjs` & plugin `slice_review` & native pre-push hook
  - Verify with: node --test skills/paseo-pipeline/test/sdd-gate-state-closure.test.mjs skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Acceptance: Run `tier2-verify` without closure, confirm receipt has `closureRequested: false`, is rejected by `slice_review`/`tier2-ship` prechecks for OpenSpec, and does not satisfy a cached `--closure` run.
  - Scenarios: SCEN-GSC-06

## 4. Phase 4: Verified Baseline Facts & Hard Design Seams / Acceptance

- [x] 4.1 T-04 Verify `baseline-facts` header, `path:line` existence at base, and hard-fail missing Design Seams / UI Acceptance
  - Depends on: T-03
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/openspec-schema-tier2/schema.yaml, docs/tier2-contract.md
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs bind-change` and `contract-check`
  - Verify with: node --test skills/paseo-pipeline/test/sdd-gate-state-closure.test.mjs
  - Acceptance: Run `contract-check` on missing-header, prose-only, and new-file-citing `baseline-facts.md` fixtures and on tasks missing Design Seams or UI Acceptance; all fail hard with the specified codes.
  - Scenarios: SCEN-GSC-07, SCEN-GSC-08

## 5. Phase 5: Lite Oversize Review Gating, Fixtures & Full Regression

- [x] 5.1 T-05 Enforce `lite-oversize` review trigger in `risk-scan`, update affected test fixtures and `sdd-contract-enforcement` tests, and add `sdd-gate-state-closure.test.mjs`
  - Depends on: T-04
  - Write scope: skills/paseo-pipeline/lib/risk-scan.mjs, skills/paseo-pipeline/test/sdd-gate-state-closure.test.mjs, skills/paseo-pipeline/test/sdd-contract-enforcement.test.mjs, skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs, skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs, skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs, skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs
  - Entry: `bash skills/paseo-pipeline/test/run-all.sh`
  - Verify with: bash skills/paseo-pipeline/test/run-all.sh
  - Acceptance: Full `run-all.sh` suite passes green and plugin `tsc --noEmit` reports 0 errors.
  - Scenarios: SCEN-GSC-09
