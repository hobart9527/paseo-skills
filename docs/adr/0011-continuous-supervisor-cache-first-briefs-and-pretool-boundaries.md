# ADR-0011: Continuous Supervisor, Cache-First Briefs, and PreTool Boundaries

- **Status:** Accepted; executor partially superseded by [ADR-0015](0015-single-micro-slice-track-and-pruning-discipline.md)
- **Date:** 2026-12-05
- **Context:** Wave 1+2 telemetry across 750 live events revealed remaining execution friction and token waste: wave barriers stalling fast DAG branches behind slow siblings, dynamic headers busting cross-worker prefix caches, manual worktree `cd`/lookup/merge ceremony (`tier2-verify` -> `tier2-merge`), missing PreToolUse enforcement of frozen `Write scope` and `ceshi` immutability, LLM steer turns spent on deterministic faults (`dirty_worktree`, missing deps, `BASE_DRIFT`, `auto_fix_cmd`), slow `git worktree` shadow checkouts, and unchecked `Interface:` / zero-test passes.

## Decision

1. **Cache-First 3-Layer Brief & 1-Hop Context (`templates/worker.md`, `templates/tester.md`, `lib/code-context.mjs`, `brief.mjs`):**
   - Place invariant role rules (Layer 0) and change-shared context (`repo-map.md`, core invariants, shared `skeleton` interfaces in Layer 1) strictly before `## Task Dispatch` (Layer 2) so sibling workers share an identical prefix cache key.
   - Add 1-hop static import target extraction (`summarizeImportedSignatures`) and import-centrality ranking in `generateRepoMap`.
2. **Location-Independent CLI, Auto-`workspaceId`, `tier2-ship`, and PreTool Boundaries (`pipeline-run.mjs`, `hooks/tool-guard-hook.mjs`, `hooks/tier-write-hook.mjs`):**
   - Auto-inject matching active local `workspaceId` in `tool-guard-hook.mjs`; support `merge`/`cp2-merge`/`acceptance`/`plan`/`status` from any checkout; add atomic `tier2-ship`.
   - Persist per-worktree `paseo-task-guard.json` in `prepare-task` and enforce O(1) PreToolUse boundaries in `tier-write-hook.mjs` and Bash write-escape checks in `tool-guard-hook.mjs` (`task_scope_violation`, `ceshi_red_immutable`, `readonly_role_*`, `hanlin_outside_openspec`).
3. **Continuous DAG Supervisor, 0-Token Healer & Fast Calibrated Oracle (`lib/executor.mjs`, `lib/oracle-check.mjs`, `lib/verify-runner.mjs`, `worker-check.mjs`, `merge-task.mjs`, `tier2-verify.mjs`):**
   - Replace wave barriers in `lib/executor.mjs` with an event-driven ready pool, `Uses:` speculative parallelism + serial merge queue, role/retry escalation, deterministic 0-token pre-steer healers, and `--auto-final` 1+1 closure.
   - Run shadow oracle checks on `os.tmpdir()` `GIT_INDEX_FILE` checkouts (0 `git worktree` entries), reject zero-test runs via `parseTestOutput`, enforce declared `Interface:` exports in `merge-task.mjs`, and propagate `SCEN -> test` traceability into briefs and evidence.

## Consequences

- Asymmetric DAGs pipeline immediately, deterministic failures recover without burning LLM turns, out-of-scope edits fail at PreToolUse turn 0, and shadow oracle checks leave zero worktree artifacts.

## 5-Question Fitness Assessment

1. **Single Source:** Scope matchers, role registries, test output parsers, interface checks, and auto-fix config readers live once under `lib/`.
2. **Enable Before Deny:** Auto-injects `workspaceId`, heals dirty/deps/drift/static faults before steering, and ships Tier 2 in one command.
3. **Cross-Tier Symmetry:** `parseTestOutput`, `EMPTY_TEST_RUN`, fast shadow oracle, and traceability apply symmetrically across Tier 2 and Tier 3.
4. **Measurable & Prunable:** Emits structured telemetry (`supervisor_heal`, `oracle_check`, `tier_write`, `tool_guard` `subCode`) for 30-day pruning.
5. **Runtime, Cache & Attention Cost:** Keeps hook top-level imports `node:*`-only, maximizes prompt prefix sharing, and drops `git worktree` oracle overhead.
