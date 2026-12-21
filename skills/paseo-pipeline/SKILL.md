---
name: paseo-pipeline
description: Direct-Worktree 5-step Golden Path (ADR-0019) — outcome-driven Living SDD, same-worktree file-lease concurrency, opt-in --strict-tdd / isolated slice/* waves, strict feat->main outer gate (verify + RSS watchdog + risk-scan + anchasi review), and 2 hard safety hooks.
user-invocable: true
---

# Paseo Pipeline (Direct-Worktree Golden Path — ADR-0019)

**Principle:** *Enabling inner loop, strict outer gate.* Keep one cohesive mental model per Change; keep hard verification, `risk-scan`, independent `anchasi` review, and human-exclusive `HUMAN_ACCEPT` at the `feat/* -> main` boundary.

## The 5-Step Golden Path

1. **Align (Outcome Contract):** Agree on 3 things before editing: user-visible outcome, invariants not to break, and real verification method (browser/E2E for UI, behavioral tests for backend). Small fixes need only a 3-line plan (`bind-change --none "<reason>"`); multi-module changes use a lean `paseo-tier2` OpenSpec change (`bind-change <name>`). Reuse existing `openspec/specs/` capabilities surfaced by `prepare-author` (prefer `MODIFIED`/`REMOVED` deltas over duplicate names); domain constitutions live in `openspec/config.yaml` and auto-inject into briefs. Pass `--strict-tdd` (`strict_tdd: true`) **only** when you explicitly want mandatory `ceshi` Red-first separation (recommended for deterministic backend/money/protocol invariants; off by default for UI/UX).
2. **Build (1 Change = 1 `feat/*` Worktree):**
   - **Small (`<=5` files / bugfix / review-fix):** 1 writer directly on `feat/<slug>`. No `slice/*`, no Merge Train.
   - **Medium (`6–15` files):** 1 `feat/<slug>` worktree organized into sequential **Phases** (commit checkpoints). Within a Phase, truly disjoint sub-tasks MAY run concurrently as a **same-worktree Wave** using explicit non-overlapping `writeScope` file leases (`metadata["pipeline.control"].writeScope`); concurrent leased writers MUST NOT run `git commit/reset/checkout` — the coordinator integrates and commits once when the wave finishes.
   - **Large (`>15` files):** Split vertically into 2–3 user-visible sequential Changes instead of one horizontal-waterfall Change.
   - Use isolated `slice_dispatch` (`slice/*` worktrees + Merge Train) **only** for mutually exclusive environments (conflicting builds/ports/DBs) or explicit `--strict-tdd` `ceshi` Red slices. Never split review-fix or 1–3 file bugfixes into parallel slices.
3. **Verify & Evolve (In-Place Truth Check):** Run targeted tests and — for UI changes — real browser/E2E inspection on `feat/*`. Fix defects in place. Follow the **4-way mid-change rule**:
   - **Implementation / review defect:** Stay on current Change & `feat/*`; fix directly (single owner).
   - **Same-target contract adjustment (`<=2`):** Run `pipeline-run.mjs amend-change --reason "<text>"` to append `## Amendments`, refresh `specHash`, and log `spec_amended`.
   - **Blocking unrelated infra/tool bug:** Open a fast single-writer `fix/<slug>` worktree off `main` (no heavy OpenSpec), merge to `main`, then `git merge main` back into `feat/*`.
   - **New requirement / post-merge rework / `>2` substantial amendments:** Ship the current closed loop to `main`, reset session, and start a new Change.
4. **Gate (`feat/* -> main` — Single Strict Boundary):** Run `pipeline-run.mjs tier2-verify <base> --auto-verify --closure` (full suite + PGID RSS/timeout watchdog, strict OpenSpec + `SCEN-*` + `immutableTests` GREEN check, `risk-scan`, overlap `radar`). If `risk-scan` flags high-risk code or weakened tests, run 1-hop async `slice_review` (detached read-only snapshot, heterogeneous `anchasi` reviewer, 1+1 budget with optional user-authorized `+1` `--extra-round` on a new SHA). `HUMAN_ACCEPT` requires explicit non-vague human `--reason` (`>=10` chars).
5. **Ship & Reset:** After explicit user confirmation, `ff-only` merge to `main` via `tier2-merge`, archive the OpenSpec change, clear bindings, clean up the worktree, and start fresh for the next Change.

## Tools (`$PIPELINE_HOME/pipeline-run.mjs` & Native Plugin)

| Subcommand / Tool | Purpose |
|---|---|
| `bind-change [<name> [--strict-tdd] \| --none "<reason>" \| --clear]` | Bind a `feat/*` worktree to an OpenSpec change (validates strict + Tier 1 `contract-check`, freezes `specHash`; `--strict-tdd` opts into ADR-0018 mandatory `ceshi` Red-first & orchestrator edit lock) |
| `amend-change --reason "<text>" [--change <name>]` | Record a same-target amendment under `## Amendments`, refresh `specHash`, increment `amendmentCount` (warns >2), emit `spec_amended` |
| `contract-check` | `<500ms` static R0 contract check (hard-fails dir scopes, pseudo closure tasks, empty `baseline-facts`, `immutableTests` overlap, duplicate/unclaimed/undeclared `SCEN-*`; advises on `>5` files, monolith bundles, and oversized changes) |
| `tier2-verify <base> [--change-dir <dir>\|--auto-verify\|--fast\|--working-tree\|--closure]` | Cleanliness, strict OpenSpec + R0 check, closure `SCEN-*` & `immutableTests` GREEN, Verify + RSS watchdog + cache, `risk-scan`, review signoff |
| `slice_review` / `brief tier2-review --snapshot` | 1-hop async independent review: detached read-only snapshot, heterogeneous `anchasi` dispatch (1+1 budget + failover), verdict capture & clean snapshot release |
| `slice_dispatch` / `slice_land` / `wave_status` | Optional isolated `slice/*` worktree dispatch & serialized Merge Train for mutually exclusive environments or `--strict-tdd` `ceshi` Red slices; live writer leases, queue depth & `boundChange` status |
| `tier2-ship` / `tier2-merge` / `escalate-tier2` | Verified `--ff-only` ship/merge or primary-to-worktree migration |
| `brief <tier2\|tier2-review\|repair> --repo <path>` | JIT handoff, independent reviewer, or compiled `file:line` repair packet |
| `risk-scan <base> [<head>]` | High-risk domain (`auth`/`concurrency`/`persistence`/`money`/`external-write`) + weakened test-oracle scan |
| `record-review --mode tier2\|tier1 --verdict ... --reviewer ... [--extra-round]` | Append signed verdict to `paseo-reviews.jsonl` (non-vague `--reason` >=10 chars for `HUMAN_ACCEPT`) |
| `radar` / `repo-map` / `hydrate` / `prepare-author` / `role-spec` | Overlap radar, repo map, lockfile hydration, lean `paseo-tier2` scaffold, profile lookup |

## Control Plane & Local Edge Hooks

- **Paseo Daemon Plugin (`plugin/`, id `paseo-pipeline-control`):** Cross-provider control plane — ordinary interactive sessions sharing a primary or unmanaged feature worktree (admitted with one best-effort nonblocking WARNING per overlapping warm turn), managed same-worktree **disjoint file-lease concurrency** (allows parallel writers inside one `feat/*` when both declare non-overlapping `metadata["pipeline.control"].writeScope`; fail-closed if missing or overlapping), per-repo writer cap (`PIPELINE_MAX_CONCURRENT_WRITERS=3`), read-only/reviewer locks, 1+1 review budget, provider 429/503 circuit-breaker failover (never escalating read-only `modeId`), boot reconciliation, stalled reviewer watchdog (`PIPELINE_REVIEW_STALL_MS=240000`), and optional `slice_dispatch`/`slice_land`/`slice_review`/`wave_status` tools. Kill switch: `PIPELINE_PLUGIN_BYPASS=1` or `~/.paseo/pipeline-plugin.disabled`.
- **`hooks/tool-guard-hook.mjs` (`PreToolUse`):** Claude edge guard — Write/Bash scope lock (`paseo-task-guard.json` incl. `immutablePaths` and shared-worktree `git commit/reset/checkout` block), cross-worktree escape block, read-only role block (`anchasi`/`chanpin`), built-in `Agent` review block, orchestrator edit lock **only** when `strictTdd: true`, vague/unconfirmed `HUMAN_ACCEPT` guard, busy-wait polling block, MCP schema/role sanitization, and file-lease concurrency check.
- **`hooks/tool-output-hook.mjs` (`PostToolUse`):** >8KB Bash / >48KB Read O(1) output compaction to spill log, model-aware context watermark, and worker step-budget brake (60 soft / 90 strong / 120 hard).
