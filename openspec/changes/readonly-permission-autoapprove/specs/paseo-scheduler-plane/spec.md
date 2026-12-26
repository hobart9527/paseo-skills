## ADDED Requirements

### Requirement: Fail-Closed Read-Only Shell Permission Auto-Approval
The plugin control plane SHALL auto-approve strictly verified read-only shell commands via a quote-aware fail-closed classifier (`isSafeReadOnlyShellCommand`) and deny explicit file-write tools on read-only roles (`chanpin`/`anchasi`), without downgrading provider read-only modes (`antigravity` remains in `plan`).

#### Scenario: SCEN-RPA-01 Strict allowlist for read-only shell commands and read-only role write denial
- **WHEN** `evaluatePermissionBefore(req, role)` evaluates a permission request from a tool call
- **THEN** all 9 real `chanpin` read-only commands listed in `proposal.md` (`rg`, `find`, `ls`, `git status -sb`, safe `|` / `&&` / `||` / `;` chains, and benign stderr redirections `2>/dev/null`, `2>&1`, `1>&2`) return `{ behavior: "allow" }`
- **AND** commands containing backticks, `$(`, `<(`, unquoted `${`, newlines (`\r`/`\n`), heredocs (`<<`), non-stderr redirections, dangerous flags (`rg --pre`/`--pre-glob`/`--hostname-bin`, `find -exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint*`/`-fls`, non-`-n ...p` `sed`, `sort -o`/`--output`/`--compress-program`, `git -c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`--output`/`--ext-diff`/`--textconv` or non-read-only subcommands), unsafe env prefixes (`LD_PRELOAD=`, `PATH=`, `GIT_EXTERNAL_DIFF=`, `PAGER=`), or unlisted tools (`awk`, `perl`, `python`, `python3`, `node`, `sh`, `bash`, `zsh`, `xargs`, `tee`, `paseo`, `rm`, `mv`, `cp`, `curl`, `wget`, `env`, `eval`, `exec`) return `null` (fail closed)
- **AND** explicit file-write tools on `chanpin` or `anchasi` return `{ behavior: "deny", ... }`, while `policy.json` keeps `readOnlyModeByProvider.antigravity === "plan"`.

### Requirement: Deduplicated Hook and Watchdog Read-Only Permission Sweep
The plugin server SHALL register `agent.permission.before` and run a watchdog sweep (`sweepReadOnlyPendingPermissions`) in its 30s loop, both reusing a single bounded `requestId`-deduped `handlePermissionRequest` helper so each request is responded to at most once while honoring the bypass kill switch.

#### Scenario: SCEN-RPA-02 Hook and 30s watchdog sweep share bounded requestId dedupe
- **WHEN** an agent emits `agent.permission.before` or retains a `pendingPermissions` entry observed by `sweepReadOnlyPendingPermissions`
- **THEN** `handlePermissionRequest` evaluates the request, calls `paseo.agents.ref(agentId).respondToPermission({ requestId, response })` at most once per `requestId` across hook + sweep, emits minimal telemetry, and skips execution when `isPluginBypassed()` is true
- **AND** a non-safe or unrecognized request is left unanswered (never auto-allowed).
