# Tier 2 Tasks

<!--
  ADR-0019 cohesive slicing rules (1 Change = 1 feat/* worktree):
  - Change level: one vertical user-visible loop (target <=5 tasks, <=15 source files; split larger efforts into sequential Changes).
  - Task level: explicit file paths only (no directories), cohesive vertical behavior (never split by horizontal layer or review-fix).
  - No pseudo closure or openspec/-only tasks (run `tier2-verify <base> --closure` instead).
  - Only when opting into `--strict-tdd`: keep `ceshi` acceptance test files (e.g. `*.acceptance.test.*`) disjoint from implementer Write scopes.
  - Fill `baseline-facts.md` `## Verified Code Facts` before running `bind-change`.
-->

## 1. <Phase 1：共享契约 / 核心链路>

- [ ] 1.1 T-01 <一句话目标：改什么、改完什么用户可见行为可用>
  - Depends on: none
  - Write scope: path/to/file.mjs, path/to/file.test.mjs
  - Entry: CLI `node path/to/file.mjs`
  - Verify with: node --test path/to/file.test.mjs
  - Scenarios: SCEN-CAP-01

## 2. <Phase 2：复用接入 / 端到端闭环（可选）>

- [ ] 2.1 T-02 <一句话目标>
  - Depends on: T-01
  - Write scope: path/to/next.mjs, path/to/next.test.mjs
  - Entry: CLI `node path/to/next.mjs`
  - Verify with: node --test path/to/next.test.mjs
  - Scenarios: SCEN-CAP-02
