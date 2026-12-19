# Tier 2 Contract

Lean native OpenSpec (`paseo-tier2`: `specs/` + `tasks.md`), written before first source edit when a change alters caller/user-observable behavior. Mechanical edits or isolated fixes write `Contract: none — <reason>` and close via `tier2-verify.mjs <base> --auto-verify`.

```text
openspec/changes/<name>/
  .openspec.yaml          # schema: paseo-tier2
  baseline-facts.md       # optional Stage 0/1 facts (<=15KB; JIT-inlined by brief.mjs tier2)
  specs/<capability>/spec.md
  tasks.md
```

**Fast Path:** Run `prepare-author <dir> --schema paseo-tier2 --scaffold --hydrate` in worktree. Parallel disjoint `<=5`-file micro-slices use the single default concurrent track: `dispatch-slice` (radar + `paseo-task-guard.json` + workspace + JIT brief; auto-bases on feature branch) -> `mcp__paseo__create_agent` -> `land-slice` (verifies & fast-forward lands to feature branch). Optional `.paseo/harness.json` configures domain verify, invariants & risk paths.

## Check, Delivery & Archive
1. `openspec validate <name> --strict` exits 0 when a contract exists.
2. Precheck: `tier2-verify.mjs <base> --working-tree --fast` (`radar`); close: `tier2-ship <base> [--auto-review]` / `land-slice` (drift-safe `--ff-only` merge + auto `openspec archive <name> -y`).
3. On review `BLOCKED`, fix on the same branch via `brief.mjs repair --findings <file>` (max 1+1 rounds).
