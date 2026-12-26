# Tier 2 Tasks

## Design Seams
- **Reused owners:** `<existing modules/components/types reused instead of duplicated>`
- **Shared interface / seam:** `<frozen contract/type/API/props boundary between Phases>`
- **Out of scope:** `<explicit non-goals to prevent scope creep>`

<!--
  ADR-0019 / ADR-0020 cohesive slicing rules (1 Intent = 1 feat/* worktree):
  - Keep all Phases of one user intent on one feat/* worktree; stop once at the end to confirm merge + push (or pass `continuous: true` on `change_start` for intermediate Changes of a user-authorized multi-Change plan).
  - Wave-DAG planning: freeze shared contracts/interfaces in Wave 0, then dispatch disjoint modules/packages (e.g. `server` ∥ `web`) concurrently via `wave_dispatch({ tasks: [...] })` with `dependsOn` instead of serializing into 5–7 separate `change_start` branches or bundling into a single `BATCH(1)` writer.
  - Task level: explicit file paths only (no directories), cohesive vertical behavior (never split by horizontal layer or review-fix).
  - Distinguish automated `Verify with:` from real-entry `Acceptance:` (hard-required on UI tasks; UI closure needs `evidence.json` artifact evidence or a spec-frozen `Acceptance waiver:`). Multi-task changes (>=2 active tasks) MUST keep `## Design Seams`.
  - Fill `baseline-facts.md` `## Verified Code Facts` (pre-edit facts only) before running `bind-change` (non-openspec/ edits are locked while `pendingSpec: true`).
-->

## 1. <Phase 1：共享契约 / 核心链路>

- [ ] 1.1 T-01 <一句话目标：改什么、改完什么用户可见行为可用>
  - Wave: 0 (freeze shared contract)
  - Depends on: none
  - Write scope: path/to/file.mjs, path/to/file.test.mjs
  - Entry: CLI `node path/to/file.mjs`
  - Verify with: node --test path/to/file.test.mjs
  - Acceptance: <real CLI/browser E2E acceptance check matching SCEN-CAP-01>
  - Scenarios: SCEN-CAP-01

## 2. <Phase 2：复用接入 / 端到端闭环（可选）>

- [ ] 2.1 T-02 <一句话目标>
  - Wave: 1 (parallel with T-03)
  - Depends on: T-01
  - Write scope: path/to/next.mjs, path/to/next.test.mjs
  - Entry: CLI `node path/to/next.mjs`
  - Verify with: node --test path/to/next.test.mjs
  - Scenarios: SCEN-CAP-02
