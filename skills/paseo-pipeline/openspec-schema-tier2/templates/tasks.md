# Tier 2 Tasks

<!--
  Two-layer slicing protocol:
  - Change level: one coherent goal per change (target <=5 implementation tasks, <=15 source files).
  - Slice level: explicit file paths only (no directories), <=5 source files, <=1 monolith (>1500 LOC).
    Add `Scope-reason: <>=15 chars>` only when a slice is genuinely inseparable.
  - No pseudo closure or openspec/-only tasks (run `tier2-verify <base> --closure` instead).
  - Keep `ceshi` acceptance test files (e.g. `*.acceptance.test.*`) disjoint from implementer Write scopes.
  - Fill `baseline-facts.md` `## Verified Code Facts` before running `bind-change`.
-->

## 1. <任务组名>

- [ ] 1.1 T-01 <一句话目标：改什么、改完什么行为可用>
  - Depends on: none
  - Write scope: path/to/file.mjs, path/to/file.test.mjs
  - Entry: CLI `node path/to/file.mjs`
  - Verify with: node --test path/to/file.test.mjs
  - Scenarios: SCEN-CAP-01

## 2. <任务组名>

- [ ] 2.1 T-02 <一句话目标>
  - Depends on: T-01
  - Write scope: path/to/next.mjs, path/to/next.test.mjs
  - Entry: CLI `node path/to/next.mjs`
  - Verify with: node --test path/to/next.test.mjs
  - Scenarios: SCEN-CAP-02
