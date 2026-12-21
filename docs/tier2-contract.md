# Tier 2 Contract

Requires OpenSpec CLI **>= 2.4.1** (`openspec --version`; install with `npm install -g @fission-ai/openspec@2.4.1`) and the `paseo-tier2` schema linked by `skills/paseo-pipeline/install.sh`.

Lean native OpenSpec (`paseo-tier2`: `specs/` + `tasks.md`), written before first source edit when a change alters caller/user-observable behavior. Mechanical edits or isolated fixes use the **Tier 2-Lite** lane by recording an explicit opt-out reason (`bind-change --none "<reason>"` or `--contract-none "<reason>"`; plugin `slice_dispatch.contractNone`). `>=2` slices, `>5` changed source files, `docs/specs/` edits, or external behavior/data-model/state-machine/cross-layer changes require **Tier 2-Spec** (a bound `paseo-tier2` change before code; prose-only `docs/specs/*.md` never replaces it).

**Living Spec reuse & project constitution:** Before authoring, `prepare-author` (and the plugin/CLI dispatch briefs) lists existing `openspec/specs/` capabilities in `baseline-facts.md` (`openspec list --specs` / `openspec show "<id>" --type spec --json --no-scenarios`): evolve existing capabilities with `MODIFIED`/`REMOVED` delta headings instead of duplicating capability names, and record explicit retirement/negative invariants so `ceshi` Red tests assert removals too. `openspec/config.yaml` (`schema: paseo-tier2`, `context`, `rules`) supplies the project domain constitution (for `paseo-skills`: ADR-0015 zero-bloat pruning and ADR-0018 separation of powers), which `prepare-author`, `dispatch-slice`, `brief tier2`, and `brief tier2-review` auto-inject as `## Project Domain Constitution` (bounded <=2400B; missing config fails open silently). The `paseo-tier2` schema passes `openspec schema validate paseo-tier2`.

Branch-level binding lives in `<gitDir>/paseo-change-binding.json` (`bind-change <name>` / `--none "<reason>"` / `--clear`) and overrides ambiguous unarchived `openspec/changes/` directories; slice worktrees inherit it. On a feature branch, `bind-change <name>` refuses post-hoc binding after non-`openspec/` changes (`code 47`, `SPEC_AFTER_CODE`) and records a checkbox-normalized `specHash` (`SPEC_DRIFT` fails `dispatch-slice` and `tier2-verify` if specs or task definitions change; ticking `[x]` preserves it). Static R0 `contract-check` runs comments/fences-safe SCEN coverage checks, sizing/Wave-0 advisories, and stale-change warnings in `<500ms`.

On bound **Tier 2-Spec** changes (ADR-0018), a test-only `role: "ceshi"` Red oracle slice MUST land first: `land-slice` checks test-only scope, claimed `SCEN-*` traceability, and genuine non-zero failure (rejecting exit `0` as `RED_TEST_PASSED_PREMATURELY`), then locks landed test paths in `binding.immutableTests`. Implementers (`gongbu`/`gaogong`/`jiangzuo`) fail `code 48` (`RED_ORACLE_REQUIRED` / `IMMUTABLE_TEST_IN_SCOPE`) before Red tests land or if scope overlaps `immutableTests`, lock `immutablePaths` in `paseo-task-guard.json`, and fail `land-slice` (`code 42`) on out-of-band modification. Orchestrators cannot directly edit non-`openspec/` files on bound feature worktrees (`orchestrator_direct_code_edit`). `HUMAN_ACCEPT` requires an explicit non-vague `--reason` (`>=10` chars, never bare `"继续"`/`"ok"`; `ai_human_accept_unconfirmed`) quoting the user's chat approval, and when `1+1` is exhausted `slice_review` (`extraRound: true`) / `record-review --extra-round` allow **1 user-approved extra delta review round** on a new repair SHA.

`tier2-verify`, `tier2-ship`, `tier2-merge`, and `land-slice` auto-detect and strictly validate the bound/active/in-diff OpenSpec change even when `--change-dir` is omitted. `dispatch-slice` / plugin `slice_dispatch` validate the bound change before creating the slice worktree and inline shared Purpose/Invariants plus the task's `SCEN-*` context into the worker brief (`--change <name> --task <T-id>`; unique active change auto-binds). `land-slice` marks the completed task `[x]`; closure (`tier2-verify --closure`) hard-fails on unchecked non-deferred tasks, untraced `SCEN-*` IDs, deleted `immutableTests`, or drifted `specHash`, and verifies immutable tests pass GREEN; bound merge archives + clears the binding.

```text
openspec/changes/<name>/
  .openspec.yaml          # schema: paseo-tier2
  baseline-facts.md       # optional Stage 0/1 facts (<=15KB; JIT-inlined by brief.mjs tier2)
  specs/<capability>/spec.md
  tasks.md
```

**Fast Path:** Run `prepare-author <dir> --schema paseo-tier2 --scaffold --hydrate` in worktree. Parallel disjoint `<=5`-file micro-slices use the single default concurrent track: `dispatch-slice` (radar + `paseo-task-guard.json` + workspace + JIT brief; auto-bases on feature branch; `--change <name> --task <T-id>` binds the frozen OpenSpec contract) -> `mcp__paseo__create_agent` -> `land-slice` (verifies & fast-forward lands to feature branch). Optional `.paseo/harness.json` configures domain verify, invariants & risk paths.

## Check, Delivery & Archive
1. `openspec validate <name> --strict` exits 0 when a contract exists; the pipeline auto-detects and enforces this during `tier2-verify` / `tier2-ship` / `tier2-merge` / `land-slice` and dispatches.
2. Precheck: `tier2-verify.mjs <base> --working-tree --fast` (`radar`); close: `tier2-ship <base> [--auto-review]` / `land-slice` (drift-safe `--ff-only` merge + auto `openspec archive <name> -y`).
3. On review `BLOCKED`, fix on the same branch via `brief.mjs repair --findings <file>` (max 1+1 rounds).
