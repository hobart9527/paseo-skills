---
name: paseo-pipeline
description: Single micro-slice delivery track — isolated linked worktrees, dispatch-slice/land-slice concurrency, tier2-verify & risk-scan gates, compiled repair brief, and 2 hard safety hooks.
user-invocable: true
---

# Paseo Pipeline (Single Micro-Slice Track)

Single default delivery track for isolated worktree changes and disjoint parallel micro-slices (`<=5` source files, `<=500` LOC, `<=60` tool calls).

## Core Loop

1. **Isolate & Dispatch:** Run `pipeline-run.mjs dispatch-slice <slug> --goal "<text>" --scope "<p1,p2>" [--role gongbu|gaogong|jiangzuo]` (runs overlap `radar`, creates worktree + `paseo-task-guard.json` write lock, compiles JIT brief with repo map + symbol outlines + 1-hop signatures, prepares local Paseo workspace). Pass returned `createAgentPayload` to `mcp__paseo__create_agent`.
2. **Verify & Risk Gate:** Iterate with `pipeline-run.mjs tier2-verify <base> --working-tree --fast`; close committed changes with `pipeline-run.mjs tier2-verify <base> --auto-verify` (runs incremental/full Verify, `risk-scan`, overlap `radar`, and verifies independent review receipt when `reviewRequired=true`).
3. **Independent Review & Compiled Repair:** When `risk-scan` flags high-risk code or test-oracle weakening, compile brief via `brief.mjs tier2-review --base <base> --repo <wt>`, dispatch external heterogeneous `anchasi`, record verdict via `record-review --mode tier2`. On `BLOCKED`, fix on the same branch via `brief.mjs repair --findings <file>` (never start a new change).
4. **Land:** Run `pipeline-run.mjs land-slice <branch> --base <target> --cleanup` (runs `tier2-ship`, fast-forward merges after drift verification, archives lean `paseo-tier2` OpenSpec change if present, cleans worktree/branch).

## Tools (`$PIPELINE_HOME/pipeline-run.mjs`)

| Subcommand | Purpose |
|---|---|
| `dispatch-slice <slug> --goal ... --scope ...` | Overlap radar, linked worktree, `paseo-task-guard.json`, JIT brief, workspace prep |
| `land-slice <branch> [--base ...] [--cleanup]` | Verify, drift-safe `--ff-only` merge, optional archive & cleanup |
| `tier2-verify <base> [--auto-verify\|--fast\|--working-tree]` | Worktree cleanliness, Verify + cache, `risk-scan`, review signoff check |
| `tier2-ship` / `tier2-merge` / `escalate-tier2` | Verified `--ff-only` ship/merge or primary-to-worktree migration |
| `brief <tier2\|tier2-review\|repair> --repo <path>` | JIT handoff, independent reviewer, or compiled `file:line` repair packet |
| `risk-scan <base> [<head>]` | High-risk domain (`auth`/`concurrency`/`persistence`/`money`/`external-write`) + test-oracle scan |
| `record-review --mode tier2\|tier1 --verdict ... --reviewer ...` | Append signed verdict to `paseo-reviews.jsonl` (enforces 1+1 budget) |
| `radar` / `repo-map` / `hydrate` / `prepare-author` / `role-spec` | Overlap radar, repo map, lockfile hydration, lean `paseo-tier2` scaffold, profile lookup |

## Hard Safety Hooks (2 Total)

- **`hooks/tool-guard-hook.mjs` (`PreToolUse`, `Write|Edit|MultiEdit|NotebookEdit|Bash|Agent|mcp__.*`):** Write/Bash scope lock (`paseo-task-guard.json`), read-only role block (`anchasi`/`chanpin`), worktree single-writer & active-review lock, worker nested-spawn block, built-in `Agent` review block, and 429/503 provider circuit-breaker failover.
- **`hooks/tool-output-hook.mjs` (`PostToolUse`, `Bash|Read|Write|Edit|Grep|Glob`):** >8KB Bash / >48KB Read O(1) output compaction to spill log (preserving diagnostics), model-aware context watermark (`auto` via `modelSettings`), and full-tool worker step-budget brake (60 soft / 100 hard).
