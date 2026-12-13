# Tier 2 Tasks

<!--
  格式由 lib/tasks.mjs 定义：每项必须含 ID（如 T-01）、Write scope、Entry、Verify with 与 Scenarios。
  按真实依赖填写 Depends on（不要人为串联无关任务）；默认串行，出现 2–4 条 Write scope 无重叠且接口已冻结的独立垂直轨道时可用 fanout 或 Tier 2 并发；若达到 >=3 条独立轨道且 weightedSpeedup >=1.6（或 >=2 路且加速比 >=1.8），补充 proposal.md 并升级 /paseo-pipeline。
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
