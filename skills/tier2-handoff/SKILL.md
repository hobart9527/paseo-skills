---
name: tier2-handoff
description: Fill the Tier 2 delegation brief (Authorization, Pending decisions, Slices, size estimate) and run the pre-dispatch check, then dispatch through /paseo-handoff. Use whenever Tier 2 work is delegated to another agent.
user-invocable: true
---

# Tier 2 Handoff

`/paseo-handoff` is bundled with Paseo and synced by the app, so it is not edited. Fill and check the brief, then invoke `/paseo-handoff`.

1. Heavy/serial work (post-`/brainstorming`, compacted, or `>80`-line edit on a `>=800`-line file): run Stage 0/1 `pipeline-run.mjs prepare-author openspec/changes/<name> --schema paseo-tier2 --hydrate` + read-only `chanpin` (`brief.mjs recon`) → `baseline-facts.md` (≤15KB) first.
2. Read `docs/tier2-handoff-brief.md` from the skills checkout. It is the only template; do not restate it.
3. Fill every Assignment field. `Slices` is serial by default, one line per slice, no DAG. Disjoint `≤5`-file vertical slices with frozen/no shared interfaces and Net-ROI `>=1.35x` (or context-hygiene split) run in parallel worktrees via `dispatch-slice` -> `mcp__paseo__create_agent` -> `land-slice` (≤4 slices, or `fanout` / `execute --mode light` when pre-manifested; never split by layer). A `handoff` route from `freeze-check` keeps its tasks as `Slices` unchanged.
4. Run `Pre-dispatch check`; do not dispatch while any item fails:
   - Missing `Delegate:`, `Testing:`, `Authorization:`, `Pending decisions`, `Slices`, `Risk:`, or `Contract:` (`none — <reason>` counts), or named contract fails `openspec validate <name> --strict`.
   - Requested independent Red lacks test paths, real interface, Verify, or `templates/tester.md`. Default owner testing adds no dispatch; verify Red evidence before handing the same branch to Delegate (never pick models by display name).
   - Move any must-pass defect-locking test into its slice as "change to …".
   - Unanswered risky operation / auth / money decision: ask user once with exact reply sentence and end turn.
5. Tell user the size estimate (files, lines, minutes) and slice count.
6. Single-track handoff uses `/paseo-handoff`; emergent disjoint slices use `dispatch-slice` -> `mcp__paseo__create_agent` -> `land-slice`, and planned ≤4 disjoint slices use `execute --mode light` or `fanout` (merged before step 8). If `tasks.md` exists, render JIT prompts via `brief.mjs tier2 --change <name> --repo <wt> [--task T-01]` (`handoff-progress.md`); else paste brief.
7. Track progress by finished slices and Git tips, not elapsed time; forward hard-risk questions verbatim.
8. Delivery Evidence recheck: run `pipeline-run.mjs tier2-ship <base> [--auto-review]` (location-independent Verify + `risk-scan.mjs` + fast Red-Proof + `--ff-only` merge) or `tier2-verify <base> [--change-dir openspec/changes/<name>]`. If `REVIEW_REQUIRED`, run 1+1 `anchasi` (`brief.mjs tier2-review`) + `record-review --mode tier2`; present unresolved `BLOCKED` verbatim before merge.
