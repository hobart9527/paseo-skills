# Baseline Facts

- Generated: 2026-12-24T23:57:44.998Z | Change: `golden-path-scheduler` | Branch: `feat/golden-path-scheduler` | HEAD: `114b2bfb8bbf` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `MODIFIED` or `REMOVED` deltas instead of duplicating them.

- `harness-hardening` (openspec/specs/harness-hardening/spec.md): Harden the Paseo micro-slice golden path, eliminate control-plane deadlocks and blind spots, bring independent review into the 1-hop async plugin control plane, and prune high-friction or dead harness code without losing hard safety invariants.
- `intent-scoped-golden-path` (openspec/specs/intent-scoped-golden-path/spec.md): Harden the ADR-0019 Direct-Worktree Golden Path into an intent-scoped Phase delivery sequence.
- All other IDs: `living-spec-constitution`, `sdd-contract-enforcement`, `sdd-contract-ladder`, `sdd-gate-state-closure`, `sdd-separation-of-powers`

## Verified Code Facts

- Baseline LOC (HEAD `114b2bfb8bbf`): production `.mjs/.js/.ts/.sh` under `skills/paseo-pipeline` (excluding `node_modules/`, `dist/`, `test/`) = **13,004 LOC** (`tools.ts` 1,395, `openspec.mjs` 1,075, `watchdog.ts` 962, `config.ts` 788, `merge-ops.mjs` 672, `slice-dispatch.mjs` 605, `tier2-verify.mjs` 536, `guards.ts` 509, `hook-core.mjs` 506, `review-record.mjs` 500, `bash-guard.mjs` 480, `verify-runner.mjs` 477, `tool-guard-hook.mjs` 419, `state.ts` 395, `pipeline-run.mjs` 385, `tool-output-hook.mjs` 379, `paseo.mjs` 314); tests under `skills/paseo-pipeline/test` = **10,157 LOC**.
- Telemetry test-pollution root cause: `skills/paseo-pipeline/lib/verify-runner.mjs:68` deletes `childEnv.NODE_TEST_CONTEXT` before spawning subprocesses; `skills/paseo-pipeline/lib/hook-core.mjs:465-467` and `skills/paseo-pipeline/plugin/server/config.ts:301-302` only guard against `process.env.NODE_TEST_CONTEXT` when `PIPELINE_TELEMETRY_FILE` is unset, allowing temp/fixture runs spawned from tests to append directly to `~/.paseo/harness-metrics.jsonl`.
- Convergent review loop gap: `skills/paseo-pipeline/plugin/server/state.ts:75-103` `TrackedReviewRecord` does not persist structured `findings` (P0/P1 summary, `sha`, `agentId`, `reviewWorktree`, `providerPair`) across rounds; `skills/paseo-pipeline/plugin/server/tools.ts:1185-1226` unconditionally calls `ws.agents.create(...)` cold-starting a brand-new `anchasi` reviewer on every `slice_review` invocation without warm reuse or `priorFindings` + `prevSha..HEAD` delta injection.
- Tier 2-Lite placeholder leak: `skills/paseo-pipeline/brief.mjs:85-93` only substitutes `<change>`, `<base>`, `<sha>`, `<workspace>`, `<branch>`, `<command>` and leaves `<R1..R5, user's own words; at most 5>`, `<evidence per R; ...>`, `<files / functions>`, `<base + tip SHA, ...>` verbatim from `docs/tier2-reviewer-brief.md:5-11` when `found.mode === 'none'` or no OpenSpec change exists (`skills/paseo-pipeline/brief.mjs:154-169`).
- Provider fault pattern gap: `skills/paseo-pipeline/plugin/server/policy.json:4` (`providerFaultPattern`) covers 429/502/503/504/quota/rate-limit/overloaded/ECONNRESET/service unavailable, missing model-unavailable/no-access (`selected model.*may not exist|not have access`), `unrecognized_model`, auth expiry, and silent empty exit.
- `verify-runner` & `tier2-verify` cache scope: `skills/paseo-pipeline/tier2-verify.mjs:339` sets `rFile = (workingTreeMode || verifyLayer === 'incremental' || !gDir) ? null : path.join(gDir, 'paseo-tier2-verify.json')`, so incremental/repair-round verification neither caches nor reuses `treeSha` receipts; `skills/paseo-pipeline/plugin/server/tools.ts:1076-1091` validates `paseo-tier2-verify.json` only for final `slice_review`.
- `wave_dispatch` hard-fails on concurrency cap: `skills/paseo-pipeline/plugin/server/tools.ts:471-480` returns `isError: true` (`stage: "concurrency-cap"`) when `activeWriters.length >= cap` instead of queuing ready tasks in a DAG queue and draining them when slots release; `wave_dispatch` only accepts single-task input (`skills/paseo-pipeline/plugin/server/tools.ts:413-423`).
- Orphan workspace / temp snapshot leak: `skills/paseo-pipeline/plugin/server/tools.ts:74-81` (`releaseSnapshotWorktree`) runs `git worktree remove` without archiving the Paseo workspace opened at `skills/paseo-pipeline/plugin/server/tools.ts:1172`; `~/.paseo/projects/workspaces.json` holds **1,065** entries (106 temp/review), `workspaces.v2.json` holds **1,119** entries (111 temp/review), and daemon logs show 74 `Workspace folder no longer exists` warnings.
- Daemon `turn_failed` root cause (read-only audit): all **31** `turn_failed` events across `~/.paseo/*daemon.log` are `WorkspaceAutoName.generateBranchNameFromFirstAgentContext` calling `claude` with hardcoded `claude-haiku-5-5` (error: `"There's an issue with the selected model (claude-haiku-5-5). It may not exist or you may not have access to it."`, diagnostic: `[claude-code:unrecognized_model] {"model":"meta","query_source":"generate_session_title"}`).
- Config profile collision (read-only audit): `~/.paseo/config.json` maps both `agent_profile_shangshu` and `agent_profile_gongbu` to `claude/flash`.
- Legacy dual-track & duplication: `skills/paseo-pipeline/lib/slice-dispatch.mjs` (605 LOC), `plugin/server/merge-train.ts` (213 LOC), `slice_dispatch`/`slice_land` tools in `plugin/server/tools.ts` (~380 LOC), duplicated telemetry/policy/worktree helpers between `plugin/server/config.ts` (788 LOC) and `lib/hook-core.mjs` (506 LOC), and `paseo-task-guard.json` vs `paseo-task-guards/<agentId>.json` legacy fallback.

