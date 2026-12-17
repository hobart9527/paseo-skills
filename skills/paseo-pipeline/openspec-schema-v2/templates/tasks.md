# Tasks

## Wave 0 — Executable Skeleton

- [ ] 1.1 T-01 Freeze shared cross-layer types, schema migration, and typed service stubs
  - Depends on: none
  - Write scope: <shared-types-and-stubs>
  - Interface: <path>#<symbol>
  - Entry: CLI `<smoke-test-cmd>`
  - Est: S
  - Kind: skeleton
  - Review: mechanical
  - Verify with: `<narrow-verify-cmd>`
  - Scenarios: none

## Wave 1 — Parallel Vertical Slices

- [ ] 2.1 T-02 <Slice A observable goal>
  - Uses: T-01
  - Write scope: <module-dir-or-files>, <test-files>
  - Entry: `<METHOD /api/... or UI route>`
  - Est: M
  - Review: standard
  - Verify with: `<narrow-verify-cmd>`
  - Scenarios: SCEN-<CAP>-01, SCEN-<CAP>-02
