## Purpose
<!-- New capabilities only: one or two sentences (50+ characters) on what this capability is for. Delete this section for an existing capability. -->
<!-- Optional Invariants & Non-Goals: state non-negotiable business invariants (idempotency, auth, data integrity) and explicit non-goals so scope/assumptions stay bounded. -->

<!-- FIRST: inspect existing capabilities in openspec/specs/ (baseline-facts.md, `openspec list --specs`, `openspec show "<id>" --type spec --json --no-scenarios`).
     Reuse an existing capability with MODIFIED / REMOVED / RENAMED delta headings instead of duplicating its name.
     Record explicit retirement / negative invariants (deleted legacy paths, forbidden terms/fallbacks) under REMOVED
     or as negative assertions so ceshi Red tests assert removals too. -->

## ADDED Requirements

### Requirement: <!-- requirement name -->
The system SHALL <!-- requirement text -->

#### Scenario: SCEN-<CAP>-01 <!-- optional description -->
<!-- 格式 SCEN-<能力缩写>-<两位序号>，全 change 内唯一且不与未归档 change 冲突。
     Black-box observable contract ONLY: give concrete user/caller inputs -> observable outcomes / error / rollback.
     Do NOT use newly created internal component or file names as the sole THEN oracle.
     Include negative / retirement invariants (what legacy path is removed or what must NOT break).
     UI acceptance normally requires `evidence.json` PASS entries with a non-empty in-repo `artifact` file (outside `openspec/`).
     Exceptional waiver ONLY (frozen by specHash at bind-change, audited by reviewer): add `- **Acceptance waiver:** <specific reason >=10 chars>` inside the Scenario block. Never write waivers into evidence.json. -->
- **WHEN** <!-- condition -->
- **THEN** <!-- observable user/caller outcome -->
- **AND** <!-- negative / retirement invariant (e.g., forbidden fallback or preserved read-only rule) -->

#### Scenario: SCEN-<CAP>-02 <!-- optional description -->
- **WHEN** <!-- condition -->
- **THEN** <!-- expected outcome -->
