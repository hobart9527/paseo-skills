---
name: paseo-pipeline
description: Single micro-slice delivery track — isolated linked worktrees, dispatch-slice/land-slice concurrency, tier2-verify & risk-scan gates, compiled repair brief, and 2 hard safety hooks.
user-invocable: true
---

# Paseo Pipeline (Single Micro-Slice Track)

Single default delivery track for isolated worktree changes and disjoint parallel micro-slices (`<=5` source files, `<=500` LOC, `<=60` tool calls).

## Core Loop

1. **Isolate & Dispatch (1-Hop via Plugin or CLI):** Call native plugin tool `slice_dispatch` (attached by `plugin/` `paseo-pipeline-control`) or run `pipeline-run.mjs dispatch-slice <slug> --goal "<text>" --scope "<p1,p2>" [--role gongbu|gaogong|jiangzuo] [--change <name>] [--task <T-id>]`. Runs WW-overlap + RW-Scope 1-hop import dependency radar (`code 40` / `code 41`), creates linked worktree + `paseo-task-guard.json` write/read lock, and prepares the brief. Default every micro-slice to `gongbu`; escalate to `gaogong` only after `gongbu` fails/Verify blocks/review BLOCKED due implementation difficulty, or for a genuinely unsliceable hard problem. Risk triggers `risk-scan` + `anchasi` review, never automatic writer upgrade. When an OpenSpec change exists (explicit `--change` or unique active/branch change), dispatch runs `openspec validate <name> --strict`, freezes the contract directory, and inlines the spec/task/SCEN context into the worker brief; `tier2-verify` / `tier2-ship` / `tier2-merge` / `land-slice` also auto-detect and enforce strict validation. The plugin enforces the slice writer cap (default 3) and launches the worker; default CLI mode returns `createAgentPayload` for `mcp__paseo__create_agent`.
2. **Verify & Risk Gate:** Iterate with `pipeline-run.mjs tier2-verify <base> --working-tree --fast`; close committed changes with `pipeline-run.mjs tier2-verify <base> --auto-verify` (runs incremental/full Verify, `risk-scan`, overlap `radar`, and verifies independent review receipt when `reviewRequired=true`).
3. **Independent Review & Compiled Repair:** For risk code or weakened tests, run `brief.mjs tier2-review --snapshot --sha <verified-tip> --base <base> --repo <wt> --json`. Dispatch external heterogeneous `anchasi` in a local workspace at returned `reviewWorktree` only, never the writer checkout. No writer during review. From outside the snapshot run `record-review --mode tier2 --cwd <reviewWorktree> --sha <full-tip> --reviewer <id> --verdict <actual-verdict>`. Clean snapshots are released after recording. Keep dirty snapshots or unconfirmed running agents for inspection. Changed HEAD invalidates PASS; reverify before proceeding. On `BLOCKED`, fix on the source branch via `brief.mjs repair --findings <file>`. Budget belongs to that branch, not the snapshot; stop after 1+1.
4. **Land (Serialized Merge Train):** Call `slice_land` (sync or `async: true`, or `autoLand: true` on dispatch) for owned slices targeting a linked feature branch only. Runs diff-scope audit (`42`), `tier2-ship` and drift verification. No automatic branch deletion or scope waiver. For default merge (`43`), cleanup, or overrides, stop for human approval before using the manual CLI.

## Tools (`$PIPELINE_HOME/pipeline-run.mjs` & Native Plugin)

| Subcommand / Tool | Purpose |
|---|---|
| `slice_dispatch` / `dispatch-slice <slug> --goal ... --scope ... [--change <name>] [--task <T-id>]` | WW + RW-Scope radar, linked worktree, `paseo-task-guard.json`, JIT brief, 1-hop dispatch; auto-binds/validates OpenSpec contract when present |
| `slice_land` / `land-slice <branch> [--base ...] [--cleanup]` | Cross-provider diff-scope audit, serialized Merge Train, drift-safe `--ff-only` merge (cleanup: manual CLI only) |
| `wave_status` | Live tracked slices, per-repo writer slots, merge train queue depth, cooling-down providers |
| `tier2-verify <base> [--change-dir <dir>\|--auto-verify\|--fast\|--working-tree]` | Worktree cleanliness, auto-detected OpenSpec strict validation, Verify + cache, `risk-scan`, review signoff check |
| `tier2-ship` / `tier2-merge` / `escalate-tier2` | Verified `--ff-only` ship/merge or primary-to-worktree migration |
| `brief <tier2\|tier2-review\|repair> --repo <path>` | JIT handoff, independent reviewer, or compiled `file:line` repair packet |
| `risk-scan <base> [<head>]` | High-risk domain (`auth`/`concurrency`/`persistence`/`money`/`external-write`) + test-oracle scan |
| `record-review --mode tier2\|tier1 --verdict ... --reviewer ...` | Append signed verdict to `paseo-reviews.jsonl` (enforces 1+1 budget) |
| `radar` / `repo-map` / `hydrate` / `prepare-author` / `role-spec` | Overlap radar, repo map, lockfile hydration, lean `paseo-tier2` scaffold, profile lookup |

## Control Plane & Local Edge Hooks

- **Paseo Daemon Plugin (`plugin/`, id `paseo-pipeline-control`):** Cross-provider (`claude`/`codex`/`antigravity`) control plane — 1-hop `slice_dispatch`/`slice_land`/`wave_status` tools, same-worktree concurrency lock, per-repo writer cap (`PIPELINE_MAX_CONCURRENT_WRITERS=3` default), pre-dispatch 1+1 review budget, provider 429/503 circuit-breaker failover, async Merge Train, and stalled reviewer watchdog (`PIPELINE_REVIEW_STALL_MS=240000`). Global kill switch: `PIPELINE_PLUGIN_BYPASS=1` or `~/.paseo/pipeline-plugin.disabled`.
- **`hooks/tool-guard-hook.mjs` (`PreToolUse`, `Write|Edit|MultiEdit|NotebookEdit|Bash|Agent|mcp__.*`):** Claude local edge guard — Write/Bash scope lock (`paseo-task-guard.json`), read-only role block (`anchasi`/`chanpin`), built-in `Agent` review block, worker nested-spawn pre-check, MCP schema/role sanitization, concurrency, review budget and provider fallback even without the plugin. `install.sh --check` reports DEGRADED without a matching live plugin. Run `npm ci --prefix skills/paseo-pipeline/plugin` before testing a new checkout.
- **`hooks/tool-output-hook.mjs` (`PostToolUse`, `Bash|Read|Write|Edit|Grep|Glob`):** >8KB Bash / >48KB Read O(1) output compaction to spill log (preserving diagnostics), model-aware context watermark (`auto` via `modelSettings`), and full-tool worker step-budget brake (60 soft / 100 hard).
