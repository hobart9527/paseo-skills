# Tier 2 Tasks

<!--
  Phase 0 (P0 safety bleeding stop + unblock multi-slice SDD deadlock).
  4 disjoint vertical micro-slices (<=5 source files each, no directory scopes, no pseudo closure task).
  ceshi acceptance tests live in skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs (disjoint from implementer scopes).
-->

## 1. Guard & Security Boundaries

- [x] 1.1 T-01 Fix cross-worktree Write/Edit escape, `**` glob regex, Bash worker escapes, `orchestrator_direct_code_edit` false positives, and hook read-only failover `modeId`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/hook-core.mjs, skills/paseo-pipeline/hooks/tool-guard-hook.mjs, skills/paseo-pipeline/lib/bash-guard.mjs
  - Entry: `skills/paseo-pipeline/hooks/tool-guard-hook.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/tool-guard-hook.test.mjs skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs
  - Scenarios: SCEN-P0-01, SCEN-P0-02, SCEN-P0-03, SCEN-P0-04

- [x] 1.2 T-02 Block plugin read-only role failover `modeId` escalation and retire permissive `NON_BEHAVIORAL_LINE` in `risk-scan.mjs`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/plugin/server/guards.ts, skills/paseo-pipeline/plugin/server/roles.json, skills/paseo-pipeline/lib/risk-scan.mjs
  - Entry: `skills/paseo-pipeline/plugin/server/guards.ts`
  - Verify with: node --test skills/paseo-pipeline/test/risk-scan.test.mjs skills/paseo-pipeline/test/plugin-control-plane.test.mjs
  - Scenarios: SCEN-P0-04, SCEN-P0-05

## 2. Verify Integrity & Multi-Slice Deadlock

- [ ] 2.1 T-03 Fix `verify-runner.mjs` value-taking flags & subpackage cwd, tighten `tier2-verify.mjs` closure `immutableTests` checks, and replace `computeContractDigest` with `computeSpecHash`
  - Depends on: none
  - Write scope: skills/paseo-pipeline/lib/verify-runner.mjs, skills/paseo-pipeline/tier2-verify.mjs
  - Entry: `skills/paseo-pipeline/tier2-verify.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/wave-b-context-verify.test.mjs skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs
  - Scenarios: SCEN-P0-06, SCEN-P0-07

- [ ] 2.2 T-04 Unblock multi-slice `ceshi` Red oracle × `land-slice` deadlock, read `dispatchSlice` context from `baseWt`, and stop unbound `ceshi` from forging `paseo-change-binding.json`
  - Depends on: T-03
  - Write scope: skills/paseo-pipeline/lib/slice-dispatch.mjs, skills/paseo-pipeline/lib/merge-ops.mjs
  - Entry: `skills/paseo-pipeline/lib/slice-dispatch.mjs`
  - Verify with: node --test skills/paseo-pipeline/test/pipeline-run.test.mjs skills/paseo-pipeline/test/openspec-sdd-ladder.test.mjs skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs
  - Scenarios: SCEN-P0-09, SCEN-P0-10, SCEN-P0-11
