---
name: ship
description: One command, no arguments, no confirmation: merge the current branch into the default branch and push to GitHub origin (PR automatically when the default branch is protected), then ask once to clean up branch, worktree, OpenSpec change, and Paseo workspace. Use when the user says "ship", "合并到 main 并 push", "merge and push".
user-invocable: true
---

# Ship

Goal: merge `<source>` into `<default>`, push to `origin`, then ask once to clean up trailing state. Other branches/worktrees stay untouched.

`/ship` is standing authorization to merge `<source>` into `<default>` and push `origin`. Run straight through; only pause on a real blocker under **Exceptions & Options**.

## Flow

1. **Preflight & Commit (in `<source>`).**
   - `<default>`: `git symbolic-ref --short refs/remotes/origin/HEAD` minus `origin/` (fallback: `gh repo view --json defaultBranchRef -q .defaultBranchRef.name`, then local `main` / `master`). `<source>`: current branch (`git worktree list` for `<main-dir>`, `--git-dir` vs `--git-common-dir` for `<in-worktree>`).
   - Untracked scratch files (`handoff-progress.md`, `.DS_Store`) never block — delete untracked scratch files before verify so `dirty_worktree` does not trigger. Never stage secrets (`.env*` except `.example`, `*.pem`/`*.key`, credentials).
   - Commit intended tracked and new source/doc/test changes cleanly in one atomic commit (`feat:`/`fix:`/`docs:`/`refactor:`, `git commit -m` or `-F - <<'EOF'`, `Co-Authored-By` trailer). On detached HEAD, create `ship/<short-sha>` to preserve work. On `<default>`: commit small Tier 1 edits cleanly if unprotected, then verify & push if ahead of `origin/<default>` (else end "nothing to ship"); if protected (PR mode), branch off (`git checkout -b ship/<short-sha>`) and ship via PR; if uncommitted `<default>` edits exceed Tier 1, ask to escalate (`pipeline-run.mjs escalate-tier2 <slug>`) or confirm.
   - Mode: **PR** if `gh api repos/{owner}/{repo}/branches/<default>/protection` returns 200 or `gh api repos/{owner}/{repo}/rules/branches/<default>` is non-empty; otherwise (including 404, empty rules, HTTP 403 on private repos, or non-GitHub) **local**.
   - Local-mode early read-only check: if `<in-worktree>`, inspect `<main-dir>` read-only (current branch & `git status --porcelain`) before heavy work. If `<main-dir>` is dirty or not on `<default>` (and not auto-switchable), go to **Exceptions & Options** (check file overlap first).

2. **Verify (in `<source>` at tip SHA).**
   - When `<in-worktree>` and `<source>` touches `openspec/changes/<name>/` or exceeds Tier 1 (`>3` source files, `>=2` scopes, or `>80`-line edit on a `>=800-line` source file per `git diff --name-only <default>...HEAD` / diff stats): run `node "${PIPELINE_HOME:-$HOME/.claude/skills/paseo-pipeline}/pipeline-run.mjs" tier2-verify <default>` (pass `--change-dir openspec/changes/<name>` if present, else `--auto-verify` or `--verify "<cmd>"`; in local mode with clean `<main-dir>` on `<default>`, location-independent `tier2-ship <default> --auto-review` verifies, runs Red-Proof + review, and `--ff-only` merges in one step).
   - On `REVIEW_REQUIRED` (no `BLOCKED` verdict yet): independent review needs no user confirmation — re-run with `--auto-review` to auto-dispatch `anchasi` and record the verdict at tip SHA, or manually render brief (`pipeline-run.mjs brief tier2-review --base <default> --repo .`), dispatch `anchasi` via Paseo (`create_agent`), record verdict (`pipeline-run.mjs record-review --mode tier2`), re-run `tier2-verify` (reuses cached receipt), and proceed to Step 3 on `PASS`.
   - On `BLOCKED` / `NOT_MET` (or if `anchasi` returns `BLOCKED` / Paseo dispatch is unavailable): require a recorded `PASS` at tip SHA or explicit user words accepting the unreviewed delta / unaccepted `BLOCKED` / `NOT_MET` rows (`record-review --verdict HUMAN_ACCEPT --reviewer human --sha <tip> --reason "..."`, quoted verbatim in Report). **Invoking `/ship` alone is NOT acceptance of `BLOCKED` / `NOT_MET`.** Never accept silently; if unaccepted, pause under **Exceptions & Options**.
   - Otherwise run the project's test command (`package.json`, `test/run-all.sh`, `Makefile`, `Cargo.toml`, `go.mod`, `pytest`; none found → note and continue).

