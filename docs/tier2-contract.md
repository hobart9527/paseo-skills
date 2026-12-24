# Tier 2 Contract (ADR-0019)

Requires OpenSpec CLI **>= 2.4.1** (`openspec --version`) and the `paseo-tier2` schema linked by `skills/paseo-pipeline/install.sh`.

Lean native OpenSpec (`paseo-tier2`: `specs/` + `tasks.md`), aligned before code when a change alters caller/user-observable behavior. Mechanical edits or small isolated fixes use **Tier 2-Lite** (`bind-change --none "<reason>"` or `--contract-none "<reason>"`). Multi-module or external behavior/data-model/state-machine changes use **Tier 2-Spec** (`bind-change <name>`).

**Living Spec reuse & project constitution:** Before authoring, `prepare-author` lists existing `openspec/specs/` capabilities in `baseline-facts.md`: evolve existing capabilities with `MODIFIED`/`REMOVED` delta headings instead of duplicating names, and record explicit retirement/negative invariants. `openspec/config.yaml` (`schema: paseo-tier2`, `context`, `rules`) supplies the project domain constitution, auto-injected into briefs as `## Project Domain Constitution` (bounded `<=2400B`; absent config fails open silently).

**Direct-Worktree default (ADR-0019):**
- Default binding (`bind-change <name>`) validates `openspec validate --strict` + Tier 1 `contract-check` (hard-fails dir scopes, pseudo closure tasks, missing/empty/unverified `baseline-facts` `path:line` facts, `immutableTests` overlap, duplicate/unclaimed/undeclared `SCEN-*`, missing `## Design Seams` on >=2 active tasks, and missing UI `Acceptance:`; advises on `>5` files, monolith bundles, and oversized changes) and freezes a checkbox-normalized `specHash`. `change_start({ size: "spec" })` sets `pendingSpec: true` so non-`openspec/` edits remain locked (`--adopt-existing` is unconditionally refused on `pendingSpec`, and `--none`/`--clear` cannot downgrade or clear an OpenSpec binding) until `bind-change <name>` succeeds.
- `spec.md` MUST capture black-box observable `WHEN/THEN` outcomes and negative/retirement invariants (never just restate newly created internal component names). `tasks.md` starts with a compact `## Design Seams` header and distinguishes automated `Verify with:` from real-entry `Acceptance:` (UI tasks always require `Acceptance:` and at closure require `evidence.json` `PASS` entries with non-empty in-repo `artifact` files outside `openspec/`, or spec-frozen `- **Acceptance waiver:**` bullets in `specs/`; `evidence.json` never injects SCEN traceability, and `strictTdd` does not exempt UI evidence). Receipts record `closureRequested` and OpenSpec gates refuse receipts from non-closure runs.
- Work directly in **1 `feat/*` worktree** (single continuous writer, or disjoint `writeScope` same-worktree file-lease waves where concurrent writers do not commit). Use `amend-change --reason "<text>"` for `<=2` same-target refinements (appends `## Amendments`, refreshes `specHash`, logs `spec_amended`). Never split review-fix into parallel slices.
- **Opt-in `--strict-tdd` (ADR-0018 separation of powers):** Pass `bind-change <name> --strict-tdd` (or `strict_tdd: true` in `.openspec.yaml`) **only** when you explicitly want mandatory `ceshi` Red-first acceptance locking (`RED_ORACLE_REQUIRED`, `IMMUTABLE_TEST_IN_SCOPE`, `immutablePaths`, and `orchestrator_direct_code_edit` lock). Recommended for deterministic backend/money/protocol invariants; off by default for UI/UX. Locked `immutableTests` remain protected whenever present.
- `HUMAN_ACCEPT` always requires an explicit non-vague `--reason` (`>=10` chars, never bare `"继续"`/`"ok"`; `ai_human_accept_unconfirmed`) quoting the user's approval. When `1+1` is exhausted, `slice_review` (`extraRound: true`) / `record-review --extra-round` allow **1 user-approved extra delta review round** on a new repair SHA.

```text
openspec/changes/<name>/
  .openspec.yaml          # schema: paseo-tier2 (optional strict_tdd: true)
  proposal.md             # optional; holds ## Amendments written by amend-change
  baseline-facts.md       # Stage 0/1 facts (## Verified Code Facts required before bind-change)
  specs/<capability>/spec.md
  tasks.md
```

## Check, Delivery & Archive
1. Precheck during build: targeted tests + real browser/E2E for UI (`tier2-verify <base> --working-tree --fast` optional).
2. Outer gate (`feat/* -> main`): `tier2-verify <base> --auto-verify --closure` (full suite + PGID RSS/timeout watchdog, strict OpenSpec + `SCEN-*` + `immutableTests` GREEN, `risk-scan`, `radar`).
3. On `REVIEW_REQUIRED`, run 1+1 heterogeneous `anchasi` (`slice_review` or `brief.mjs tier2-review --snapshot`), fix `BLOCKED` single-owner on the same `feat/*` branch (`brief.mjs repair --findings <file>`).
4. After explicit user confirmation, `tier2-merge` / `tier2-ship <base>` (`--ff-only`, auto `openspec archive <name> -y`, clears binding, removes merged worktree).
