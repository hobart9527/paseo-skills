---
name: tier2-handoff
description: Fill the Tier 2 delegation brief and hand off a cohesive feat/* worktree task (or optional isolated slice/* wave) per ADR-0019. Use whenever Tier 2 work is delegated to another agent.
user-invocable: true
---

# Tier 2 Handoff (ADR-0019)

`/paseo-handoff` is bundled with Paseo and synced by the app, so it is not edited. Fill and check the brief, then invoke `/paseo-handoff`.

1. Heavy/multi-module work: run `pipeline-run.mjs prepare-author openspec/changes/<name> --schema paseo-tier2 --scaffold --hydrate` and fill `baseline-facts.md` (`## Verified Code Facts`) first.
2. Read `docs/tier2-handoff-brief.md` from the skills checkout.
3. Prefer **1 cohesive `feat/*` worktree** handed to 1 continuous writer (code + tests together). For medium changes (`6–15` files), organize into sequential Phases and optionally dispatch disjoint **same-worktree file-lease** writers (`metadata["pipeline.control"].writeScope`; concurrent leased writers MUST NOT run `git commit/reset/checkout`). Use isolated `slice_dispatch` -> `slice_land` worktrees **only** for mutually exclusive environments or `--strict-tdd` `ceshi` Red slices; never split review-fix into parallel slices.
4. Run `Pre-dispatch check`:
   - Missing `Delegate:`, `Testing:`, `Authorization:`, `Pending decisions`, `Risk:`, or `Contract:` (`none — <reason>` counts), or named contract fails `openspec validate <name> --strict`.
   - Unanswered risky operation / auth / money decision: ask user once with exact reply sentence and end turn.
5. Tell user the size estimate (files, lines, minutes).
6. Render JIT prompts via `brief.mjs tier2 --change <name> --repo <wt>` (or `brief.mjs repair --findings <file>` for review fixes on the same `feat/*` branch).
7. Track progress by Phase checkpoints, real verification evidence (browser/E2E for UI), and Git tips.
8. Outer gate (`feat/* -> main`): run `pipeline-run.mjs tier2-verify <base> --auto-verify --closure` + `risk-scan`. If `REVIEW_REQUIRED`, run 1+1 `anchasi` (`slice_review` / `brief.mjs tier2-review --snapshot`); present unresolved `BLOCKED` verbatim before merge.
