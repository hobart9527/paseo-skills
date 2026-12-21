# sdd-separation-of-powers Specification Delta (Phase 0)

## ADDED Requirements

### Requirement: Hermetic Write, Glob, and Bash Guard Confinement
`tool-guard-hook.mjs`, `lib/hook-core.mjs`, and `lib/bash-guard.mjs` SHALL enforce caller-worktree guards on cross-worktree absolute `Write`/`Edit` paths, fix `**` glob matching, block guarded-worker shell write escapes and `$VAR` targets, use `pathsOverlap` for `immutablePaths`, and avoid false `orchestrator_direct_code_edit` denials.

#### Scenario: SCEN-P0-01 Cross-worktree Write/Edit escape and broken glob scopes are blocked
- **WHEN** a guarded worker in a linked slice worktree invokes `Write`/`Edit` with an absolute path targeting the primary checkout or a sibling worktree, OR `isPathWithinScopes` evaluates a `**` glob scope such as `src/**/*.mjs`
- **THEN** `tool-guard-hook.mjs` denies the cross-worktree write using the caller worktree's `paseo-task-guard.json`, and `isPathWithinScopes` matches nested paths (`src/a/b/c.mjs`) while rejecting non-matching extensions (`src/a/b/c.txt`)

#### Scenario: SCEN-P0-02 Guarded worker Bash write escapes are blocked and immutablePaths overlaps enforced
- **WHEN** a guarded worker executes `patch`, `perl -i`, `truncate`, `git apply`, `git checkout -- <file>`, `git restore <file>`, or writes/removes `$TARGET` (`echo x > $FILE`, `rm $TARGET`), OR runs `rm` on a directory overlapping `immutablePaths`
- **THEN** `assessBashWriteEscape` denies the command with a guard violation reason code

#### Scenario: SCEN-P0-03 Bound orchestrator legitimate operations avoid false direct-edit blocks
- **WHEN** an orchestrator on a bound `Tier 2-Spec` feature worktree runs `git push`, writes `handoff-progress.md`, runs `git restore openspec/changes/foo/tasks.md`, or edits a file outside the worktree
- **THEN** `tool-guard-hook.mjs` and `assessBashWriteEscape` do NOT falsely deny with `orchestrator_direct_code_edit`, while direct edits to `src/` or `test/` inside the bound worktree remain denied

### Requirement: Read-Only Role Failover Cannot Escalate modeId
When failover resolves a healthy fallback profile for a read-only role (`chanpin`, `anchasi`), neither `hooks/tool-guard-hook.mjs` nor `plugin/server/guards.ts` SHALL overwrite `modeId` with a write-role `modeId` (`auto`, `accept-edits`, `bypasspermissions`, `full-access`).

#### Scenario: SCEN-P0-04 Read-only role failover preserves non-write modeId in hook and plugin
- **WHEN** `chanpin` or `anchasi` primary provider is cooling down and failover selects a fallback profile whose `modeId` is a write mode (such as `auto` or `full-access`)
- **THEN** both `hooks/tool-guard-hook.mjs` and `plugin/server/guards.ts` switch the provider/model pair without escalating `modeId` to a write mode

### Requirement: Closure Immutable Test Integrity and Single Spec Digest (One-In, One-Out)
`tier2-verify.mjs` SHALL reuse `computeSpecHash` (retiring `computeContractDigest`), reject static verify commands from satisfying `commandCoversImmutable`, treat default-branch 40-char SHA bases as closure, and recognize matching non-JS broad runners for immutable tests while keeping strict JS bare `npm test` checks.

#### Scenario: SCEN-P0-07 Closure rejects static commands, SHA base bypass, and duplicate digest
- **WHEN** `tier2-verify --closure` runs with a static command (`node --check test/a.test.mjs`) targeting an immutable test, OR `tier2-verify` is given a 40-char SHA pointing to the default branch commit, OR a non-JS repo runs `cargo test`/`go test`/`pytest` covering immutable tests
- **THEN** static commands do not satisfy `commandCoversImmutable`, SHA default-branch base triggers closure checks, non-JS runners avoid false `IMMUTABLE_TEST_UNVERIFIED`, and `tier2-verify.mjs` delegates contract hashing to `computeSpecHash` with `computeContractDigest` removed

### Requirement: Unbound ceshi Slice Never Forges Change Binding
`dispatchSlice` and `landSlice` SHALL NOT fabricate `guard.change` or `paseo-change-binding.json` from `cleanSlug` when no real OpenSpec change is bound.

#### Scenario: SCEN-P0-11 Unbound ceshi slice preserves clean binding state
- **WHEN** a `role: "ceshi"` slice runs and lands without a bound OpenSpec change
- **THEN** `paseo-task-guard.json.change` is `null` and `paseo-change-binding.json` is NOT created with a fabricated `cleanSlug` change name
