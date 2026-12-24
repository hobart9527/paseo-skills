# Baseline Facts

- Generated: 2026-12-24 | Change: `sdd-contract-enforcement` | Branch: `feat/sdd-contract-enforcement` | Base: `main` (`9f9b3d5`)

## Existing Capabilities

- `harness-hardening` (`openspec/specs/harness-hardening/spec.md`)
- `sdd-contract-ladder` (`openspec/specs/sdd-contract-ladder/spec.md`)
- `sdd-separation-of-powers` (`openspec/specs/sdd-separation-of-powers/spec.md`)
- `living-spec-constitution` (`openspec/specs/living-spec-constitution/spec.md`)

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/tools.ts:327-340`: `change_start({ size: 'spec' })` calls `prepare-author --scaffold` but writes NO binding marker to `paseo-change-binding.json`, leaving non-`openspec/` edits completely unlocked before `bind-change`.
- `skills/paseo-pipeline/lib/hook-core.mjs:330-342`: `evaluateWriteBoundary` only blocks non-`openspec/` edits when `binding.mode === 'openspec' && binding.strictTdd === true`, never when `pendingSpec: true`.
- `skills/paseo-pipeline/lib/openspec.mjs:23-85`: `readChangeBinding` and `writeChangeBinding` do not preserve a `pendingSpec` flag.
- `skills/paseo-pipeline/pipeline-run.mjs:100-188`: `bind-change` supports `--none`, `--clear`, `--strict-tdd`, and `--adopt-existing` (which can bypass `SPEC_AFTER_CODE` even after a `size='spec'` change started upfront).
- `skills/paseo-pipeline/lib/openspec.mjs:415-445`: `parseTier2Tasks` parses `Depends on:`, `Write scope:`, `Entry:`, `Verify with:`, `Scenarios:`, `Deferred:`, `Scope-reason:`, but not `Acceptance:`.
- `skills/paseo-pipeline/lib/openspec.mjs:866-937`: `checkSpecClosure` checks `specHash`, unchecked tasks, `SCEN-*` test traces (or `evidence.json`), and `immutableTests`, but does not enforce `pendingSpec` completion or UI `Acceptance:` evidence.
- `skills/paseo-pipeline/openspec-schema-tier2/templates/{spec,tasks}.md` & `schema.yaml`: lack `## Design Seams`, `Acceptance:`, explicit black-box `WHEN/THEN` rules forbidding internal component-name restatements, and negative/retirement invariant guidance.
- `docs/tier2-reviewer-brief.md:22-36`: audits `Spec-Conformance` and `Oracle fidelity` but does not explicitly flag white-box `spec.md` restatements or missing negative invariants as `P1 BLOCKED`.

## Affected Existing Tests

- `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs` (`change_start`, `evidence.json`, `--adopt-existing`)
- `skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs` (`contract-check`, `bind-change`)
- `skills/paseo-pipeline/test/brief.test.mjs` (`tier2-review` brief rendering)
- `skills/paseo-pipeline/test/tool-guard-hook.test.mjs` (`evaluateWriteBoundary`)
