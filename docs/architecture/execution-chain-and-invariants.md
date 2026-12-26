# Execution Chain & Invariants

Status: current (2026-12-26). Canonical map of the ADR-0019/0021 Direct-Worktree Golden Path and its 10 executable chain invariants (`INV-01..10`).

## Golden Path Execution Chain

```mermaid
flowchart TD
    A["change_start (feat/slug off default branch)"] --> B{"Change size / intent"}
    B -->|"lite (<=3 files)"| C["bind-change --none"]
    B -->|"spec (multi-module)"| D["prepare-author + bind-change --pending"]
    D --> E["Fill baseline-facts/specs/tasks -> bind-change"]
    C --> F{"Execution routing"}
    E --> F
    F -->|"<=3 files mechanical"| G["fast_path_inline (single writer on feat/*)"]
    F -->|">=4 files or cross-module"| H["wave_dispatch (disjoint file leases / DAG queue)"]
    F -->|"read-only recon (also on main)"| I["wave_dispatch role='chanpin' (provider readOnlyModeByProvider)"]
    H --> J["yield_turn (automatic wake, no polling)"]
    I --> J
    J --> K{"Mid-intent Phase checkpoint?"}
    K -->|"Yes (watermark only)"| L["slice_review (incremental: true)"]
    L --> F
    K -->|"All Phases committed & tasks [x]"| M["tier2-verify <base> --auto-verify --closure"]
    M --> N{"risk-scan reviewRequired?"}
    N -->|"No (PASS)"| O["Report includes proofOfWorkCommand + NEXT: line"]
    N -->|"Yes (REVIEW_REQUIRED)"| P["slice_review (heterogeneous anchasi) -> yield_turn"]
    P --> Q["On wake: wave_status (consumeReviewAgentId)"]
    Q -->|"BLOCKED (R1/R2)"| R["Fix on new SHA -> incremental verify -> warm recheck"]
    R --> P
    Q -->|"Final PASS (continuous: true)"| S["auto_ship_local_and_continue (local tier2-ship --cleanup)"]
    Q -->|"Final PASS (continuous: false/absent)"| T["ready_for_delivery_confirmation + proofOfWorkCommand"]
    O --> T
    S --> U["pre-push segmented gate (zero smuggling)"]
    T --> U
```

## Executable Chain Invariants (`INV-01..10`)

All 10 invariants are enforced in [`skills/paseo-pipeline/test/chain-invariants.test.mjs`](../../skills/paseo-pipeline/test/chain-invariants.test.mjs) and run on every `bash skills/paseo-pipeline/test/run-all.sh`.

| ID | Invariant | Enforced Test (`chain-invariants.test.mjs`) | North-Star Dimension |
|---|---|---|---|
| `INV-01` | Read-only mode resolves from `policy.json#readOnlyModeByProvider` (`antigravity: plan`, `claude: plan`, `codex: auto`) and never emits invalid `read-only` for verified providers | `SCEN-W2A4-01 INV-01 provider-aware read-only mode SSOT across scheduler, guards, hook, and verified mode catalog` | D2 / D4 |
| `INV-02` | Batch `wave_dispatch` total failure (`0` dispatched, `0` queued, `>=1` failed) fails closed with `isError: true`, `ok: false`, `stage: "batch-dispatch-failed"` | `SCEN-W2A4-02 INV-02 batch wave_dispatch total failure returns fail-closed error` | D2 / D4 |
| `INV-03` | `pre-push` partitions multi-Change pushes into contiguous zero-gap segments and blocks unreviewed high-risk commits before or after signed merges | `SCEN-W2A4-03 INV-03 segmented pre-push passes valid multi-Change pushes and blocks smuggling` | D3 / D5 |
| `INV-04` | `tier2-verify --auto-verify --closure` emits `proofOfWorkCommand` in JSON and `NEXT:` stdout on `PASS` only (omitted in `--working-tree` / non-closure modes) | `SCEN-W2A4-04 INV-04 tier2-verify surfaces proofOfWorkCommand on closure PASS only` | D6 |
| `INV-05` | `wave_dispatch` returns `{ nextAction: "yield_turn", resume: "automatic", requiresUserInput: false }` whenever work is scheduled or queued | `SCEN-W2A4-05 INV-05..07 yield_turn handoff, pending-spec lock, and entropy-gc safety` | D1 / D2 |
| `INV-06` | `bind-change --pending` blocks non-`openspec/` writes until spec validation binds the change | `SCEN-W2A4-05 INV-05..07 yield_turn handoff, pending-spec lock, and entropy-gc safety` | D3 / D5 |
| `INV-07` | `entropy-gc` dry-run and `--apply` never delete dirty/unmerged worktrees or local branches | `SCEN-W2A4-05 INV-05..07 yield_turn handoff, pending-spec lock, and entropy-gc safety` | D4 / D7 |
| `INV-08` | Consuming a final `PASS` review on a `continuous: true` Change returns `auto_ship_local_and_continue` with local-only `tier2-ship` (no `git push`) | `SCEN-W2A4-06 INV-08..10 review consumption completion contracts and read-only SSOT lockstep` | D1 / D3 |
| `INV-09` | Consuming a final `PASS` review on a non-continuous Change returns `ready_for_delivery_confirmation` and `proofOfWorkCommand` | `SCEN-W2A4-06 INV-08..10 review consumption completion contracts and read-only SSOT lockstep` | D3 / D6 |
| `INV-10` | `policy.json`, `lib/hook-core.mjs`, and `plugin/server/config.ts` stay in lockstep on `readOnlyModeByProvider` | `SCEN-W2A4-06 INV-08..10 review consumption completion contracts and read-only SSOT lockstep` | D7 / D8 |

## 3-Layer Defense Model

1. **Layer 1 — Static Chain Invariants (`run-all.sh`):** Deterministic unit/integration tests in `chain-invariants.test.mjs` and `harness-p0-safety.acceptance.test.mjs` catch SSOT drift, fail-open batch errors, smuggling escapes in `pre-push`, and missing completion handoffs on every local run.
2. **Layer 2 — Provider Capability Contract (`inspect_provider`):** Mapped mode IDs in `policy.json#readOnlyModeByProvider` are asserted against empirically verified Paseo provider catalogs (`antigravity`, `claude`, `codex` on `v0.22.4`) so non-existent modes like `read-only` are rejected before runtime dispatch.
3. **Layer 3 — Runtime Telemetry & D8 Replay (`scorecard`):** Live execution events (`wave_plan`, `change_turn_audit`, `slice_review`, `tier2_verify`, `tool_guard`) feed `pipeline-run.mjs scorecard` (scoped to current git repo by default, `--all-repos` for global, excluding fixture/test rows) alongside deterministic `plan-wave` Diamond-DAG compilation and runtime `validateWaveDag` / Critical-Path fair-share / cascade-blocking guards.
