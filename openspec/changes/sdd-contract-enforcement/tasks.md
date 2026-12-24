# Tier 2 Tasks

## Design Seams
- **Reused owners:** `lib/openspec.mjs` (binding schema, task parser, contract check, closure), `lib/hook-core.mjs` (`evaluateWriteBoundary`), `pipeline-run.mjs` (`bind-change`), `plugin/server/tools.ts` (`change_start`).
- **Shared interface / seam:** `paseo-change-binding.json` optional `pendingSpec: true` flag written via `bind-change <name> --pending` and cleared on full `bind-change <name>`.
- **Out of scope:** No new OpenSpec artifact files (keep 3-file lean `paseo-tier2` layout); do not break existing `--adopt-existing` flow on cleared/non-pending branches.

## 1. Phase 1: Contract-Before-Code Lock (`pendingSpec`) & Guard Enforcement

- [x] 1.1 T-01 Add `pendingSpec` support to `openspec.mjs`, `pipeline-run.mjs`, `hook-core.mjs`, and `plugin/server/tools.ts`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/pipeline-run.mjs, skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/plugin/server/tools.ts, skills/paseo-pipeline/test/sdd-contract-enforcement.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs bind-change`, Hook `node skills/paseo-pipeline/hooks/tool-guard-hook.mjs`, Plugin `change_start`
  - Verify with: node --test skills/paseo-pipeline/test/sdd-contract-enforcement.test.mjs skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs
  - Acceptance: Run `change_start({ size: "spec" })` in test harness, confirm `pendingSpec: true` blocks `src/` edit and clears cleanly after `bind-change`.
  - Scenarios: SCEN-SCE-01, SCEN-SCE-02

## 2. Phase 2: Templates, UI Acceptance Closure & Reviewer Contract Fidelity

- [x] 2.1 T-02 Upgrade `paseo-tier2` templates/schema, parse `Acceptance:`, enforce UI `evidence.json`/waiver in `checkSpecClosure`, and update `tier2-reviewer-brief.md` + `docs/tier2-contract.md` + `SKILL.md`
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/lib/openspec.mjs, skills/paseo-pipeline/openspec-schema-tier2/schema.yaml, skills/paseo-pipeline/openspec-schema-tier2/templates/spec.md, skills/paseo-pipeline/openspec-schema-tier2/templates/tasks.md, docs/tier2-reviewer-brief.md, docs/tier2-contract.md, skills/paseo-pipeline/SKILL.md, skills/paseo-pipeline/test/sdd-contract-enforcement.test.mjs
  - Entry: CLI `node skills/paseo-pipeline/pipeline-run.mjs contract-check` & `node skills/paseo-pipeline/brief.mjs tier2-review`
  - Verify with: bash skills/paseo-pipeline/test/run-all.sh && npm --prefix skills/paseo-pipeline/plugin run typecheck
  - Acceptance: Verify rendered `brief.mjs tier2-review` contains Contract Fidelity P1 rule and `checkSpecClosure` enforces UI acceptance evidence/waiver.
  - Scenarios: SCEN-SCE-03, SCEN-SCE-04, SCEN-SCE-05
