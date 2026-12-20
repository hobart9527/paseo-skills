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
     Give concrete business inputs -> expected outputs / failure rollback (avoid vague adjectives).
     Executable Verify lives in tasks.md (`Verify with:` + `Entry:`). -->
- **WHEN** <!-- condition -->
- **THEN** <!-- expected outcome -->

#### Scenario: SCEN-<CAP>-02 <!-- optional description -->
- **WHEN** <!-- condition -->
- **THEN** <!-- expected outcome -->
