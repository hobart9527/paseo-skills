# Current Architecture Entry

Status: current (2026-12-25). Read these sources in order:

1. **Runtime rules (authoritative):** `~/.claude/CLAUDE.md` + [`skills/paseo-pipeline/SKILL.md`](../skills/paseo-pipeline/SKILL.md)
2. **Principles, benchmarks & 8-dimension north star:** [`docs/architecture/harness-principles-and-north-star.md`](architecture/harness-principles-and-north-star.md)
3. **Golden Path execution chain & 10 executable invariants:** [`docs/architecture/execution-chain-and-invariants.md`](architecture/execution-chain-and-invariants.md)
4. **Lean contract format:** [`docs/tier2-contract.md`](tier2-contract.md)
5. **Why / decision history:** [`docs/adr/README.md`](adr/README.md), especially [`ADR-0015`](adr/0015-single-micro-slice-track-and-pruning-discipline.md), [`ADR-0016`](adr/0016-tier2-progressive-sdd-ladder-and-plugin-closure.md), [`ADR-0017`](adr/0017-golden-path-hardening-async-review-and-pruning.md), [`ADR-0018`](adr/0018-sdd-separation-of-powers-and-immutable-red-oracle.md), [`ADR-0019`](adr/0019-direct-worktree-golden-path-and-lease-concurrency.md), [`ADR-0020`](adr/0020-intent-scoped-golden-path-and-watermarked-review.md), and [`ADR-0021`](adr/0021-golden-path-scheduler-and-pruning.md)
6. **Host control plane:** [`skills/paseo-pipeline/plugin/OVERVIEW.md`](../skills/paseo-pipeline/plugin/OVERVIEW.md) + canonical policy [`skills/paseo-pipeline/plugin/server/policy.json`](../skills/paseo-pipeline/plugin/server/policy.json) (5 Golden Path tools; provider-aware `readOnlyModeByProvider`; legacy `slice_dispatch`/`MergeTrain` retired in W2-A2; unified `<gitDir>/paseo-change-state.json`; zero-conflict `<commonGitDir>/paseo-repo-map.md`; `pipeline-run.mjs entropy-gc`)
7. **Role routing:** `~/.paseo/task-routing.md` + [`skills/paseo-pipeline/plugin/server/roles.json`](../skills/paseo-pipeline/plugin/server/roles.json)

Historical snapshots live under [`docs/history/`](history/), including the retired Tier 0–3 whitepaper [`task-orchestration-architecture.md`](history/task-orchestration-architecture.md). Do not implement mechanisms from historical docs.
