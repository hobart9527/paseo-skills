# ADR-0015: Single Micro-Slice Track, Pruning Discipline & Host Plugin Direction

- **Status:** Accepted (supersedes Tier 3 / soft-hook / multi-track parts of [ADR-0006](0006-contract-authoring-isolation-and-single-source.md), [ADR-0007](0007-change-entropy-tier3-roi-and-anti-thrashing.md), [ADR-0009](0009-tier3-boundary-hardening-and-roi-fidelity.md), [ADR-0010](0010-deterministic-supervisor-oracle-fidelity-and-signal-calibration.md), [ADR-0011](0011-continuous-supervisor-cache-first-briefs-and-pretool-boundaries.md), [ADR-0012](0012-orthogonal-delivery-and-lightweight-concurrency.md), and [ADR-0014](0014-tier3-v2-fast-flow-architecture.md); amends [ADR-0001](0001-single-source-and-shared-core.md) & [ADR-0005](0005-harness-telemetry-and-self-pruning.md))
- **Date:** 2026-12-19
- **Scope:** `skills/paseo-pipeline/*`, `docs/adr/README.md`, `~/.claude/{CLAUDE.md,settings.json}`

## Context

21-day production telemetry (`1,987` events, `579` Paseo agents, Nov 28 – Dec 19) exposed five structural flaws in our own ADR governance:
1. **Sunk-cost Tier 3 sprawl without a kill criterion:** Eight ADRs patched heavy static-DAG Tier 3 (`execute`, `fanout`, `openspec-schema` v1/v2, `acceptance-*`) despite real-world adoption of `execute_run = 1`, `fanout = 0`, and `62%` Tier 3 review `BLOCKED` rate vs. `tier2_verify = 399` and `93%` non-blocked Tier 2 deliveries.
2. **Additive compatibility broke "One-In, One-Out":** Preserving legacy paths across `ADR-0001`/`0006`/`0014` grew the harness to `12,034` prod LOC, `22,428` test LOC, 3 schemas, and 6 hooks.
3. **Dogmatic Cross-Tier Symmetry pushed heavy ceremony onto light work:** Default mutation testing drove `tier2-verify` p90 to `552.7s`, soft hooks produced `185` false-positive `ask`/soft-blocks, and blanket Bash `cat` bans triggered `284` denials in 7 days.
4. **Single-incident hard rules caused add-then-revert churn:** `recon_stall`, `hanlin` thinking cap, 8KB `Read` compaction, and blanket `cat` bans were added after one incident and reverted in the next ADR.
5. **CLI-only hook hosting cannot enforce cross-provider invariants:** `ADR-0001`'s ban on host-resident control planes left Codex/Antigravity workers outside Claude Code hooks and forced two-hop `dispatch-slice` -> manual MCP copy-paste (~`6.4%` adoption alongside `95` sibling worktree overlaps).

## Decision

1. **Single Micro-Slice Default Track (`<= 4,000` prod LOC, 2 Hard Hooks):**
   - Retire static-DAG Tier 3, `fanout`, `openspec-schema` v1/v2, `lib/executor`, `lib/oracle-check`, and 4 soft hooks (`tier-write`, `tier-reminder`, `tier-session`, `tier-stop`).
   - Standardize on one concurrent path (`dispatch-slice` -> `mcp__paseo__create_agent` -> `land-slice`), one lean contract (`paseo-tier2`), compiled `brief.mjs repair`, and 2 hard hooks (`tool-guard-hook.mjs` + `tool-output-hook.mjs` with full-tool step counting and model-aware `auto` watermark).
2. **Lean JSONL Telemetry Retained (`lib/hook-core.mjs#emitTelemetry`):**
   - Keep zero-dependency append-only logging to `~/.paseo/harness-metrics.jsonl` on 4 core events (`tool_guard`, `tier2_verify`, `slice_dispatch`/`slice_land`, `review_verdict`) without a heavy reporting CLI.
3. **Amended Governance Rules (`docs/adr/README.md`):**
   - **One-In, One-Out:** Adding a new track, schema, or gate requires retiring its superseded path in the same change.
   - **Recur-Before-Hook:** First-time incidents update docs/craft; promote to a deterministic hook only after a second real recurrence.
   - **30-Day Kill Criterion:** Any track or rule with `<5%` adoption, `0` true positives, or `>20%` override rate over 30 active days is deleted.
   - **Safety Symmetry, Ceremony Asymmetry:** Hard safety boundaries (scope lock, no self-review, high-risk review) hold across tiers; heavy process checks never leak onto Tier 0/1/light slices.
   - **Host Plugin Direction (Phase 2-Lite):** Do not build a standalone daemon/DB, but cross-provider primitives (guard enforcement, 1-hop `dispatch_slice`/`land_slice`, async provider circuit breaker) belong in a thin native Paseo Plugin rather than single-CLI hooks.

## Consequences

- Cuts production surface by `-67%` (`<4,000` LOC) and test surface by `-92%` (`56` fast tests in `<2s`) while preserving hard isolation, `1+1` review budgets, drift-safe `--ff-only` landing, and empirical observability for the 1–2 week Phase 1 burn-in before Phase 2-Lite.
