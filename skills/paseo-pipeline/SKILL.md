---
name: paseo-pipeline
description: Tier 3 concurrent delivery — after read-only Recon, rough DAG has ≥4 substantive tasks and high-ROI concurrency (maxWidth >= 3 with weightedSpeedup >= 1.6, or maxWidth >= 2 with weightedSpeedup >= 1.8). 3-stage authoring, worktree workers, scripted gates, human CP-1/CP-2.
user-invocable: true
---

# Paseo Pipeline

Enter after read-only Recon (`rg` or `chanpin` via `brief.mjs recon`) confirms `tasks >= 4` and high-ROI concurrency (`maxWidth >= 3` with `weightedSpeedup >= 1.6`, or `maxWidth >= 2` with `weightedSpeedup >= 1.8`; never split to qualify; see `~/.claude/CLAUDE.md`). Prefer Tier 2 micro-slices (`dispatch-slice` → `create_agent` → `land-slice`, ≤5 source files / ≤500 LOC) for incremental iterations or fixes; `hanlin` refines the DAG; `freeze-check` owns routing (`handoff` → Tier 2 without rewriting specs/tasks; `pipeline` continues).

Structural check, R0, FINAL, acceptance and approval are **pinned** to exact commits; a new SHA needs a fresh check or delta review.

## Principles

- Ready tasks run in separate worktrees; no Lead, per-task reviewer, or wave barrier. Workers must not spawn subagents or `anchasi`.
- `plan` computes frontier/merge order; `prepare-integration` readies `integration/<change>`; `prepare-task` sets worktree, `install-hook`, `paseo-task-guard.json` (PreToolUse lock), `brief.mjs`.
- Workers own vertical slices (tests, impl, Verify, `worker-check` w/ Red-Proof, `EMPTY_TEST_RUN`/SCEN, commit). Full suite at FINAL; `static_check` in `worker-check`/`merge` (`Interface:` exports).
- Shared cross-layer types across concurrent tasks go in a Wave 0 `Kind: skeleton` typed stub, not Markdown interface copies. High-fanout hubs (`fanOut >= 2` with `Est: L` or >6 SCEN) block in v2; split them and use `Uses:` for speculative parallel start.
- R0 checks frozen boundaries; independent FINAL checks conformance. Middle gates are mechanical. Git refs hold state; Paseo transports agents. Human owns CP-1, CP-2, push, destructive approval; non-default worktree commits pre-authorized.

## Roles

Pass role token to `create_agent` (hook resolves profile & `workspaceId`), or `list_profiles` outside CC (`lib/roles.mjs`).

| Profile | Scope |
|---|---|
| 调研（中书） `chanpin` | Read-only Stage 1 facts (`baseline-facts.md` ≤15KB via `templates/recon.md`); never drafts specs/code. |
| 架构（翰林） `hanlin` | Contract author (`openspec/changes/<change>/` only) and arbiter; not its own R0. |
| 测试 `ceshi` | Independent Red for `Review: strict` or parallel `Review: adversarial`; task-scoped tests; immutable to worker. |
| 开发（工部） `gongbu` | Default owner of tests and implementation within Write scope. |
| 攻坚（高工） `gaogong` | High-risk (`auth`/`money`/`concurrency`) or narrow surgical `Est: L` (≤3 files), not broad assembly. |
| 界面（将作） `jiangzuo` | UI specialization plus UI skill; selected when scope is UI-focused. |
| 审查（按察司） `anchasi` | Sole independent reviewer (`R0`, `FINAL`, Tier 2); read-only (PreToolUse-locked in CC; diff-reconciled). |
| 协调（尚书） `shangshu` | Optional thin Tier 3 dispatch and reconciliation; main session is default. |

`Review: standard` (default) is one-owner vertical TDD; `Review: adversarial` runs parallel `ceshi` Red tests in a detached worktree before `worker-check`; `Review: strict` only on explicit request. Render briefs via `brief.mjs <role>` (`templates/{author,tester,worker,reviewer}.md` + `templates/recon.md`; `brief.mjs repair --findings <file>`). 429/503/quota faults auto-cooldown and fail over in CLI and MCP.

## Tools

All under `$PIPELINE_HOME` (`--help` for usage).

| Script | When |
|---|---|
| `profiles-check.mjs [--root <repo>] [--json]` | Read-only profile lint (`roles`, `findings`, `advisories`, `ok`). |
| `preflight.mjs` / `namespace.mjs` | Read-only repo capability probe and SCEN prefix check. |
| `pipeline-run.mjs prepare-author <change-dir>` | Stage 0 preflight, `--hydrate`, `namespace`, `repo-map`, `baseline-facts.md`. |
| `brief.mjs <role> --change <name> --repo <path>` | Cache-first brief (`--inherit-facts <file>`; `repair --findings <file>`). |
| `freeze-check.mjs <change-dir> [--structural]` | Structural gate + ROI route, or R0 sign-off check. |
| `pipeline-run.mjs acceptance sync\|run\|check <dir>` | Compile `acceptance.md` (in-memory for v2); FINAL run & audit (`templates/approvals.md`). |
| `pipeline-run.mjs plan\|status\|execute\|fanout <arg>` | Frontier/state, supervisor (`--mode auto\|light\|full --auto-final`, cap 5), or `fanout`. |
| `pipeline-run.mjs prepare-integration\|prepare-task` | Setup `integration`/task worktree, `install-hook`, guard JSON, `brief.mjs` (`--hydrate`). |
| `pipeline-run.mjs worker-check <change-dir> <T-id>` | Pre-report: scope, trailers, `ceshi` lock, Verify+Red-Proof/SCEN, `static_check`. |
| `pipeline-run.mjs merge\|cp2-merge <change-dir>` | Location-independent (`git-common-dir`); `merge`→`integration`, `cp2-merge` syncs+`--ff-only`. |
| `pipeline-run.mjs tier2-verify\|tier2-merge\|tier2-ship` | Tier 2 gate (Verify/Red-Proof/SCEN/`risk-scan`), `--ff-only` merge, or `tier2-ship`. |
| `pipeline-run.mjs risk-scan\|cleanup\|hydrate\|record-review\|radar\|report` | Risk scan, cleanup, hydration, signs, overlap `radar`, telemetry. |

