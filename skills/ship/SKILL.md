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
   - Remove untracked scratch files (`handoff-progress.md`, `.DS_Store`) before verify so `dirty_worktree` does not trigger; keep secrets (`.env*` except `.example`, `*.pem`/`*.key`, credentials) unstaged.
   - Commit intended tracked and new changes in one atomic commit (`feat:`/`fix:`/`docs:`/`refactor:`, `git commit -m` or `-F - <<'EOF'`, `Co-Authored-By` trailer). On detached HEAD, create `ship/<short-sha>`. On `<default>`: commit small Tier 1 edits if unprotected, verify & push if ahead of `origin/<default>` (else "nothing to ship"); if protected (PR mode), branch off (`git checkout -b ship/<short-sha>`); if uncommitted `<default>` edits exceed Tier 1, ask to escalate (`pipeline-run.mjs escalate-tier2 <slug>`) or confirm.
   - Mode: **PR** if `gh api repos/{owner}/{repo}/branches/<default>/protection` returns 200 or `gh api repos/{owner}/{repo}/rules/branches/<default>` is non-empty; otherwise (including 404, empty rules, HTTP 403 on private repos, or non-GitHub) **local**.
   - Local-mode early check: if `<in-worktree>`, inspect `<main-dir>` read-only (current branch & `git status --porcelain`) first. If `<main-dir>` is dirty or not on `<default>` (and not auto-switchable), go to **Exceptions & Options** (check file overlap first).

2. **Verify (in `<source>` at tip SHA).**
   - When `<in-worktree>` and `<source>` touches `openspec/changes/<name>/` or exceeds Tier 2-Lite (`>5` source files or new `docs/specs/*.md`): run `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-verify <default> --closure` (pass `--change-dir openspec/changes/<name>` if present, else `--auto-verify` or `--verify "<cmd>"`; in local mode with clean `<main-dir>` on `<default>`, location-independent `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-ship <default> --auto-verify --closure --auto-review --cleanup` verifies, runs risk-scan + review, `--ff-only` merges, archives OpenSpec, and removes the merged worktree in one step).
   - On `REVIEW_REQUIRED` (no `BLOCKED` verdict yet): independent review needs no user confirmation — prefer plugin `slice_review` (or re-run with `--auto-review`, or render brief `pipeline-run.mjs brief tier2-review --snapshot --base <default> --repo .`), dispatch heterogeneous `anchasi` via Paseo, record verdict (`pipeline-run.mjs record-review --mode tier2`), re-run `tier2-verify` (reuses cached receipt), and proceed on `PASS`.
   - On `BLOCKED` / `NOT_MET` (or unavailable reviewer): require a recorded `PASS` at tip SHA or explicit user acceptance (`record-review --verdict HUMAN_ACCEPT --reviewer human --sha <tip> --reason "..."`, quoted verbatim in Report). **Invoking `/ship` alone is NOT acceptance of `BLOCKED` / `NOT_MET`.** If unaccepted, pause under **Exceptions & Options**.
   - Otherwise run the project's test command (`package.json`, `test/run-all.sh`, `Makefile`, `Cargo.toml`, `go.mod`, `pytest`; none found → note and continue).

