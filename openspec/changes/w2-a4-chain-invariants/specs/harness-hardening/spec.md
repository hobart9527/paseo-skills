## ADDED Requirements

### Requirement: Segmented Multi-Change `pre-push` Gate Verification
`hooks/pre-merge-commit-gate.mjs` SHALL partition multi-commit `pre-push` ranges into contiguous zero-gap per-Change segments via `buildCandidateShasForCommit` and `partitionPushSegments`, evaluating every segment independently via `evaluateRangeGate` so valid sequential Changes pass while unreviewed high-risk commits cannot be smuggled before or after a signed merge.

#### Scenario: SCEN-W2A4-03 Segmented pre-push passes sequential valid Changes and blocks smuggling
- **WHEN** `pre-merge-commit-gate.mjs --hook=pre-push` evaluates a push containing two sequential Changes on `main` (signed+archived high-risk Change A followed by low-risk Change B, or two signed+archived high-risk Changes A+B), OR an unreviewed high-risk Change appended after a signed Change, OR an unreviewed high-risk commit placed immediately before a signed `--no-ff` merge commit (`skills/paseo-pipeline/hooks/pre-merge-commit-gate.mjs:211`)
- **THEN** valid multi-Change pushes exit `0` after every segment passes independently, while pushes containing an unreviewed high-risk segment (either after a signed Change or right before a signed `--no-ff` merge commit) exit non-zero
