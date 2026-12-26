## ADDED Requirements

### Requirement: Read-Only Permission Auto-Approve Documentation Alignment
`skills/paseo-pipeline/SKILL.md`, `skills/paseo-pipeline/plugin/OVERVIEW.md`, and `docs/architecture/harness-principles-and-north-star.md` SHALL document the read-only permission auto-approval hook/watchdog sweep and `bash-guard.mjs` search/display exemption while preserving all existing assertions and relative links.

#### Scenario: SCEN-RPA-05 Aligned docs, valid links, preserved invariants, and zero new server TS files
- **WHEN** documentation and repository invariant checks inspect `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`, and `docs/ARCHITECTURE.md`
- **THEN** all relative markdown links resolve, `marks missing signals UNVERIFIED` remains in `SKILL.md`, `docs/ARCHITECTURE.md` remains untouched (`2026-12-25`), and all prior scorecard, Wave 1, W2-A3, parity, and lifecycle documentation assertions pass
- **AND** no new `.ts` files exist under `skills/paseo-pipeline/plugin/server/`.