## Affected Existing Tests

- `skills/paseo-pipeline/test/brief.test.mjs`
- `skills/paseo-pipeline/test/convergence.test.mjs`
- `skills/paseo-pipeline/test/intent-scoped-golden-path.test.mjs`
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs`
- `skills/paseo-pipeline/test/adr-0019-golden-path.test.mjs`
- `skills/paseo-pipeline/test/harness-p0-safety.acceptance.test.mjs`
- `skills/paseo-pipeline/test/harness-v7-plan-a.test.mjs`
- `skills/paseo-pipeline/test/rw-scope-and-audit.test.mjs`
- `skills/paseo-pipeline/test/sdd-separation-of-powers.test.mjs`
- `skills/paseo-pipeline/test/tool-guard-hook.test.mjs`
- `skills/paseo-pipeline/test/tool-output-hook.test.mjs`
- `skills/paseo-pipeline/test/pipeline-run.test.mjs`
- `skills/paseo-pipeline/test/risk-scan.test.mjs`
- `skills/paseo-pipeline/test/wave-b-context-verify.test.mjs`

## Project Domain Constitution

context:
  paseo-skills domain constitution (permanent ADRs).
  ADR-0015 zero-bloat pruning discipline: one schema (paseo-tier2), two hard hooks, lean telemetry, zero-friction Tier 2-Lite.
  ADR-0019 direct-worktree golden path (amends ADR-0018): 1 Change = 1 feat/* worktree by default, enabling inner loop (amend-change for <=2 same-target refinements, same-worktree disjoint file-lease concurrency), strict feat->main outer gate (tier2-verify --closure + RSS watchdog + risk-scan + heterogeneous anchasi + human-only HUMAN_ACCEPT).
  Opt-in separation of powers: pass --strict-tdd (strict_tdd: true) for mandatory ceshi Red-first separation and orchestrator edit lock on high-determinism backend/money/protocol invariants; locked immutableTests stay protected whenever present.
rules:
  specs:
    - Inspect existing capabilities in openspec/specs/ first; reuse them with MODIFIED/REMOVED deltas, never duplicate names.
    - Record explicit retirement/negative invariants so acceptance tests assert removals too.
  tasks:
    - Keep one schema and two hard hooks; prefer cohesive vertical tasks on one feat/* worktree over artificial micro-slicing.
    - Never split review-fix or 1-3 file bugfixes into parallel slices; preserve outer-gate verification in every Verify with command.
