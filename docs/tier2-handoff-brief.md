# Tier 2 Handoff Brief

Filled by `/tier2-handoff` before `/paseo-handoff` dispatches. Rule source: `~/.claude/CLAUDE.md`.

<!-- CALLER-ONLY:START -->
## When to Delegate & Dispatch (caller only — stripped for workers)
- Delegate when work fits an independent session, needs parallel slices, or follows a heavy `/brainstorming`/compacted planning session (run `prepare-author --schema paseo-tier2 --hydrate` + `chanpin` -> `baseline-facts.md`, then render JIT briefs via `brief.mjs tier2 --repo <wt>`; default mechanical slice execution to fast `gongbu` rather than burning 100+ turns in a heavy planner). Isolation alone on a light session needs no handoff; risky ops (deploy, prod write, migration, push) stay with the context holder.
- For single-worktree delegation use `/paseo-handoff` (ADR-0019 default: 1 `feat/*` worktree, 1 continuous writer or disjoint same-worktree file-lease wave). Use isolated `slice_dispatch` -> `slice_land` ONLY for mutually exclusive environments or `--strict-tdd` `ceshi` Red slices; never split review-fix into parallel slices.
- **Evidence recheck, every Tier 2 delivery (both delegated and main-session-in-worktree):** run `node "$PIPELINE_HOME/pipeline-run.mjs" tier2-verify <base> [--change-dir openspec/changes/<name>] [--verify "<cmd>"|--auto-verify]` (or `tier2-ship <base> [--auto-review]` for clean local `--ff-only` closure) at tip SHA (verifies commands with `pipefail`, rejects `EMPTY_TEST_RUN` and unprovable commands, checks worktree cleanliness, runs overlap `radar` and `risk-scan.mjs`). A mismatch sends a delegated delivery back once as `INCOMPLETE (evidence mismatch)`; a second goes to the user.
- **Review only for risky code or weakened test oracles:** an independent reviewer (`brief.mjs tier2-review` / `docs/tier2-reviewer-brief.md`) is mandatory whenever `Risk:` names a class OR `tier2-verify`/`risk-scan.mjs` reports `REVIEW_REQUIRED` (even if the brief said `Risk: none` or `Contract: none`). Dispatch via `--auto-review` or Paseo `anchasi` (never built-in `Agent` tool) and record verdict via `record-review --mode tier2`. On `BLOCKED`/`NOT_MET`: fix on the same branch via `brief.mjs repair --findings <file>` (max 1+1 rounds); if still `BLOCKED`, stop and present the verbatim matrix to the human.

## Pre-dispatch check
- The brief has `Delegate:`, `Testing:`, `Authorization:`, `Pending decisions`, `Slices`, `Risk:` and `Contract:`; missing any one, do not dispatch.
- Read every test the brief requires to pass. An assertion that locks in a defect being fixed is listed in its slice as "change to …", never left under "must pass".
- Questions while running: hard-risk questions (risky operation, auth or money semantics) go to the user verbatim; the dispatcher never answers them. Other questions: the delegate applies the default, records it in the report, and keeps going.
<!-- CALLER-ONLY:END -->

## Assignment
- **Workspace:** `<absolute path>`
- **Branch:** `<branch>`
- **Base SHA:** `<full commit SHA>`
- **Delegate:** `<gongbu | gaogong | jiangzuo>`; `gongbu` by default for all micro-slices (including risky ones; risk goes to `risk-scan` + `anchasi` review, not automatic writer upgrade). Escalate to `gaogong` only after `gongbu` fails/Verify blocks/review BLOCKED due implementation difficulty, or for a genuinely unsliceable hard problem (or explicit user override). `jiangzuo` is optional for UI-specific slices.
- **Testing:** `<owner | separate-Red slice>`; default owner writes behavioral tests and implementation in the same vertical slice (for bug fixes, reproduce with a narrow failing test before patching). If a separate Red commit is requested, supply exact test paths, real interface, and Verify; confirm Red SHA, actual command, exit code, and assertion failure before implementation continues on the same branch.
- **Requirements:** `<R1..Rn in user's words> + files/scope`
- **Authorization:** `<quote user's words and scope for any stop point covered (merge to default, push, deploy, migration); "none" if none>`. Commits on this non-default branch are pre-authorized.
- **Pending decisions:** `<open choices, each with a default>`; hard-risk / auth / money choices require user words, never a default.
- **Slices:** serial vertical list by default (implementation + independent Verify per slice; never split horizontally by layer on an unfrozen interface). Format: `S<n>: <R ids> | <files> | <old tests to change → new assertion> | <done evidence>`. A separate-Red slice uses two commits: tests first (test files only, red on the base), implementation second; otherwise one commit per completed slice.
- **Size estimate:** `<files, lines, minutes>`
- **Risk:** `<class + path:line>` naming any of: `auth/authorization/security`; `concurrency/idempotency`; `persistence/schema`; `money/billing/tax/settlement`; `external-write/irreversible side-effect`; or modifying/weakening existing test assertions. Otherwise `Risk: none` (verified by `risk-scan.mjs`).
- **Contract:** `openspec/changes/<name>/` (`schema: paseo-tier2`, authored per [`tier2-contract.md`](tier2-contract.md) before first source edit; `openspec validate <name> --strict` exits 0), or `Contract: none — <reason>` for mechanical work.

## Execution Craft & Delivery
- **Baseline-First & Behavioral Verification:** Run slice Verify once before editing to separate env/baseline faults immediately. For bug fixes, reproduce the broken behavior with a narrow Red test first; for new features, either order is allowed (tests must fail if prod behavior is reverted). Extend existing concept owners and delete dead superseded branches in scope.
- **Scope Fence:** No recursive handoff or subagent spawning. If a fix needs a parallel implementation, symptom-site patch, cross-module change, persistence/schema change, new mechanism (lock, queue, worker, service), or `>30%` diff growth past the estimate, stop immediately with `BLOCKED (scope expansion)`.
- **Pre-Commit Stat Check & Commit Hygiene:** Run `git diff --stat` once before committing to verify only intended files changed and no assertions were weakened. Commit each completed phase cleanly on the assigned branch (`git commit -m` or `git commit -F - <<'EOF'`; pre-authorized) with trailers `Pipeline-Role: <Delegate id>` and `Pipeline-Author: <agent id>`. Stay inside this worktree using relative paths (no `cd`/`git -C` to other checkouts); never merge into `<default>`, push, amend, or rewrite history without the stop-point quote in `Authorization:`.
- **Report format:** Return `COMPLETE | BLOCKED | INCOMPLETE`, base/tip SHA, changed files, full-suite command and pass/fail counts, known gaps/simulation limits, and per-R evidence actually run: `R<n>: <command> → exit <code>, <passed>/<total>` (or `UNVERIFIED: <reason>`).

## Progress and recovery
- **Turn batching:** Use parallel native `Read(file_path, offset, limit)`/`Grep`/`Glob` (large Bash outputs >8KB are compacted by PostToolUse), batch related `Edit`/`Write`s in one turn, and chain `typecheck && test` serially in one `Bash` command (`npm --prefix <pkg>`, never parallel test commands sharing DBs). Target ≤20 turns per phase.
- Track progress in `$(git rev-parse --git-dir)/handoff-progress.md` (done/next, files touched, conclusions); read it first after compaction. One full context window with no write -> stop and return `BLOCKED`.
- Reconcile progress by finished slices and Git tips, not minutes.
