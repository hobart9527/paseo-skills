# Tier 2 Tasks

<!--
  单微切片任务契约：每项必须含 ID（如 T-01）、Write scope、Entry、Verify with 与 Scenarios。
  按真实依赖填写 Depends on（不要人为串联无关任务）；任务应绑定一个 OpenSpec change，
  并由 dispatch-slice --change <name> --task <T-id> 传入执行者。契约在实现期间保持冻结。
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
