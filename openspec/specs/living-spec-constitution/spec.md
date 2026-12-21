# living-spec-constitution Specification

## Purpose

Upgrade `paseo-tier2` from single-change contracts into a zero-friction Living Spec workflow aligned with OpenSpec 2.4.1 by surfacing existing capabilities before authoring, injecting project-level domain constitutions from `openspec/config.yaml`, and validating schema/delta hygiene without adding blocking ceremony.

**Invariants & Non-Goals:**
- **Zero execution friction:** Missing `openspec/specs/` or missing `openspec/config.yaml` MUST fail-open silently with zero errors or new blocking gates.
- **ADR-0015 pruning discipline:** Keep 1 schema (`paseo-tier2`), 2 hard hooks, and existing CLI/plugin commands; do NOT switch to 4-artifact `spec-driven`, `store`/`workset`, or prompt-only `lifecycle` hooks for safety gates.
- **Lean prompt budget:** Injected capability inventories and project constitutions MUST be bounded (`<=2400B` each) to preserve prompt cache efficiency.

## Requirements

### Requirement: Existing Capabilities Inventory During Authoring

`prepare-author` SHALL resolve relative `<change-dir>` against `--repo` when supplied, SHALL scan existing `openspec/specs/**/spec.md` capabilities (id, relative path, and purpose summary), and SHALL write an `## Existing Capabilities` section into `baseline-facts.md` plus return `existingCapabilities` in JSON output. Missing or empty `openspec/specs/` SHALL succeed cleanly.

#### Scenario: SCEN-LSC-01 prepare-author resolves against --repo and surfaces existing capabilities

- **WHEN** `prepare-author openspec/changes/<name> --repo <wt> --scaffold --json` runs from outside `<wt>` in a repo containing existing `openspec/specs/<cap>/spec.md` files (and also in a repo with no `openspec/specs/`)
- **THEN** the change is scaffolded inside `<wt>` (not caller CWD), `baseline-facts.md` lists existing capability IDs and purposes with `MODIFIED`/`REMOVED` reuse guidance, JSON includes `existingCapabilities`, and repos without `openspec/specs/` succeed with `existingCapabilities: []`

### Requirement: Project Domain Constitution Auto-Injection

`lib/openspec.mjs` SHALL expose `readProjectConstitution(repoRoot, maxBytes)` to extract `context` and `rules` from `openspec/config.yaml` (bounded to `<=2400B`, returning empty string when absent). `prepare-author`, `dispatch-slice` (`buildSliceBrief`), `brief.mjs tier2`, and `brief.mjs tier2-review` SHALL automatically inject `## Project Domain Constitution` when non-empty and remain unchanged when absent.

#### Scenario: SCEN-LSC-02 Domain constitution from openspec/config.yaml propagates to authoring, workers, and reviewer

- **WHEN** a repo defines `context:` and `rules:` in `openspec/config.yaml` and runs `prepare-author`, `dispatch-slice --prepare-only`, `brief.mjs tier2`, and `brief.mjs tier2-review` (and when `openspec/config.yaml` is absent)
- **THEN** all four outputs include `## Project Domain Constitution` bounded within budget containing the project's `context`/`rules`, and all four succeed cleanly with no constitution header when `openspec/config.yaml` is missing

### Requirement: Delta Evolution Guidance and Schema Validation

`openspec-schema-tier2/schema.yaml` and `templates/spec.md` SHALL guide authors to inspect existing `openspec/specs/` first (`MODIFIED`/`REMOVED` delta evolution instead of duplicating capability names) and to record explicit retirement/negative invariants so `ceshi` Red tests verify removals as well as additions. The `paseo-tier2` schema SHALL pass `openspec schema validate paseo-tier2`.

#### Scenario: SCEN-LSC-03 paseo-tier2 schema and template encode delta/retirement guidance and pass schema validate

- **WHEN** `openspec-schema-tier2/schema.yaml`, `openspec-schema-tier2/templates/spec.md`, and `openspec schema validate paseo-tier2` are inspected
- **THEN** schema and template instruct inspecting existing capabilities before creating new ones, using `MODIFIED`/`REMOVED` deltas and explicit retirement/negative invariants, and `openspec schema validate paseo-tier2` exits 0

### Requirement: Dogfood Repository Constitution and Synced Runtime Docs

`paseo-skills` SHALL include a concise `openspec/config.yaml` (`schema: paseo-tier2`, `context`, `rules`) encoding its permanent ADR-0015 / ADR-0018 constitution, SHALL sync `docs/tier2-contract.md` and `skills/paseo-pipeline/SKILL.md`, and SHALL pass the full `paseo-pipeline` test suite and plugin typecheck without regressions.

#### Scenario: SCEN-LSC-04 paseo-skills dogfoods openspec/config.yaml and passes full verification

- **WHEN** `readProjectConstitution` reads `paseo-skills/openspec/config.yaml`, docs are inspected, and `run-all.sh` + plugin `tsc --noEmit` run
- **THEN** `paseo-skills/openspec/config.yaml` yields a non-empty bounded constitution covering zero-bloat and separation-of-powers invariants, `docs/tier2-contract.md` and `SKILL.md` document `openspec/config.yaml` and Living Spec delta reuse, and all tests and typechecks pass
