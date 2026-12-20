# Current Architecture Entry

Status: current (2026-12-20). Read these sources in order:

1. **Runtime rules (authoritative):** `~/.claude/CLAUDE.md` + [`skills/paseo-pipeline/SKILL.md`](../skills/paseo-pipeline/SKILL.md)
2. **Lean contract format:** [`docs/tier2-contract.md`](tier2-contract.md)
3. **Why / decision history:** [`docs/adr/README.md`](adr/README.md), especially [`ADR-0015`](adr/0015-single-micro-slice-track-and-pruning-discipline.md), [`ADR-0016`](adr/0016-tier2-progressive-sdd-ladder-and-plugin-closure.md), [`ADR-0017`](adr/0017-golden-path-hardening-async-review-and-pruning.md), and [`ADR-0018`](adr/0018-sdd-separation-of-powers-and-immutable-red-oracle.md)
4. **Host control plane:** [`skills/paseo-pipeline/plugin/OVERVIEW.md`](../skills/paseo-pipeline/plugin/OVERVIEW.md)
5. **Role routing:** `~/.paseo/task-routing.md` + [`skills/paseo-pipeline/plugin/server/roles.json`](../skills/paseo-pipeline/plugin/server/roles.json)

Historical snapshots live under [`docs/history/`](history/), including the retired Tier 0–3 whitepaper [`task-orchestration-architecture.md`](history/task-orchestration-architecture.md). Do not implement mechanisms from historical docs.
