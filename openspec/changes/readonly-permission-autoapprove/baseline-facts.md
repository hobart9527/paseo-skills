# Baseline Facts

- Generated: 2026-12-26T07:57:35.439Z | Change: `readonly-permission-autoapprove` | Branch: `feat/readonly-permission-autoapprove` | HEAD: `10b048f5b6fb` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `ADDED` deltas instead of duplicating them.

- `paseo-scheduler-plane` (openspec/specs/paseo-scheduler-plane/spec.md): Native Paseo scheduling plane, plugin hooks, watchdog loop, and zero-bloat pruning.
- `harness-hardening` (openspec/specs/harness-hardening/spec.md): Hard safety invariants, bash guard enforcement, and review-pass separation of powers.
- `intent-scoped-golden-path` (openspec/specs/intent-scoped-golden-path/spec.md): Direct-Worktree Golden Path docs and execution invariants.

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/policy.json:21` — `readOnlyModeByProvider.antigravity` is `"plan"`; this remains unchanged.
- `@getpaseo/plugin` lifecycle metadata (`agent.permission.before` has `waits: false`) is a fire-and-forget notification hook whose payload is `{ agent: PluginHookAgent; request: AgentPermissionRequest }`; answering requires calling `paseo.agents.ref(agentId).respondToPermission({ requestId, response })`.
- `@getpaseo/protocol` `agent-types.d.ts` — `AgentPermissionRequest` carries `{ id, provider, name, mcp?, kind, title?, description?, input?, detail?, suggestions?, actions?, metadata? }`; `AgentPermissionResponse` is `{ behavior: "allow", ... } | { behavior: "deny", ... }`.
- `@getpaseo/client` `index.d.ts` — `PaseoAgentHandle` exposes `readonly pendingPermissions` and `respondToPermission({ requestId, response })`.
- `skills/paseo-pipeline/plugin/server/guards.ts:1-519` — exports `classifyCreateIntent`, `checkAdmission`, `evaluateAgentCreateBefore`, `evaluateAgentOpenBefore`, and `recoverSessionIntent`; contains no `isSafeReadOnlyShellCommand`, `extractPermissionShellCommand`, or `evaluatePermissionBefore` yet.
- `skills/paseo-pipeline/plugin/index.server.ts:102-286` — registers `agent.create.before`, `agent.open.before`, `agent.create.after`, `agent.turn.before`, `agent.turn.after`, `agent.close.after`, and `agent.archive.after`; does not register `agent.permission.before` yet.
- `skills/paseo-pipeline/plugin/server/watchdog.ts:1045-1064` — `startWatchdog` runs every `30_000` ms calling `checkReviewers`, `checkStaleWriters`, `reapExpiredRetainedSnapshots`, and `reapOrphanManagedWorkspaces`; does not sweep `pendingPermissions` yet.
- `skills/paseo-pipeline/lib/bash-guard.mjs:376-419` — `assessAiHumanAccept` (lines 376-391) and `assessSelfSignedReviewPass` (lines 393-419) match `/\brecord-review\b/i` on every split segment without skipping read-only search/display commands (`rg`, `grep`, `egrep`, `fgrep`, `ag`, `ack`, `echo`, `printf`, `git grep/log/show/diff`).
- `skills/paseo-pipeline/test/run-all.sh:7` — runs `node --test test/*.test.mjs` with isolated `PIPELINE_TELEMETRY_FILE`, so new `test/readonly-permission-autoapprove.test.mjs` is automatically discovered.
- `skills/paseo-pipeline/test/plugin-control-plane.test.mjs:38` — transpiles a hardcoded list (`index.server`, `config`, `state`, `guards`, `scheduler`, `watchdog`, `tools`), so no new `.ts` files may be added under `plugin/server/`.
- Baseline D7 production LOC at `10b048f` is `13,332` across `36` files (`skills/paseo-pipeline/test/worktree-workspace-lifecycle.test.mjs:402` asserts `<= 13333`).

## Affected Existing Tests

- `skills/paseo-pipeline/test/scorecard-and-pow.test.mjs:296` (`SCEN-HSP-05`) — asserts `docs/ARCHITECTURE.md` retains `2026-12-25`.
- `skills/paseo-pipeline/test/wave1-high-roi-gaps.test.mjs:485` (`SCEN-W1-06`) — asserts D5 `已采集`/`AgentUsage`, D6/D8 `[PLANNED]`.
- `skills/paseo-pipeline/test/w2-a3-continuous-wave-planning.test.mjs:487` (`SCEN-W2A3-08`) — asserts `SKILL.md`, `plugin/OVERVIEW.md`, and principles doc retain W2-A3 markers.
- `skills/paseo-pipeline/test/harness-parity-scorecard-v2.test.mjs:376` (`SCEN-HPS-06`) — asserts valid relative markdown links and v2 markers.
- `skills/paseo-pipeline/test/worktree-workspace-lifecycle.test.mjs:377` (`SCEN-WWL-06`) — asserts D7 LOC `<= 13333` and zero new `.ts` files under `plugin/server/`.

## Project Domain Constitution

context:
  paseo-skills domain constitution (permanent ADRs).
  ADR-0015 zero-bloat pruning discipline: one schema (paseo-tier2), two hard hooks, lean telemetry, zero-friction Tier 2-Lite.
  ADR-0019 direct-worktree golden path (amends ADR-0018): 1 Change = 1 feat/* worktree by default, enabling inner loop, strict feat->main outer gate.
rules:
  specs:
    - Inspect existing capabilities in openspec/specs/ first; reuse them with MODIFIED/REMOVED/ADDED deltas, never duplicate names.
    - Record explicit retirement/negative invariants so acceptance tests assert removals too.
  tasks:
    - Keep one schema and two hard hooks; prefer cohesive vertical tasks on one feat/* worktree over artificial micro-slicing.
    - Never split review-fix or 1-3 file bugfixes into parallel slices; preserve outer-gate verification in every Verify with command.
