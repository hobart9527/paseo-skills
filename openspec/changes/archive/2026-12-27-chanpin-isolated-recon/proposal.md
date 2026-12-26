# Proposal: `chanpin-isolated-recon` (方案 A)

## Outcome
Eliminate permission-prompt stalls and false-positive read-only blocks for parallel `chanpin` recon batches while preserving fail-closed safety and `policy.json#readOnlyModeByProvider` (`INV-01`/`INV-10`):

1. **Clean-worktree `chanpin` recon → Detached read-only snapshot isolation:** When `wave_dispatch({ role: "chanpin" })` runs on a clean worktree, create one shared detached `os.tmpdir()/paseo-recon-<6hex>` snapshot at `HEAD` with `<snapGitDir>/paseo-task-guard.json` (`readOnly: true`, `taskId: "recon:<batchId>"`, `role: "chanpin"`) and one shared background Paseo workspace (`[Recon] <branch>`). Launch all readers in that batch inside the snapshot using `resolveIsolatedReconMode(providerPair)` (`antigravity`/`codex` → `"full-access"`, `claude` → `"bypassPermissions"` guarded by `readOnly: true` via `tool-guard-hook.mjs`, else `resolveReadOnlyModeForProvider`), block non-readers from entering `recon:` snapshots, clean up snapshot + workspace idempotently on batch settlement (and on snapshot failure / 0 succeeded readers), and extend `entropy-gc` and `reapOrphanManagedWorkspaces` to handle `paseo-recon-*` while protecting active recon batches.
2. **Dirty-worktree `chanpin` recon → Shared worktree + post-turn zero-dirty audit:** When the source worktree has uncommitted real dirty edits (or snapshot creation fails), fall back to `wt.wtRoot` with `resolveReadOnlyModeForProvider` (`plan`/`auto`), capture one shared `captureDirtyBaseline(wt.wtRoot)` for the batch, run `auditReaderTurn` (sharing `collectChangedFilesAgainstBaseline` with `auditLeaseTurn`) on turn end / close / archive to emit `reader_dirty_violation` telemetry and alert the parent on unexpected mutations, and add a prompt line preferring native read/search tools over multi-line `cat`/shell loops.
3. **Upgraded fail-closed `isSafeReadOnlyShellCommand` (`guards.ts`):** Support multiline pure read-only commands, controlled static `for` loops with stack-scoped non-dash loop vars, `git -C <dir>` plus `check-ignore`/`show-ref`/`for-each-ref`, multi-range `sed -n`, safe `test`/`[`/`command -v`/`type`/`tree`/`fd`/`ag`/`ack`/`date`/`uname`/`du`/`df`, exact `/usr/bin/`/`/bin/`/`/opt/homebrew/bin/` prefixes, and `node`/`npm`/`python3 --version` while keeping all bypass vectors fail-closed.
4. **Literal `cd <dir>` tracking in `bash-guard.mjs#assessBashWriteEscape`:** Track literal non-variable `cd <dir>` changes per segment and resolve relative write/redirection targets against `curDir` before `isEphemeralPath(abs, wtRoot)` so `cd /tmp/<dir> && sed -i '' ... localfile` is not false-positive blocked while `cd ../outside && rm file` and `cd $VAR && rm file` remain blocked.

## Non-Goals / Hard Boundaries
- Do NOT modify `policy.json#readOnlyModeByProvider` (`{ antigravity: "plan", claude: "plan", codex: "auto" }`).
- Do NOT add new `.ts` files under `skills/paseo-pipeline/plugin/server/`.
- Do NOT modify `docs/ARCHITECTURE.md`, `~/.claude/`, `~/.paseo/`, `~/.codex/`, `~/.gemini/`, or `approval-hub`.
- Do NOT exceed baseline D7 `productionLoc` (`13,312`).
- Do NOT merge into `main`, push, or reload plugins/daemon.
