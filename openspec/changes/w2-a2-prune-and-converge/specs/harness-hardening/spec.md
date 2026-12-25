## REMOVED Requirements

### Requirement: Narrow Slice Verification for Feature Landings
**Reason:** Retired with `lib/slice-dispatch.mjs` and `landSlice`; incremental verification lives in `tier2-verify --incremental`.
**Migration:** Use `wave_dispatch` inside a single `feat/*` worktree and `tier2-verify --incremental` for R2/R3 fix rechecks.

## ADDED Requirements

### Requirement: Write-Mode Profile Role Classification Hygiene
The Paseo daemon plugin SHALL NOT classify a write-mode session (`full-access`, `auto`, `bypassPermissions`, `accept-edits`) as `role: "chanpin", access: "reader"` merely because its provider/model matches `agent_profile_chanpin` when it lacks an explicit `pipeline.role=chanpin` label, `[Recon]` / `[Pipeline] chanpin` title, or strict read-only mode (`plan`/`read-only`).

#### Scenario: SCEN-W2A2-04 Write-mode Gemini Helium session not misclassified as chanpin reader
- **WHEN** `classifyCreateIntent` evaluates an `antigravity/gemini-helium` session in `full-access` mode without `pipeline.role=chanpin` or `[Recon]` title
- **THEN** its classified `access` is `"writer"` and `role` is NOT `"chanpin"`.

### Requirement: Zero-Conflict Repo Map in Common Git Dir
Auto-generated repo maps SHALL be written to `<commonGitDir>/paseo-repo-map.md` (never tracked `openspec/repo-map.md` unless `--tracked` is explicitly passed to `repo-map --write`), and `loadRepoMap` SHALL read `<commonGitDir>/paseo-repo-map.md` first with fallback to committed `openspec/repo-map.md` or `docs/repo-map.md`.

#### Scenario: SCEN-W2A2-05 Zero-conflict repo map stored inside git common dir
- **WHEN** `prepare-author` runs on a repository worktree
- **THEN** the generated repo map is written to `<commonGitDir>/paseo-repo-map.md` with zero tracked `openspec/repo-map.md` diff, and `loadRepoMap` reads it while still falling back to committed `openspec/repo-map.md` when absent.
