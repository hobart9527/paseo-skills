# Proposal: W2-A2 Pure Subtraction, State Convergence, Zero-Conflict Repo Map & Entropy GC

Execute Phase W2-A2 of Plan A-Split inside `paseo-pipeline` to cut legacy complexity and achieve a net production LOC reduction of at least `-1,500` LOC (from `14,699` baseline to `<= 13,000` LOC):

1. **T-01 (Pure subtraction — retire legacy `slice_dispatch` / `slice_land` / `MergeTrain` track):** Delete `lib/slice-dispatch.mjs` and `plugin/server/merge-train.ts` (extracting `runPipelineJson` and `notifyParentQueued` into `plugin/server/config.ts`); expose only the 5 Golden Path plugin tools (`change_start`, `wave_dispatch`, `wave_extend_lease`, `slice_review`, `wave_status`); remove `slices` / `mergeTrain` paths from `watchdog.ts`, `state.ts`, `index.server.ts`, and `pipeline-run.mjs`; drop dead helper functions in `lib/hook-core.mjs`, `lib/openspec.mjs`, `lib/paseo.mjs`, and `plugin/server/*`; update legacy tests while preserving active Golden Path, SDD, review, lease, DAG queue, safety hook, scorecard, and proof-of-work coverage.
2. **T-02 (State-source convergence, control-state compaction & role misclassification fix):** Unify `<gitDir>/paseo-change-state.json` (`{ version: 1, binding?, verify?, verifyIncremental?, risk? }`) via `lib/change-state.mjs` and `plugin/server/config.ts` with atomic temp-file writes and transparent legacy file fallback; tighten `ControlStateStore` TTLs (`6h` completed reviews/leases/queue, `24h` continuations), drop legacy `slices` on save, and clear `findingsReportSummary` on terminal non-retained review consumption; stop profile-inferring `role: "chanpin", access: "reader"` on write-mode sessions sharing `antigravity/gemini-helium`.
3. **T-03 (Zero-conflict `.git/paseo-repo-map.md` & session hygiene brake):** Write auto-generated repo maps to `<commonGitDir>/paseo-repo-map.md` instead of tracked `openspec/repo-map.md` (`repo-map --write --tracked` opt-in); read `<commonGitDir>/paseo-repo-map.md` first with fallback to committed `openspec/repo-map.md` / `docs/repo-map.md`; track `changesStartedBranches` on orchestrator agents and emit `sessionHygieneWarning` when starting a 2nd+ distinct feature branch in one session.
4. **T-04 (`entropy-gc` CLI & docs alignment):** Add dry-run-by-default `pipeline-run.mjs entropy-gc [--repo <path>] [--apply] [--ttl-min <n>] [--json]` in `lib/entropy-gc.mjs` (`<= 160` LOC) safely cleaning only clean merged linked worktrees and expired detached review snapshots; align `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`, and `docs/ARCHITECTURE.md`.

## Non-Goals

- No merge into `main`, no `tier2-ship`, no `git push`.
- No Paseo plugin reload or daemon restart.
- No edits to `~/.paseo/config.json`, `~/.claude/CLAUDE.md`, `~/.paseo/task-routing.md`, or `/Users/hobart/Codex/approval-hub`.
- No self-signed `record-review --verdict PASS` or `HUMAN_ACCEPT`.
