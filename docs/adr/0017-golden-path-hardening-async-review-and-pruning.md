# ADR-0017: Golden-Path Hardening, Async Review & Pruning

- **Status:** Accepted (extends [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md) and [ADR-0016](0016-tier2-progressive-sdd-ladder-and-plugin-closure.md))
- **Date:** 2026-12-20
- **Scope:** `skills/paseo-pipeline/{lib/,hooks/,plugin/}`, `skills/paseo-pipeline/SKILL.md`, `README.md`, `docs/{ARCHITECTURE.md,adr/}`

## Context

Post-ADR-0016 telemetry and code auditing surfaced nine concrete gaps on the micro-slice golden path:
1. **Five golden-path failure modes / deadlocks:**
   - Bare provider cooldown key mismatch (`"codex"` vs. `"codex/gpt"`) bypassing circuit-breaker checks.
   - Stale `inTurn: true` writer leaks exhausting per-repo slots, plus `shangshu` orchestrator sessions misclassified as writers.
   - Cross-session `slice_land` ownership lockouts after parent compaction/handoff.
   - `walkRepoFiles(250)` truncation blinding RW-Scope dependency radar and JIT symbol context on large repos.
   - `boundNone.reason` typo dropping explicit Tier 2-Lite opt-out reasons on child worktree inheritance.
2. **Two high-cost friction bottlenecks:**
   - Double full Verify runs when parallel `slice/*` branches landed onto a drifted feature base in the Merge Train.
   - Four-hop manual `anchasi` review orchestration plus lingering merged `slice/*` worktrees and idle Paseo workspaces.
3. **Signal and hook pollution:** `64%` telemetry pollution from `NODE_TEST_CONTEXT` test runs writing into production JSONL, and `38%` PreToolUse friction from `assessBashFileRead` duplicating PostToolUse O(1) output compaction.

## Decision

Harden the golden path, move independent review into the plugin control plane, and prune redundant guards across ten scenarios (details in `openspec/changes/harness-hardening-and-pruning/specs/harness-hardening/spec.md`):

1. **Single-pass pre-verify drift sync (`SCEN-HH-01`):** Merge a drifted non-default feature base into an unreviewed clean `slice/*` branch before `tier2-verify` so parallel Merge Train landings run verification once instead of twice.
2. **Unbounded explicit-scope context (`SCEN-HH-02`):** Resolve explicit file/directory scope paths directly from disk so RW-Scope radar and JIT symbol outlines are never truncated by the repo-wide 250-file walk cap.
3. **Test telemetry isolation (`SCEN-HH-03`):** Suppress production `~/.paseo/harness-metrics.jsonl` writes under `NODE_TEST_CONTEXT` unless an explicit telemetry file override is supplied.
4. **Canonical + prefix cooldown matching (`SCEN-HH-04`):** Match both `provider/model` pairs and bare provider keys across CLI and plugin circuit breakers, preserving full pairs whenever profile metadata exists.
5. **Stale writer reconciliation & role hygiene (`SCEN-HH-05`):** Watchdog clears leaked `inTurn: true` locks when Paseo reports `idle`/`closed`/`error`/missing past staleness; classify `shangshu` orchestrator sessions as `"reader"`.
6. **Handoff-safe `slice_land` & dispatch rollback (`SCEN-HH-06`):** Allow a new interactive non-worker orchestrator in the same repo/feature worktree to land inactive prior-session slices; roll back newly prepared worktrees and guard files if `ws.agents.create` fails.
7. **1-hop async `slice_review` plugin tool (`SCEN-HH-07`):** Prepare detached read-only snapshots, dispatch external heterogeneous `anchasi` reviewers (honoring 1+1 budget and failover), parse/record verdicts on `agent.turn.after`, release clean snapshots, and notify the parent.
8. **Safe auto-cleanup & single-source `nextWave` (`SCEN-HH-08`):** `land-slice` emits `nextWave` from `lib/openspec.mjs#parseTier2Tasks` (removing duplicate plugin regex parsing); `MergeTrain` removes ancestor-verified `featureOnly` merged `slice/*` worktrees and archives idle local workspaces without deleting branches or touching the default branch.
9. **Prune redundant guard & dead exports (`SCEN-HH-09`):** Retire `assessBashFileRead` PreToolUse hard-deny in favor of `tool-output-hook.mjs` O(1) compaction (preserving write-escape, merge-bypass, and busy-wait blocks); remove dead `workerBudgetForRole` and `recommendedWorkerRole` exports from `lib/roles.mjs`.
10. **Binding inheritance, shift-left self-check & SSOT sync (`SCEN-HH-10`):** Fix `boundNone` reason inheritance, add pre-commit SCEN/4-baseline self-checks and aligned step-cap guidance to worker briefs, and sync `SKILL.md`, `plugin/OVERVIEW.md`, `README.md`, and `docs/ARCHITECTURE.md`.

## Kill Criteria

- **14-day check:** If `slice_review` adoption is `<5%` of Tier 2 reviews or shows `>20%` manual-fallback override rate, diagnose and simplify or retire the plugin wrapper in favor of the CLI flow.
- **30-day check:** If the stale-writer `inTurn` watchdog logs `0` true positives (or `>20%` premature lock releases), delete the reconciliation branch and rely solely on turn-exit hooks.

## Consequences

- Eliminates five recurring deadlocks/blind spots, cuts duplicate Merge Train verify runs in half, collapses review orchestration from 4 hops to 1 async tool call, cleans up merged slice worktrees automatically, and removes `NODE_TEST_CONTEXT` noise and redundant Bash-read denials without relaxing any hard safety invariant (authoritative runtime rules live in [`skills/paseo-pipeline/SKILL.md`](../../skills/paseo-pipeline/SKILL.md) and [`skills/paseo-pipeline/plugin/OVERVIEW.md`](../../skills/paseo-pipeline/plugin/OVERVIEW.md)).
