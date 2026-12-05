# Tier 2 Contract

Progressive native OpenSpec (`paseo-tier2`: `specs/` + `tasks.md`), written before first source edit. Uses the same `SCEN-*` and `tasks.md` format as Tier 3 so scaling needs **zero rewrite**.

Write it only when the change alters behaviour a caller/user can observe. **Tier 2-Light** (single-session worktree change without handoff slices) or mechanical work writes `Contract: none — <reason>` instead and closes with `tier2-verify.mjs <base> --auto-verify`; **Tier 2-Heavy** (slice relay or `gongbu` handoff) scaffolds `paseo-tier2`.

```text
openspec/changes/<name>/
  .openspec.yaml          # schema: paseo-tier2
  baseline-facts.md       # optional Stage 0/1 facts (<=15KB; JIT-inlined by brief.mjs tier2)
  specs/<capability>/spec.md
  tasks.md
```

**Fast Path:** Stay on this doc (skip Tier 3 `SKILL.md` unless scaling); omit `proposal.md`/`acceptance.md`. In linked worktree, run `prepare-author <dir> --schema paseo-tier2 --scaffold --hydrate` (+ optional `repo-map --write`) and batch writes. Parallel slices (`>=2`, `maxWidth>=2`) can run `freeze-check --light` + `execute --mode light`; single-slice relay uses `brief.mjs tier2 --task T-01` + `handoff-progress.md`.

## spec.md & tasks.md
- `spec.md`: `## Purpose` (50+ chars, new only) + `## ADDED | MODIFIED | REMOVED Requirements`; `### Requirement:` (SHALL) + `#### Scenario: SCEN-<CAP>-NN <title>` (`WHEN`/`THEN`, `path:line`).
- `tasks.md`: `- [ ] 1.1 T-01 <goal>`, `Depends on:` (real deps only, ≤2 parallel tracks), `Write scope:`, `Entry:`, `Verify with:`, `Scenarios: SCEN-...`. Legacy `- **Verify:**` works too.

## Check, Delivery & Archive
1. `openspec validate <name> --strict` exits 0 before coding.
2. Precheck edits with `tier2-verify.mjs <base> --working-tree`; mark `[x]` and run committed `tier2-verify.mjs <base> --change-dir openspec/changes/<name> [--auto-review]` (`--strict-oracle` verifies Red non-tautology). Or run 1+1 reviewer + `record-review --mode tier2`.
3. After `/ship` merges to `<default>`, run `openspec archive <name> -y` on `<default>` and start a fresh session for the next feature.

Grows into concurrent DAG (`tasks >= 4` and `maxWidth >= 3`, or `maxWidth >= 2`, `weightedSpeedup >= 1.8`): switch `.openspec.yaml` to `schema: paseo-pipeline`, add `Depends on:` + `proposal.md`, run `acceptance sync` + `/paseo-pipeline`.
