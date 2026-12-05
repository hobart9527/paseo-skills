---
name: paseo-pipeline
description: Tier 3 concurrent delivery — after read-only Recon, rough DAG has ≥4 substantive tasks and high-ROI concurrency (maxWidth >= 3 with weightedSpeedup >= 1.6, or maxWidth >= 2 with weightedSpeedup >= 1.8). 3-stage authoring, worktree workers, scripted gates, human CP-1/CP-2.
user-invocable: true
---

# Paseo Pipeline

Enter after read-only Recon (`rg` or `chanpin` via `brief.mjs recon`) confirms `tasks >= 4` and high-ROI concurrency (`maxWidth >= 3` with `weightedSpeedup >= 1.6`, or `maxWidth >= 2` with `weightedSpeedup >= 1.8`; never split to qualify; see `~/.claude/CLAUDE.md`). `hanlin` refines the DAG; `freeze-check` owns routing (`handoff` → Tier 2 without rewriting specs/tasks; `pipeline` continues).

Structural check, R0, FINAL, acceptance and approval are **pinned** to exact commits; a new SHA needs a fresh check or delta review.

## Principles

- Ready tasks run in separate worktrees; no Lead, per-task reviewer, or wave barrier. Workers must not spawn subagents or `anchasi`.
- `pipeline-run.mjs plan` computes frontier, capacity and merge order; `prepare-integration` readies `integration/<change>` once; `prepare-task` sets up task worktree, `install-hook`, and `brief.mjs` prompt.
- Each worker owns a vertical slice: tests, impl, narrow Verify, `worker-check`, commit. Full suite runs at sink/FINAL; optional `openspec/config.yaml` `static_check` runs in `worker-check` and `merge`.
- For shared cross-layer types across concurrent tasks, prefer a Wave 0 `Kind: skeleton` typed stub checked by the compiler instead of Markdown interface copies.
- R0 checks frozen boundaries before CP-1; independent FINAL checks integrated conformance. Middle gates are mechanical.
- Git refs hold state; Paseo transports agents. Human owns CP-1, CP-2, push and destructive approval. Non-default worktree commits are pre-authorized.

## Roles

Pass role token to `create_agent` (hook late-binds), or use `list_profiles` outside CC (`lib/roles.mjs`).

| Profile | Scope |
|---|---|
| 调研（中书） `chanpin` | Read-only Stage 1 objective code facts (`baseline-facts.md` ≤15KB via `templates/recon.md`); never drafts specs/code. |
| 架构（翰林） `hanlin` | Contract author (`openspec/changes/<change>/` only) and arbiter; not its own R0. |
| 测试 `ceshi` | Independent Red only for `Review: strict`; task-scoped tests; immutable to worker. |
| 开发（工部） `gongbu` | Default owner of tests and implementation within Write scope. |
| 攻坚（高工） `gaogong` | Complex implementation (`Est: L` / `Risk-surface`) and bounded rework, not replanning. |
| 界面（将作） `jiangzuo` | UI specialization plus UI skill; selected when scope is UI-focused. |
| 审查（按察司） `anchasi` | Sole independent reviewer (`R0`, `FINAL`, Tier 2); read-only intent is not a sandbox. |
| 协调（尚书） `shangshu` | Optional thin Tier 3 dispatch and reconciliation; main session is default. |

`Review: strict` selects independent Red tests (recommended on `auth`+`persistence`/state machines); risk alone adds no tester. Render briefs with `brief.mjs <role>` (`templates/{author,tester,worker,reviewer}.md` + `templates/recon.md`). On quota/429, re-dispatch a fallback role in the same worktree with the same brief.

## Tools

All under `$PIPELINE_HOME` (pass `--help` for usage).

| Script | When |
|---|---|
| `profiles-check.mjs [--root <repo>] [--json]` | Read-only profile lint (`--json` returns `roles`, `findings`, `advisories`, `ok`). |
| `preflight.mjs` / `namespace.mjs` | Read-only repo capability probe and SCEN prefix check. |
| `pipeline-run.mjs prepare-author <change-dir>` | Stage 0 preflight, `--hydrate`, `namespace`, drift check, `baseline-facts.md` scaffold. |
| `brief.mjs <role> --change <name> --repo <path>` | Render role prompt (JIT-inlines `baseline-facts.md` for `author`). |
| `freeze-check.mjs <change-dir> [--structural]` | Structural gate + ROI route, or R0 sign-off check. |
| `pipeline-run.mjs acceptance sync\|run\|check <change-dir>` | Compile `acceptance.md`; FINAL execution (dedupes commands) & audit (`templates/approvals.md`). |
| `pipeline-run.mjs plan\|status <change-dir>` | After CP-1: next dispatches/merges and current state. |
| `pipeline-run.mjs prepare-integration\|prepare-task` | Ready `integration/<change>` and task worktrees, `install-hook`, `brief.mjs` (`--hydrate`). |
| `pipeline-run.mjs worker-check <change-dir> <T-id>` | Worker pre-report: scope, trailers, `ceshi` immutability, Verify + `static_check`. |
| `pipeline-run.mjs merge\|cp2-merge <change-dir>` | Run from primary checkout; `merge` auto-targets `integration`, `cp2-merge` syncs drift + `--ff-only`. |
| `pipeline-run.mjs tier2-verify\|tier2-merge` | Tier 2 gate (OpenSpec + Verify + `risk-scan`) and `--ff-only` merge. |
| `pipeline-run.mjs risk-scan\|cleanup\|hydrate\|record-review\|report` | Diff risk scan, cleanup listing, symlink/lockfile hydration, bounded sign-offs, telemetry. |

