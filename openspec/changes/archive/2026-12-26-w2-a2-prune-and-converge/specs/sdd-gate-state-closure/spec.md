## ADDED Requirements

### Requirement: Unified Change-State File with Transparent Legacy Fallback
All CLI, hook, and plugin state readers and writers SHALL converge on `<gitDir>/paseo-change-state.json` (`{ version: 1, binding?, verify?, verifyIncremental?, risk? }`) with atomic temp-file writes, cleanup of superseded legacy files on write, and transparent fallback to legacy individual JSON files (`paseo-change-binding.json`, `paseo-tier2-verify.json`, `paseo-tier2-verify-incremental.json`, `paseo-risk-state.json`) when a key is absent from the unified file.

#### Scenario: SCEN-W2A2-02 Unified change-state round-trip with legacy fallback
- **WHEN** CLI/hooks/plugin read and write `binding`, `verify`, `verifyIncremental`, and `risk` via unified helpers
- **THEN** all four fields round-trip inside `<gitDir>/paseo-change-state.json`, superseded legacy files are cleaned on write, and legacy individual JSON files remain transparently readable when `paseo-change-state.json` is absent.