3. **Merge & Push.**
   - **PR mode** (from `<source>`): `git push -u origin <source>`; reuse/open PR (`gh pr view` / `/pr`); run `gh pr checks --watch` only when checks exist (skip on 0-check repos); merge using the repo's allowed method (`--merge`, else `--squash` or `--rebase`; if review-gated, pause with URL / `--auto`); then best-effort sync `<main-dir>` (`git merge --ff-only origin/<default>`).
   - **Local mode** (in `<main-dir>`):
     - For verified Tier 2 branches when `<main-dir>` is clean on `<default>`, `node "${PIPELINE_HOME:-$HOME/.claude/skills/paseo-pipeline}/pipeline-run.mjs" tier2-ship <default>` merges `--ff-only` directly from `<source>` (still run Step 3 push below); otherwise:
     - If `<in-worktree>`, load `ExitWorktree` (via `ToolSearch` if deferred) and call `ExitWorktree` with `action: "keep"` to return to `<main-dir>`.
     - If `ExitWorktree` returns `No-op`: **do NOT push or deploy an unmerged `<source>` branch in place of `<default>`**. Delegate `<main-dir>` merge + push (with verified `<source>` tip SHA and verbatim user authorization) to a Paseo agent in `<main-dir>`, pivot to PR mode on GitHub repos, or go to **Exceptions & Options** with exact `<main-dir>` commands.
     - In clean `<main-dir>` on `<default>`: `git fetch origin`; fast-forward if behind `origin/<default>`; record `PRE=$(git rev-parse <default>)` (rollback: before push `git reset --hard $PRE`; after push `git revert -m 1 <merge-sha>`); `git merge --no-ff <source>`; skip duplicate full test rerun if `<default>` did not drift (identical tree already verified at tip SHA), otherwise rerun tests (rolling back via `git reset --hard $PRE` on failure); if `<source>` delivered an `openspec/changes/<name>/` directory, automatically run `openspec archive <name> -y` (`--skip-specs` if no `specs/`) and commit on `<default>` so Living Specs stay in sync (`tier2-ship` does this automatically); `git push origin <default>` (if rejected by `GH006`/`GH013` protection after HTTP 403 fallback, `git reset --hard $PRE` and pivot straight to PR mode; if rejected only because origin moved forward, fetch, clean-merge, re-verify, push once more; conflict or second rejection → pause).
   - Confirm `git rev-parse <default>` matches `origin/<default>`.

4. **Cleanup (ask once after push succeeds).**
   - Skip if `<source>` = `<default>`. List only applicable items with numbers and ask `y` (run all) or numbers:
     1. OpenSpec archive (only if PR mode or auto-archive in Step 3 was skipped): `openspec archive <name> -y` (`--skip-specs` if no `specs/`; follow-up PR if PR mode) on `<main-dir>`, commit and push.
     2. Remote branch: `git push origin --delete <source>` (if on origin).
     3. Paseo workspace: `list_workspaces` matching `<source>` path; archive only when `kind=worktree`, no child workspace uses it as `parentWorkspaceId`, and `list_agents --cwd` shows no other `running` agent (run last if this session is inside it).
     4. Linked worktree (when not owned by a Paseo workspace): `git worktree remove <path>` from `<main-dir>`.
     5. Local branch: `git branch -d <source>` from `<main-dir>` (never `-D`; only after worktree removal is confirmed via `git worktree list`).
     6. Stale handoff file (if untracked `handoff-progress.md` sits in `<main-dir>` or the cleaned worktree): remove it so future compactions do not read stale progress.

## Exceptions & Options

On any blocker — **dirty/wrong-branch `<main-dir>`**, **unaccepted `BLOCKED` / `NOT_MET` / unavailable reviewer**, **`sensitive_files`**, **failing test**, **merge/push conflict**, **review-gated PR**, or **non-exitable worktree without a `<main-dir>` delegate** — stop without retrying in loops. Output **Blocker & impact** (2–4 lines with files/overlap/rows/URL) plus 2–3 concrete options with one `(Recommended)`:
- **Wrong-branch or dirty `<main-dir>`**: clean idle wrong branch → **A (Recommended)** `git checkout <default>` in `<main-dir>` and merge, **B** PR-mode bypass on GitHub, **C** abort; 0-overlap dirty → **A (Recommended)** wait while user/other session commits or cleans, **B** temporary `stash` / merge / `stash pop` (idle only) or PR-mode bypass, **C** abort; overlap or active writer → never stash — **A (Recommended)** PR-mode bypass or finish `<main-dir>` edits, **B** wait, **C** abort.
- **Unaccepted `BLOCKED` / `NOT_MET` / unavailable reviewer**: **A (Recommended)** Fix blocker in `<source>` (or run reviewer `anchasi`) at tip SHA, **B** explicit human acceptance to proceed, **C** abort.
- **Sensitive files**: untracked local `.env` → **A (Recommended)** append path to `<git-common-dir>/info/exclude` (never committed), **B** remove/move outside repo; tracked/staged → `git rm --cached` + `.gitignore` (rotate if already committed).
- **Merge conflict / failing test**: **A (Recommended)** merge `origin/<default>` into `<source>`, resolve conflicts or fix root cause without weakening tests, re-verify, and retry, **B** abort.
- **Review-gated PR**: **A (Recommended)** share PR URL for review, **B** `gh pr merge --auto`, **C** keep PR open.

## Report

Always print: Mode, source + tip SHA, default, merge SHA / PR URL, verify result, push status, rollback command, and cleanup status/prompt.
