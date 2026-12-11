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
- `pipeline-run.mjs plan` computes frontier/merge order; `prepare-integration` readies `integration/<change>`; `prepare-task` configures worktree, `install-hook`, `paseo-task-guard.json` (PreToolUse lock), and cache-first `brief.mjs`.
- Workers own vertical slices (tests, impl, Verify, `worker-check` w/ fast Red-Proof & zero-test/`EMPTY_TEST_RUN`/SCEN checks, commit). Full suite runs at FINAL; `static_check` runs in `worker-check`/`merge` (`Interface:` exports).
- For shared cross-layer types across concurrent tasks, prefer a Wave 0 `Kind: skeleton` typed stub checked by the compiler instead of Markdown interface copies.
- R0 checks frozen boundaries before CP-1; independent FINAL checks integrated conformance. Middle gates are mechanical.
- Git refs hold state; Paseo transports agents. Human owns CP-1, CP-2, push and destructive approval. Non-default worktree commits are pre-authorized.

## Roles

Pass role token to `create_agent` (hook resolves profile & `workspaceId`), or `list_profiles` outside CC (`lib/roles.mjs`).

| Profile | Scope |
|---|---|
| 调研（中书） `chanpin` | Read-only Stage 1 objective code facts (`baseline-facts.md` ≤15KB via `templates/recon.md`); never drafts specs/code. |
| 架构（翰林） `hanlin` | Contract author (`openspec/changes/<change>/` only) and arbiter; not its own R0. |
| 测试 `ceshi` | Independent Red only for `Review: strict`; task-scoped tests; immutable to worker. |
| 开发（工部） `gongbu` | Default owner of tests and implementation within Write scope. |
| 攻坚（高工） `gaogong` | Complex implementation (`Est: L` / `Risk-surface`) and bounded rework, not replanning. |
| 界面（将作） `jiangzuo` | UI specialization plus UI skill; selected when scope is UI-focused. |
| 审查（按察司） `anchasi` | Sole independent reviewer (`R0`, `FINAL`, Tier 2); read-only (PreToolUse-locked in CC; diff-reconciled). |
| 协调（尚书） `shangshu` | Optional thin Tier 3 dispatch and reconciliation; main session is default. |

`Review: strict` selects independent Red tests (recommended on `auth`+`persistence`/state machines); risk alone adds no tester. Render briefs with `brief.mjs <role>` (`templates/{author,tester,worker,reviewer}.md` + `templates/recon.md`). On quota/429, re-dispatch a fallback role in the same worktree with the same brief.

## Tools

All under `$PIPELINE_HOME` (pass `--help` for usage).

| Script | When |
|---|---|
| `profiles-check.mjs [--root <repo>] [--json]` | Read-only profile lint (`--json` returns `roles`, `findings`, `advisories`, `ok`). |
| `preflight.mjs` / `namespace.mjs` | Read-only repo capability probe and SCEN prefix check. |
| `pipeline-run.mjs prepare-author <change-dir>` | Stage 0 preflight, `--hydrate`, `namespace`, `repo-map --write`, `baseline-facts.md`. |
| `brief.mjs <role> --change <name> --repo <path>` | 3-layer cache-first brief (`repo-map`, `baseline-facts.md`, 1-hop sigs). |
| `freeze-check.mjs <change-dir> [--structural]` | Structural gate + ROI route, or R0 sign-off check. |
| `pipeline-run.mjs acceptance sync\|run\|check <dir>` | Compile `acceptance.md`; FINAL run (deduped) & audit (`templates/approvals.md`). |
| `pipeline-run.mjs plan\|status\|execute\|fanout <arg>` | Frontier/state, supervisor (`--mode auto\|light\|full --auto-final`), or Zero-Spec `fanout` (`--eval`). |
| `pipeline-run.mjs prepare-integration\|prepare-task` | Setup `integration`/task worktree, `install-hook`, guard JSON, `brief.mjs` (`--hydrate`). |
| `pipeline-run.mjs worker-check <change-dir> <T-id>` | Pre-report: scope, trailers, `ceshi` lock, Verify+Red-Proof/SCEN, `static_check`. |
| `pipeline-run.mjs merge\|cp2-merge <change-dir>` | Location-independent (`git-common-dir`); `merge`→`integration`, `cp2-merge` syncs+`--ff-only`. |
| `pipeline-run.mjs tier2-verify\|tier2-merge\|tier2-ship` | Tier 2 gate (Verify/Red-Proof/SCEN/`risk-scan`), `--ff-only` merge, or `tier2-ship`. |
| `pipeline-run.mjs risk-scan\|cleanup\|hydrate\|record-review\|radar\|report` | Diff risk scan, cleanup, hydration, sign-offs, worktree overlap `radar`, telemetry. |

## Entry and CP-1

Use 3 isolated stages (Stage 0 script → Stage 1 read-only facts → Stage 2 clean-context author).

