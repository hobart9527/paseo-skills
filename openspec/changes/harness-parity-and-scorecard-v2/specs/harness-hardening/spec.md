## ADDED Requirements

### Requirement: Aligned Principles, Skill, and Plugin Overview Docs
`docs/architecture/harness-principles-and-north-star.md`, `skills/paseo-pipeline/SKILL.md`, and `skills/paseo-pipeline/plugin/OVERVIEW.md` SHALL stay aligned with the landed G3, G2a, and Scorecard v2 behavior while preserving valid relative links and all existing doc assertions.

#### Scenario: SCEN-HPS-06 Principles, SKILL.md, and plugin OVERVIEW.md match landed behavior with valid links
- **WHEN** the docs alignment verification checks `harness-principles-and-north-star.md`, `SKILL.md`, and `plugin/OVERVIEW.md`
- **THEN** all three reflect the landed sub-orchestrator/G2a/Scorecard v2 updates, keep G1 and G4-G7 accurately tracked, resolve all local relative markdown links, and keep `docs/ARCHITECTURE.md` and prior scenario assertions intact