3. **Merge & Push.**
   - **PR mode** (from `<source>`): `git push -u origin <source>`; reuse/open PR (`gh pr view` / `/pr`); run `gh pr checks --watch` only when checks exist; merge via allowed method (`--merge`, else `--squash`/`--rebase`; if review-gated, pause with URL/`--auto`); best-effort sync `<main-dir>` (`git merge --ff-only origin/<default>`).
   - **Local mode — fast path**: for verified Tier 2 branches with clean `<main-dir>` on `<default>`, `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-ship <default> --cleanup` merges `--ff-only`, auto-archives OpenSpec, and removes the merged linked worktree from `<source>` (still push `<default>` below).
   - **Local mode — standard path**:
     1. *Return to `<main-dir>`*: if `<in-worktree>`, call `ExitWorktree` (`action: "keep"`, loading via `ToolSearch` if deferred). If `ExitWorktree` returns `No-op`: **do NOT push or deploy an unmerged `<source>` branch in place of `<default>`** — delegate `<main-dir>` merge + push to a Paseo agent in `<main-dir>`, pivot to PR mode on GitHub, or pause with exact `<main-dir>` commands.
     2. *Fetch & pin rollback*: in clean `<main-dir>` on `<default>`, run `git fetch origin`, fast-forward if behind `origin/<default>`, and record `PRE=$(git rev-parse <default>)` (rollback: before push `git reset --hard $PRE`; after push `git revert -m 1 <merge-sha>`).
     3. *Merge & conditional verify*: run `git merge --no-ff <source>`; skip duplicate full-suite rerun if `<default>` did not drift (identical tree already verified at tip SHA), else rerun tests (rolling back via `git reset --hard $PRE` on failure).
     4. *Auto-archive OpenSpec*: if `<source>` delivered `openspec/changes/<name>/`, run `openspec archive <name> -y` (`--skip-specs` if no `specs/`) and commit on `<default>` so Living Specs stay in sync.
     5. *Push & fallback*: `git push origin <default>` (if rejected by `GH006`/`GH013` protection after HTTP 403 fallback, `git reset --hard $PRE` and pivot straight to PR mode; if rejected because origin advanced, fetch, clean-merge, re-verify, and push once more; conflict or second rejection → pause).
   - Confirm `git rev-parse <default>` matches `origin/<default>`.

4. **Cleanup (ask once after push succeeds).**
   - Skip if `<source>` = `<default>`. List only applicable items with numbers and ask `y` (run all) or numbers:
     1. OpenSpec archive (only if PR mode or Step 3 auto-archive was skipped): `openspec archive <name> -y` (`--skip-specs` if no `specs/`; follow-up PR if PR mode) on `<main-dir>`, commit and push.
     2. Remote branch: `git push origin --delete <source>` (if on origin).
     3. Paseo workspace: `list_workspaces` matching `<source>` path; archive only when `kind=worktree`, no child workspace uses it as `parentWorkspaceId`, and `list_agents --cwd` shows no other `running` agent (run last if inside it).
     4. Linked worktree (when not owned by a Paseo workspace): `git worktree remove <path>` from `<main-dir>`.
     5. Local branch: `git branch -d <source>` from `<main-dir>` (never `-D`; only after worktree removal is confirmed via `git worktree list`).
     6. Stale handoff file: remove untracked `handoff-progress.md` in `<main-dir>` or cleaned worktree.

## Exceptions & Options

On any blocker — **dirty/wrong-branch `<main-dir>`**, **unaccepted `BLOCKED` / `NOT_MET` / unavailable reviewer**, **`sensitive_files`**, **failing test**, **merge/push conflict**, **review-gated PR**, or **non-exitable worktree without a `<main-dir>` delegate** — stop without retrying in loops. Output **Blocker & impact** (2–4 lines with files/overlap/rows/URL) plus 2–3 concrete options with one `(Recommended)`:
- **Wrong-branch or dirty `<main-dir>`**: clean idle wrong branch → **A (Recommended)** `git checkout <default>` in `<main-dir>` and merge, **B** PR-mode bypass on GitHub, **C** abort; 0-overlap dirty → **A (Recommended)** wait while user/other session commits or cleans, **B** temporary `stash` / merge / `stash pop` (idle only) or PR-mode bypass, **C** abort; overlap or active writer → never stash — **A (Recommended)** PR-mode bypass or finish `<main-dir>` edits, **B** wait, **C** abort.
- **Unaccepted `BLOCKED` / `NOT_MET` / unavailable reviewer**: **A (Recommended)** Fix blocker in `<source>` (or run reviewer `anchasi`) at tip SHA, **B** explicit human acceptance to proceed, **C** abort.
- **Sensitive files**: untracked local `.env` → **A (Recommended)** append path to `<git-common-dir>/info/exclude` (never committed), **B** remove/move outside repo; tracked/staged → `git rm --cached` + `.gitignore` (rotate if already committed).
- **Merge conflict / failing test**: **A (Recommended)** merge `origin/<default>` into `<source>`, resolve conflicts or fix root cause without weakening tests, re-verify, and retry, **B** abort.
- **Review-gated PR**: **A (Recommended)** share PR URL for review, **B** `gh pr merge --auto`, **C** keep PR open.

## Report

Always print: Mode, source + tip SHA, default, merge SHA / PR URL, verify result, push status, rollback command, and cleanup status/prompt.