1. Run `pipeline-run.mjs prepare-author openspec/changes/<change>` (clear main's seed before CP-1 if `author/<change>`). Dispatch read-only `chanpin` (`brief.mjs recon`) → `baseline-facts.md` (≤15KB); entropy overflow (`>2` caps/`>10` rules/`>12` scopes/`>8` tasks; severe `>=4`/`>24`/`>40` blocks) needs split or `Decided:` first.
2. Dispatch `hanlin` (`brief.mjs author`) with workspace, base SHA, `PIPELINE_HOME`, structural cmds, constants, confirmed decisions, rough DAG, and one 20–25m `create_heartbeat` backstop (delete on return). Author commits `proposal.md` rules, `specs/` + `--stage specs` (no full suite pre-spec), then `tasks.md` (`Verify with:`, `Entry:`, `Required:`) + `acceptance sync` + full `--structural`; on stall stop cleanly and reconcile author branch `git log` once instead of polling.
3. `handoff` route needs author `COMPLETE`, structural exit 0, and matching SHA; run `/tier2-handoff` + `/paseo-handoff`.
4. Resolve material human choices. Dispatch independent `anchasi` (`brief.mjs r0`, never author/Proposal contributor) for read-only R0 (`[Pipeline] anchasi R0`); reconcile HEAD, diff, untracked files. Maximum two package rounds (full, delta); unresolved blockers go to human accept or stop.
5. Present half-page CP-1 decision card (facts vs `[ASSUMPTION]`s, invariants/non-goals, examples, R0 findings, DAG/scopes/Verify/acceptance, route). Human confirms CP-1 for exact contract commit; freeze with `R0: pass(...)` or `R0: human-accept(@<sha>)`.

## Start and execute after CP-1

1. Commit contract on default branch. Prefer continuous-flow `pipeline-run.mjs execute openspec/changes/<change> [--mode auto|light|full] [--auto-final] [--strict-oracle]` (no wave barrier; 0-token pre-steer heal for dirty tree/deps/drift/`auto_fix_cmd`; auto retry escalation), or manual `prepare-integration --hydrate` + `prepare-task --hydrate` (`--replace-hooks` needs approval on foreign hooks).
2. Run `plan`; dispatch `ceshi` (`brief.mjs tester`) or worker (`brief.mjs worker`). If sandbox blocks `ceshi` commit, commit staged Red files via `PASEO_AGENT_ID=<ceshi-uuid>`. Workers run `worker-check` (fast Red-Proof+`EMPTY_TEST_RUN`/SCEN); `merge-task` checks `Interface:` exports and blocks `ceshi` Red edits without `--allow-test-infra`.
3. Run `merge` (location-independent), then `plan`. Worker retries twice; 4th branch needs human approval; steer or `/paseo-advisor` early. Never dispatch per-task `anchasi` reviews.
4. Keep at most one `*/15 * * * *` `create_heartbeat` per active `pipeline.change` (never `*/30`, never per child) and end turn for callbacks — never poll (`sleep`/`pgrep`). Delete heartbeat when `plan` finishes. On resume, reread Done lines & `plan`; never duplicate dispatch.
5. Post-CP-1 amendments need confirmation; new interface, security boundary, or scope cut needs human disposition and delta R0.

Gate failures, exit codes and interrupted merges: `templates/approvals.md` § Operator reference.

## FINAL and CP-2

1. Require all Done, none blocked, clean integration worktree. Capture full SHA; run full suite, `Required=yes` acceptance (`acceptance run`), and `risk-scan.mjs main <full-SHA>` (automated by `execute --auto-final`). Dispatch `anchasi` (`brief.mjs final`) on `main...<full-SHA>`. If suspected regression, check `git merge-base integration/<change> main` vs `main` and merge `main` if needed.
2. Record conformance in `review.md` via `record-review --mode final`. `DEVIATION` enters one repair wave (worktree worker, never main session); contract gaps need human disposition before CP-2. Never emit `ENHANCEMENT` or style nits.
3. Maximum two FINAL rounds: full then delta (`record-review` blocks round 3). Unresolved `NOT_MET`/`UNVERIFIABLE`: human picks `Accept` or `Terminate` per `templates/approvals.md` § FINAL after round 2.
4. Before CP-2, confirm pinned evidence, zero unaccepted rows, and human diff review. Present one unified CP-2 approval covering local default-branch merge + `cleanup` (`archive_workspace` + worktree/branch removal) + `openspec archive`; push/deploy separate.
5. Merge via `cp2-merge` (syncs drift + reruns Verify), run approved `cleanup`, archive workspaces and spec deltas on merged `main`.

## Hard lines

- Main session edits no business code (including worktrees); PreToolUse `paseo-task-guard.json` locks Write scope, `ceshi` Red paths, `hanlin` (`openspec/changes/<change>/` only), and `chanpin`/`anchasi` read-only (incl. Bash); workers spawn no subagents/reviewers.
- Stay in assigned worktree: never `cd` across checkouts (CLI `merge`/`acceptance`/`cp2-merge`/`plan`/`status` are location-independent via `git-common-dir`).
- Missing deps are environment faults: `hydrate` or install per lockfile; Verify/tests stay frozen. Cleanup, push and merge follow their gates.
