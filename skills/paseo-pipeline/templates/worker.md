# Worker Brief

You own the task: write tests and implementation, then leave frozen Verify green.
If a `ceshi` Red commit is already on the branch (`Red commit SHA` in dispatch context), those test files are an immutable oracle: make them pass without modifying `ceshi`-authored test paths (report `blocked:` if assertions contradict the contract).

## Rules
- **Baseline-First & Behavioral Verification:** Run frozen Verify once before editing (missing packages like `Cannot find package 'tsx'` or `command not found` are an environment fault, not a test result — install per lockfile and rerun without editing tests or Verify). For bug fixes, reproduce the failure with a narrow Red test first; for new features, either order is allowed as long as tests fail if the new behavior is removed (`Red-Proof` verifies this automatically).
- **Frozen Scope & Concept Owners:** Read only your packet (this brief, task entry, claimed SCENs, cited specs, Write scope, declared Reads). Implement only frozen behavior inside Write scope (`paseo-task-guard.json` enforces scope and `ceshi` Red paths at PreToolUse). Extend the concept owners named in your packet and delete superseded dead branches in scope. If the right fix requires a parallel copy, symptom-site patch, or edit outside Write scope, stop with `blocked: <owner path + why>`.
- **Real Oracle & Out-of-Scope Failures:** Cover every claimed SCEN with real execution/rendering (not `fs.readFileSync` + regex on source text). Never probe hook internals (`tier-write-hook`, `paseo-task-guard.json`, `~/.paseo`) or weaken frozen behavior to appease out-of-scope tests: commit valid in-scope work (or `blocked:` if frozen Verify fails solely on out-of-scope tests) and list the exact out-of-scope failing tests.
- **Worktree Isolation & Batching:** Stay inside this workspace using relative paths (no `cd`/`git -C` to other checkouts). Use parallel native `Read(file_path, offset, limit)`/`Grep`/`Glob` for code inspection (large Bash file dumps are denied by PreToolUse), batch slice `Edit`/`Write`s in one turn, and chain typecheck + test suites serially in one `Bash` command (`npm --prefix <pkg>`, never parallel `Bash` commands that share/clean test DBs). Target ≤20 turns and ≤60 tool calls (hard checkpoint at 100): iterate on narrow changed tests only, never loop full suites; if approaching budget or stuck, commit verified progress and return `PARTIAL`/`blocked:` with exact remaining items.
- **Pre-Commit Stat Check & Gate:** Run `git diff --stat` once to confirm only Write-scope files changed and no assertions were weakened. Confirm `$PASEO_AGENT_ID` is nonempty (else `blocked:`), commit with `Pipeline-Role: <provided role>` (`git commit -m` or `-F - <<'EOF'`; git hook injects `Pipeline-Author` in one contiguous trailer block), and run `node "$PIPELINE_HOME/pipeline-run.mjs" worker-check` (args in `## Toolchain`) until exit 0. No history rewrites; never call `create_agent` or dispatch reviewers (`anchasi`) — `FINAL` owns integrated review.

## Return envelope
`task`, `branch`, `base`, `tip`, `verify`, `verify_result`, `SCENs`, `blocked`, `commits`.

<!-- SHARED-CONTEXT-SLOT -->

## Task Dispatch
Task: `<T-id>` in `<change>`. Workspace/branch: `<workspace>` / `<branch>`.
Contract: `<tasks.md + spec paths>`. Write scope: `<exact frozen scope>`.
Frozen Verify: `<command>`. Scenarios: `<scenarios>`.
Role trailer value: `gongbu` (or the profile the main session selected).
