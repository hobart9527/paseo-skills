# Baseline Facts

- Generated: 2026-12-26T13:24:40.130Z | Change: `chanpin-isolated-recon` | Branch: `feat/chanpin-isolated-recon` | HEAD: `0eaf12c4fb42` | Dirty: 1

## Existing Capabilities

Reuse existing capabilities via `ADDED`/`MODIFIED`/`REMOVED` deltas instead of duplicating them:
- `paseo-scheduler-plane` (`openspec/specs/paseo-scheduler-plane/spec.md`)
- `intent-scoped-golden-path` (`openspec/specs/intent-scoped-golden-path/spec.md`)
- `harness-hardening` (`openspec/specs/harness-hardening/spec.md`)
- `harness-scorecard-and-principles` (`openspec/specs/harness-scorecard-and-principles/spec.md`)

## Verified Code Facts

- `skills/paseo-pipeline/plugin/server/policy.json` keeps `readOnlyModeByProvider: { antigravity: "plan", claude: "plan", codex: "auto" }` (enforced by `INV-01`/`INV-10`, `SCEN-W2A4-01`, `SCEN-W2A4-06`, `SCEN-RPA-01`).
- `skills/paseo-pipeline/plugin/server/scheduler.ts#dispatchReadOnlyWorker` currently launches `chanpin` directly in `wt.wtRoot` with `resolveReadOnlyModeForProvider` (tested directly by `skills/paseo-pipeline/test/chain-invariants.test.mjs:159`).
- `skills/paseo-pipeline/plugin/server/tools.ts#wave_dispatch` generates one `batchId` per `readerTasks` batch and dispatches all `chanpin` readers in parallel without creating an isolated detached snapshot or capturing a dirty baseline.
- `skills/paseo-pipeline/plugin/server/watchdog.ts#maybeWakeReaderBatchComplete` wakes the parent coordinator once no sibling reader remains `inTurn`, without auditing mutations or cleaning up a snapshot worktree/workspace.
- `skills/paseo-pipeline/plugin/server/watchdog.ts#auditLeaseTurn` performs dirty-status diffing against `baselineHashes`/`baselineDirty` directly inline; this helper can be shared with `auditReaderTurn` as `collectChangedFilesAgainstBaseline`.
- `skills/paseo-pipeline/plugin/server/watchdog.ts#ORPHAN_WORKSPACE_RE` and `skills/paseo-pipeline/lib/entropy-gc.mjs#isTmpReviewSnapshot` currently match only `paseo-review-*` and `paseo-baseline-*`, not `paseo-recon-*`.
- `skills/paseo-pipeline/plugin/server/guards.ts#isSafeReadOnlyShellCommand` rejects `\r\n`, `for ... in ...; do ...; done` loops, loop variables, `git -C`, multi-range `sed -n`, `test`/`[`/`command -v`/`type`/`tree`/`fd`/`ag`/`ack`/`date`/`uname`/`du`/`df`, standard `/usr/bin/`/`/bin/`/`/opt/homebrew/bin/` prefixes, and `node`/`npm`/`python3 --version`.
- `skills/paseo-pipeline/plugin/server/guards.ts#checkAdmission` currently blocks non-reviewers from entering `taskId.startsWith("review:")` detached snapshots, but does not yet block non-readers from entering `taskId.startsWith("recon:")`.
- `skills/paseo-pipeline/lib/bash-guard.mjs#assessBashWriteEscape` resolves relative write/redirection targets only against `hookCwd || wtRoot` without tracking literal `cd <dir>` changes across segments, causing false-positive `task_bash_scope_escape` on `cd /tmp/<dir> && sed -i '' ... localfile`.
- Baseline D7 `productionLoc` at `0eaf12c` is `13,312` across `36` files (`skills/paseo-pipeline/test/readonly-permission-autoapprove.test.mjs` asserts `<= 13333`; target for this change is `<= 13312`).
- Zero new `.ts` files may be added under `skills/paseo-pipeline/plugin/server/`.

## Affected Existing Tests

- `skills/paseo-pipeline/test/readonly-permission-autoapprove.test.mjs`: `SCEN-RPA-01` lists `'ls\nls'` in `UNSAFE_COMMANDS` (must be updated to reflect allowed pure read-only multiline commands while keeping unsafe multiline commands rejected).
- `skills/paseo-pipeline/test/chain-invariants.test.mjs`: `INV-01`/`INV-10` calls `dispatchReadOnlyWorker` directly without snapshot args and asserts `modeId === 'plan'` for `antigravity`. Must keep passing unchanged.
- `skills/paseo-pipeline/test/entropy-gc.test.mjs` and plugin watchdog tests verify `paseo-review-*` / `paseo-baseline-*` handling.

## Project Domain Constitution

- ADR-0015 zero-bloat pruning discipline: one schema (`paseo-tier2`), two hard hooks, zero new server `.ts` files, net D7 `productionLoc <= 13312`.
- ADR-0019/0021 direct-worktree golden path: enabling inner loop, strict `feat/* -> main` outer gate, preserve `policy.json#readOnlyModeByProvider`.