## Entry and CP-1

Use 3 isolated stages (Stage 0 script → Stage 1 read-only facts → Stage 2 clean-context author).

1. Run `pipeline-run.mjs prepare-author openspec/changes/<change>` (if using `author/<change>`, clear main's untracked seed before CP-1). Dispatch read-only `chanpin` (`brief.mjs recon`) for `baseline-facts.md` (≤15KB); on entropy overflow (`>2` capabilities, `>10` rules, `>12` scopes, `>8` tasks; severe `>=4` capabilities/`>24` scopes/`>40` scenarios blocks), confirm split or `Decided:` before Stage 2.
2. Dispatch `hanlin` (`brief.mjs author`) with workspace, baseline SHA, `PIPELINE_HOME`, structural commands, constants, confirmed decisions, rough DAG, and a one-shot 20–25m `create_heartbeat` backstop (delete on return). Author commits `proposal.md` rule-list first, pure-behavior `specs/` + `--stage specs` (no full suite pre-spec), then `tasks.md` (`Verify with:`, `Entry:`, `Required:`) + `acceptance sync` + full `--structural`. Stop exhausted authors cleanly on stall and reconcile author branch `git log` once instead of polling.
3. Route `handoff` qualifies with author `COMPLETE`, structural exit 0, and matching SHA; run `/tier2-handoff` and `/paseo-handoff`.
4. Resolve material human choices. Dispatch independent `anchasi` (`brief.mjs r0`, never the author/Proposal contributor) for read-only R0 (`[Pipeline] anchasi R0`; legacy `neon R0`/`hanlin R0` valid); reconcile HEAD, diff and untracked files. Maximum two package rounds (full then delta); unresolved blockers go to human accept or termination.
5. Present a half-page CP-1 decision card (facts vs `[ASSUMPTION]`s, invariants/non-goals, examples, R0 findings, DAG/scopes/Verify/acceptance, route). Human confirms CP-1 for exact contract commit; freeze after that (`R0: pass(...)` or `R0: human-accept(@<sha>)`).

## Start and execute after CP-1

1. Commit frozen contract on default branch. Run `prepare-integration --hydrate`, then `prepare-task --hydrate` per ready task (or use deterministic wave supervisor `pipeline-run.mjs execute openspec/changes/<change> [--mode auto|light|full] [--strict-oracle]`). Foreign hooks refuse until `--replace-hooks` is approved.
2. Run `plan`; dispatch `ceshi` (`brief.mjs tester`) or worker (`brief.mjs worker`). If sandbox blocks `ceshi` commit, commit staged Red files via `PASEO_AGENT_ID=<ceshi-uuid>`. Workers run `worker-check` (and optional `oracle-check --strict`); `merge-task` blocks `ceshi` Red edits without `--allow-test-infra`.
3. Run `merge` from primary checkout, then rerun `plan`. Worker retries twice; 4th branch needs human approval; steer or `/paseo-advisor` early. Never dispatch per-task `anchasi` reviews.
4. Keep at most one fixed `*/15 * * * *` `create_heartbeat` per active `pipeline.change` (never `*/30`, never per wave/child) and end turn to wait for callbacks — never poll with `sleep`/`pgrep`. Delete heartbeat once `plan` has no open work. On resume, reread integration Done lines and `plan`; never duplicate dispatch.
5. Post-CP-1 amendments need confirmation; new interface, security boundary, or scope cut needs human disposition and delta R0.

Gate failures, exit codes and interrupted merges: `templates/approvals.md` § Operator reference.

## FINAL and CP-2

1. Require all tasks Done, nothing blocked and clean integration worktree. Capture full SHA; run full suite, `Required=yes` acceptance (`acceptance run`), and `risk-scan.mjs main <full-SHA>` at that SHA. Dispatch `anchasi` (`brief.mjs final`) on `main...<full-SHA>`. For suspected regression, check `git rev-list --count $(git merge-base integration/<change> main)..main`; merge `main` and rerun if needed.
2. Record conformance in `review.md` via `record-review --mode final`. `DEVIATION` enters one repair wave (dispatched worker in integration worktree, never main session); contract gaps need human disposition before CP-2. Never emit `ENHANCEMENT` or style nits.
3. Maximum two FINAL rounds: full then delta (`record-review` blocks round 3). Unresolved `NOT_MET`/`UNVERIFIABLE`: human picks `Accept` or `Terminate` per `templates/approvals.md` § FINAL after round 2.
4. Before CP-2, confirm pinned evidence, no unaccepted row, and human diff review. Present one unified CP-2 approval covering local merge into default branch + `cleanup` (`archive_workspace` + worktree/branch removal) + `openspec archive`. Push/deploy stay separate.
5. Merge via `cp2-merge` (syncs drift + reruns Verify), run `cleanup` per approved list, archive workspaces and spec deltas on merged main.

## Hard lines

- Main session edits no business code (including task/integration worktrees); workers stay in Write scope, spawn no subagents/reviewers, and keep `ceshi` Red paths; `hanlin` writes only `openspec/changes/<change>/`; `chanpin`/`anchasi` write nothing.
- Stay in assigned worktree: never `cd` across checkouts (run `merge`/`acceptance run`/`cp2-merge` from primary checkout, or delegate to an agent rooted there).
- Missing deps are environment faults: `hydrate` or install per lockfile; Verify/tests stay frozen. Cleanup, push and merge follow their gates.
