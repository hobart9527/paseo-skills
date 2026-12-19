---
name: tier2-handoff
description: Fill the Tier 2 delegation brief (Authorization, Pending decisions, Slices, size estimate) and run the pre-dispatch check, then dispatch through /paseo-handoff. Use whenever Tier 2 work is delegated to another agent.
user-invocable: true
---

# Tier 2 Handoff

`/paseo-handoff` is bundled with Paseo and synced by the app, so it is not edited. Fill and check the brief, then invoke `/paseo-handoff`.

1. Heavy/serial work (post-`/brainstorming`, compacted, or `>80`-line edit on a `>=800`-line file): run Stage 0 `pipeline-run.mjs prepare-author openspec/changes/<name> --schema paseo-tier2 --hydrate` and write verified facts into `baseline-facts.md` (≤15KB) first.
2. Read `docs/tier2-handoff-brief.md` from the skills checkout. It is the only template; do not restate it.
3. Fill every Assignment field. `Slices` is serial by default, one line per slice, no DAG. Disjoint `≤5`-file vertical slices with frozen/no shared interfaces run in parallel worktrees via the single default concurrent track: `dispatch-slice` -> `mcp__paseo__create_agent` -> `land-slice` (≤4 slices; never split by layer).
4. Run `Pre-dispatch check`; do not dispatch while any item fails:
   - Missing `Delegate:`, `Testing:`, `Authorization:`, `Pending decisions`, `Slices`, `Risk:`, or `Contract:` (`none — <reason>` counts), or named contract fails `openspec validate <name> --strict`.
   - Requested independent Red lacks test paths, real interface, or Verify. Default owner testing adds no dispatch; verify Red evidence before handing the same branch to Delegate (never pick models by display name).
   - Move any must-pass defect-locking test into its slice as "change to …".
   - Unanswered risky operation / auth / money decision: ask user once with exact reply sentence and end turn.
5. Tell user the size estimate (files, lines, minutes) and slice count.
6. Single-track handoff uses `/paseo-handoff`; disjoint parallel slices use `dispatch-slice` -> `mcp__paseo__create_agent` -> `land-slice` (merged before step 8). Render JIT prompts via `brief.mjs tier2 --change <name> --repo <wt>` (`baseline-facts.md`, `repo-map.md`, `handoff-progress.md`); for review fixes on the same branch use `brief.mjs repair --findings <file>`.
7. Track progress by finished slices and Git tips, not elapsed time; forward hard-risk questions verbatim.
8. Delivery Evidence recheck: run `pipeline-run.mjs tier2-ship <base> [--auto-review]` (location-independent Verify + `risk-scan.mjs` + drift-safe `--ff-only` merge) or `tier2-verify <base> [--change-dir openspec/changes/<name>]`. If `REVIEW_REQUIRED`, run 1+1 `anchasi` (`brief.mjs tier2-review`) + `record-review --mode tier2`; present unresolved `BLOCKED` verbatim before merge.
