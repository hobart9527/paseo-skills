# Tier 2 Tasks

## 1. Red acceptance oracle

- [x] 1.1 T-01 ceshi: Exercise registered lifecycle hooks with isolated state and real temporary worktrees; stub only external notification and stop boundaries. Reproduce ordinary denial and verify managed and review exclusions without changing existing tests.
  - Depends on: none
  - Write scope: skills/paseo-pipeline/test/ordinary-session-concurrency.test.mjs
  - Entry: CLI `node --test skills/paseo-pipeline/test/ordinary-session-concurrency.test.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/ordinary-session-concurrency.test.mjs
  - Scenarios: SCEN-HH-11, SCEN-HH-12, SCEN-HH-13, SCEN-HH-14

## 2. Shared admission policy and lifecycle integration

- [ ] 2.1 T-02 gongbu: Distinguish managed provenance from writer capability in the shared admission owner. Integrate all three paths and best-effort turn warning, preserve existing records, and sync plugin and skill documentation.
  - Depends on: T-01
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/server/state.ts, skills/paseo-pipeline/plugin/index.server.ts, skills/paseo-pipeline/plugin/OVERVIEW.md, skills/paseo-pipeline/SKILL.md
  - Entry: Plugin `skills/paseo-pipeline/plugin/index.server.ts` lifecycle hooks
  - Verify with: npm --prefix skills/paseo-pipeline/plugin run typecheck && node --test skills/paseo-pipeline/test/ordinary-session-concurrency.test.mjs skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-HH-11, SCEN-HH-12, SCEN-HH-13, SCEN-HH-14
