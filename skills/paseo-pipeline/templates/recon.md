# Recon & Proposal Research Brief

Mode: `RECON` (read-only Stage 1 fact compiler). Goal: `<question / change-id>`.

Read-only: investigate using parallel `Grep`/`Glob`/`Read` (and `preflight.mjs` when needed), without editing code, drafting Spec prose, inventing architecture, or committing. Return objective sizing & code facts (`≤ 15KB`) for `openspec/changes/<change>/baseline-facts.md`, labeling every claim `Verified (path:line)` vs `[UNVERIFIED]` / `[ASSUMPTION]`.

## Scope

1. **End-to-end call chain & natural vertical seams**: trace `entry -> transform/state -> side-effect/persistence sink` (`path:line`), real types/enums/storage constraints, and distinct package/directory scopes. Name **natural vertical seams** where work splits cleanly vs. files sharing mutable state or unfrozen types that MUST stay in one slice.
2. **Entropy & parallelizability**: count distinct capabilities, rules (`R*`), affected business files, and whether work splits cleanly into `>=4` substantive non-overlapping `Write scope` tasks with `maxWidth >= 3` and `weightedSpeedup >= 1.6` (or `maxWidth >= 2` with `weightedSpeedup >= 1.8`), or 2–4 bounded disjoint Tier 2 slices via `dispatch-slice`/`fanout` (else serial Tier 2). Flag `SPLIT_RECOMMENDED` if `>2` capabilities, `>10` rules, `>12` business source files, or `>8` tasks.
3. **Real entry & existing tests**: real user-facing route/CLI/UI entry points (`Entry:`) and existing test files covering them (`path:line`), plus any baseline failure notes.
4. **Risk surfaces & invariants**: flag any touch on `auth/security`, `concurrency/idempotency`, `persistence/schema`, `money/billing`, `external-write`, or changed test assertions, plus key business invariants guarding this path (`path:line`).
5. **Concept owners & installed utilities**: for each touched concept, list the existing owner (`path:line` of constant/type/validation/helper/config default), and when introducing a new utility capability check `package.json` (never read lockfiles) to reuse installed dependencies; list any superseded path + its callers (marking contract callers: exported API, persisted schema, external protocol).
6. **Open decisions, gaps & `[ASSUMPTION]`s**: material product/hard-risk choices, missing gateway capabilities, or external/prod behaviors unseen in code (`[ASSUMPTION]` + how to verify) requiring human confirmation before authoring.

## Return

- **Recommended tier & entropy check**: `Tier 1` | `Tier 2` | `Tier 3` (or `SPLIT_RECOMMENDED` with proposed small vertical splits) + rationale
- **Verified Code Facts & Vertical Seams** (`path:line` evidence, call chain, natural split seams vs must-keep-together state)
- **Concept Owners, Installed Utilities & Superseded Paths** (owner `path:line`, reusable deps, parallel copies, contract callers; or `none`)
- **Existing Invariants & Unverified `[ASSUMPTION]`s** (note verification method for each assumption)
- **Affected Existing Tests & Entries** (`Entry` + test paths)
- **Candidate slices / rough DAG** (if Tier 2+)
- **Risk surfaces & open decisions** (or `none`)
