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

**Fast Path:** Stay here (skip Tier 3 `SKILL.md`); omit `proposal.md`/`acceptance.md`. In linked worktree, run `prepare-author <dir> --schema paseo-tier2 --scaffold --hydrate` and batch writes. Parallel slices (`>=2` disjoint tracks, Net-ROI `>=1.35x` or context-hygiene): use `pipeline-run.mjs fanout <manifest.json> [--eval]` (no OpenSpec) or `freeze-check --light` + `execute --mode light` (`specs/`); serial relay uses `brief.mjs tier2 --task T-01` + `handoff-progress.md`.

## spec.md & tasks.md
- `spec.md`: `## Purpose` (50+ chars, new only) + `## ADDED | MODIFIED | REMOVED Requirements`; `### Requirement:` (SHALL) + `#### Scenario: SCEN-<CAP>-NN <title>` (`WHEN`/`THEN`, `path:line`).
- `tasks.md`: `- [ ] 1.1 T-01 <goal>`, `Depends on:` (≤2 parallel tracks), `Write scope:`, `Entry:`, `Interface:` (export-checked), `Verify with:`, `Scenarios: SCEN-...`. `- **Verify:**` ok.

## Check, Delivery & Archive
1. `openspec validate <name> --strict` exits 0 before coding.
2. Precheck: `tier2-verify.mjs <base> --working-tree` (+ `pipeline-run.mjs radar`); close: `pipeline-run.mjs tier2-ship <base> [--auto-review]` or `tier2-verify.mjs <base> --change-dir openspec/changes/<name>` (fast Red-Proof on; `record-review` 1+1 cap).
3. After `/ship` merges to `<default>`, run `openspec archive <name> -y` on `<default>` and start a fresh session.

Scales to Tier 3 (`tasks >= 4` and (`maxWidth >= 3`, `weightedSpeedup >= 1.6` or `maxWidth >= 2`, `weightedSpeedup >= 1.8`)): set `schema: paseo-pipeline` in `.openspec.yaml`, add `Depends on:` + `proposal.md`, run `acceptance sync` + `/paseo-pipeline` (`fanout` handles 2–4 bounded disjoint slices).