## Entry and CP-1

3 stages: Stage 0 script → Stage 1 read-only facts → Stage 2 clean-context author.

1. Run `pipeline-run.mjs prepare-author openspec/changes/<change>`. Dispatch read-only `chanpin` (`brief.mjs recon`) → `baseline-facts.md` (≤15KB); entropy overflow (`>2` caps/`>10` rules/`>12` scopes/`>8` tasks; severe `>=4`/`>24`/`>40` blocks) needs split or `Decided:` first.
2. Dispatch `hanlin` (`brief.mjs author`; `--inherit-facts <file>` when main ran Recon) with workspace, base SHA, `PIPELINE_HOME`, structural cmds, confirmed decisions, rough DAG, and one 20–25m `create_heartbeat` backstop (delete on return). v2 lean contracts (`schema: paseo-pipeline-v2`) write `baseline-facts.md` + `specs/` + `tasks.md` (≤20KB, `ADVISORY_CONTRACT_BLOAT`). Commit `specs/` + `--stage specs`, then `tasks.md` + `--structural`; on stall reconcile author branch `git log` once instead of polling.
3. `handoff` route needs author `COMPLETE`, structural exit 0, matching SHA; run `/tier2-handoff` + `/paseo-handoff`.
4. Resolve material human choices. Dispatch independent `anchasi` (`brief.mjs r0`, never author) for read-only R0; Maximum two package rounds (full, delta); unresolved blockers go to human accept or stop.
5. Present half-page CP-1 decision card (facts vs `[ASSUMPTION]`s, invariants, R0 findings, DAG/scopes/Verify, route). UI/journey changes confirm Wave 0 live-mock/prototype view + non-vacuous E2E oracle at CP-1 before bulk dispatch. Human confirms CP-1 for exact contract commit: `R0: mechanical(@<sha>)` for eligible v2 contracts (no open OPEN-DECISION, Wave 0 `Kind: skeleton`, no high-risk/strict/adversarial surface), else `R0: pass(...)` or `R0: human-accept(@<sha>)`.

## Start and execute after CP-1

1. Commit contract on default branch. Run `pipeline-run.mjs execute openspec/changes/<change> [--mode auto|light|full] [--auto-final]` (continuous flow; auto failover) instead of manual multi-wave loops; fallback `prepare-integration --hydrate` + `prepare-task --hydrate` only when debugging.
2. `plan`; dispatch `ceshi` (`brief.mjs tester`) or worker (`brief.mjs worker`). Sandbox-blocked `ceshi` commit: commit staged Red files via `PASEO_AGENT_ID=<ceshi-uuid>`. Workers run `worker-check`; `merge-task` checks `Interface:` exports and blocks `ceshi` Red edits without `--allow-test-infra`.
3. Run `merge`, then `plan`. Worker retries twice; 4th branch needs human approval; steer early. Never dispatch per-task `anchasi` reviews.
4. While `execute` runs, attach no polling heartbeat: `executor.mjs` tracks activity with failover and exits on completion — end turn, never poll (`sleep`/`pgrep`). Manual dispatch may keep one 20–25m backstop heartbeat per `pipeline.change`, never `*/30`, deleted on finish. On resume reread Done & `plan`; never duplicate dispatch. Reset main session before ≥3 compactions via `handoff-progress.md`.
5. Post-CP-1 amendments need confirmation; new interface, security boundary, or scope cut needs human disposition and delta R0.

Gate failures, exit codes and interrupted merges: `templates/approvals.md` § Operator reference.

## FINAL and CP-2

1. Require all Done, clean integration worktree. Capture full SHA; run full suite, `Required=yes` acceptance (`acceptance run`), and `risk-scan.mjs main <full-SHA>` (automated by `execute --auto-final`). Dispatch fresh single-change `anchasi` (`brief.mjs final`; never reuse across changes) on `main...<full-SHA>`. A suspected regression first checks `git merge-base integration/<change> main` vs `main`.
2. Record conformance in `review.md` via `record-review --mode final`. `DEVIATION` enters one repair wave on the existing branch via `brief.mjs repair --findings <review.md>` (never spawn a new OpenSpec change for residual fixes); contract gaps need human disposition. Never emit `ENHANCEMENT` or style nits.
3. Maximum two FINAL rounds: full then delta (`record-review` blocks round 3). Unresolved `NOT_MET`/`UNVERIFIABLE`: human picks `Accept` or `Terminate` per `templates/approvals.md`.
4. Before CP-2, confirm pinned evidence, zero unaccepted rows, human diff review. Present one CP-2 approval covering default-branch merge + `cleanup` + `openspec archive`; push/deploy separate.
5. Merge via `cp2-merge` (syncs drift + reruns Verify), run approved `cleanup`, archive workspaces and spec deltas.

## Hard lines

- Main edits no business code; `paseo-task-guard.json` locks Write scope, `ceshi` Red paths, `hanlin` (`openspec/changes/<change>/`), `chanpin`/`anchasi` read-only; workers spawn no subagents/reviewers.
- Stay in assigned worktree: never `cd` across checkouts (CLI `merge`/`acceptance`/`cp2-merge`/`plan`/`status` are location-independent). Missing deps = env fault (`hydrate` per lockfile; Verify frozen).
