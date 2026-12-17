# Tier 2 Contract

Progressive native OpenSpec (`paseo-tier2`: `specs/` + `tasks.md`), written before first source edit. Same `SCEN-*` and `tasks.md` format as Tier 3 — scaling needs **zero rewrite**.

Write it only when the change alters behaviour a caller/user can observe. **Tier 2-Light** (single-session worktree) or mechanical work writes `Contract: none — <reason>` and closes via `tier2-verify.mjs <base> --auto-verify`; **Tier 2-Heavy** (slice relay / `gongbu`) scaffolds `paseo-tier2`.

```text
openspec/changes/<name>/
  .openspec.yaml          # schema: paseo-tier2
  baseline-facts.md       # optional Stage 0/1 facts (<=15KB; JIT-inlined by brief.mjs tier2)
  specs/<capability>/spec.md
  tasks.md
```

**Fast Path:** Skip Tier 3 `SKILL.md` (`proposal.md`/`acceptance.md` omitted). Run `prepare-author <dir> --schema paseo-tier2 --scaffold --hydrate` in worktree. Parallel: emergent `<=5`-file disjoint slices use `dispatch-slice` (radar+guard+workspace+JIT brief; auto-bases on feature branch) -> `create_agent` -> `land-slice` (lands to feature branch); planned 2–4 disjoint slices use `fanout` or `execute --mode light`. Optional `.paseo/harness.json` configures domain verify, invariants & risk paths.

## spec.md & tasks.md
- `spec.md`: `## Purpose` (50+ chars, new only) + `## ADDED | MODIFIED | REMOVED Requirements`; `### Requirement:` (SHALL) + `#### Scenario: SCEN-<CAP>-NN <title>` (`WHEN`/`THEN`, `path:line`).
- `tasks.md`: `- [ ] 1.1 T-01 <goal>`, `Depends on:` (≤2 parallel tracks), `Write scope:`, `Entry:`, `Interface:` (export-checked), `Verify with:`, `Scenarios: SCEN-...`. `- **Verify:**` ok.

## Check, Delivery & Archive
1. `openspec validate <name> --strict` exits 0 before coding.
2. Precheck: `tier2-verify.mjs <base> --working-tree` (`radar`); close: `tier2-ship <base> [--auto-review]` / `land-slice` (runs invariants + narrow Red-Proof, `--ff-only` merges, and auto-runs `openspec archive <name> -y`).
3. After `/ship`, confirm auto-archive on `<default>` and start a fresh session (before `autoCompactWindow - 33K` or ≥2 worktree compactions).

Scales to Tier 3 (`tasks >= 4` and (`maxWidth >= 3`, `weightedSpeedup >= 1.6` or `maxWidth >= 2`, `weightedSpeedup >= 1.8`)): set `schema: paseo-pipeline` in `.openspec.yaml`, add `Depends on:` + `proposal.md`, run `acceptance sync` + `/paseo-pipeline` (`fanout` handles 2–4 bounded disjoint slices).
