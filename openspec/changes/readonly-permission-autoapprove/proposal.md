# Read-Only Permission Auto-Approval (`readonly-permission-autoapprove`)

## Why

Read-only `chanpin` agents running under `antigravity` `plan` mode stall on benign shell permission prompts (`rg`, `find`, `ls`, read-only `git`) because Paseo has no server-side auto-approver for verified read-only commands, and `bash-guard.mjs` triggers false-positive `HUMAN_ACCEPT`/`PASS` blocks when search or display commands (`rg`, `grep`, `git grep`, `echo`) merely contain `record-review` literals.

## What Changes

1. **Plugin Control Plane (`guards.ts`, `index.server.ts`, `watchdog.ts`) — no new `.ts` files:**
   - Add strict fail-closed quote-aware `isSafeReadOnlyShellCommand(command)`, `extractPermissionShellCommand(req)`, and `evaluatePermissionBefore(req, role)` in `guards.ts` (keeping `policy.json` `readOnlyModeByProvider.antigravity === "plan"` untouched).
   - Reject backticks, `$(`, `<(`, unquoted `${`, newlines (`\r`/`\n`), heredocs (`<<`), non-stderr redirections (only benign `2>/dev/null`, `2>&1`, `1>&2` outside quotes), dangerous flags (`rg --pre`/`--pre-glob`/`--hostname-bin`, `find -exec`/`-execdir`/`-ok`/`-okdir`/`-delete`/`-fprint*`/`-fls`, `sed` except strict `-n ...p`, `sort -o`/`--output`/`--compress-program`, `git -c`/`--config-env`/`--exec-path`/`--git-dir`/`--work-tree`/`--output`/`--ext-diff`/`--textconv` or non-read-only subcommands), unsafe env prefixes (`LD_PRELOAD=`, `PATH=`, `GIT_EXTERNAL_DIFF=`, `PAGER=`), and all unlisted tools (`awk`, `perl`, `python`, `python3`, `node`, `sh`, `bash`, `zsh`, `xargs`, `tee`, `paseo`, `rm`, `mv`, `cp`, `curl`, `wget`, `env`, `eval`, `exec`, etc.).
   - Allow safe tools (`rg`, `grep`, `egrep`, `fgrep`, `find`, `ls`, `stat`, `wc`, `head`, `tail`, `cat`, `pwd`, `which`, `sort`, `uniq`, `cut`, `tr`, `sed -n ...p`, `jq`, `diff`, `shasum`, `sha256sum`, `md5`, `basename`, `dirname`, `realpath`, `readlink`, `file`, `nl`, `column`, `true`, `false`, `echo`, `printf`, `cd`, read-only `git`, and safe `|`/`&&`/`||`/`;` chains outside quotes). Read-only `git` subcommands: `status`, `diff`, `log`, `show`, `grep`, `rev-parse`, `ls-files`, `ls-tree`, `cat-file`, `blame`, `shortlog`, `describe`, `name-rev`, `merge-base`, `worktree list`, `stash list`/`show`, read-only `branch` (no create/delete/rename/upstream edits), `remote -v`/`get-url`/`show`, `tag -l`/`--list`/`-v`/`-n` (no create/delete), `config --get`/`--get-all`/`--list`/`-l`.
   - Must pass all 9 real `chanpin` commands:
     1. `rg -n "recognizeAttachment|handleAttachmentRole|evidenceRole" packages/web/src/components/forms/ExpenseBillForm.tsx`
     2. `rg -n "bills/attachments/upload" packages/server/src packages/web/src e2e/ 2>/dev/null`
     3. `find . -maxdepth 5 \( -name "*invoice*" -o -name "*evidence*" -o -name "*occupancy*" -o -name "*lease*" -o -name "*ledger*" \) -not -path "*/node_modules/*" -not -path "*/.git/*" | sort`
     4. `ls -la openspec/changes/invoice-channel-occupancy 2>/dev/null || find openspec -maxdepth 4 2>/dev/null | sort`
     5. `rg -n "invoice_occup|invoiceOccupancy|reimburse|REIMBURSED|lease|first.party|firstParty|invoice_ledger|invoiceLedger|db/index" --glob '!node_modules/**' --glob '!.git/**' -l | sort`
     6. `rg -n --glob '!node_modules' --glob '!.git' --glob '!dist' 'invoice-channel-occupancy|invoices/parse|invoices/lease|batch-lease|/usage|bills/attachments/upload' .`
     7. `git status -sb && ls -la && ls -la openspec openspec/specs openspec/changes 2>/dev/null || true`
     8. `ls -la openspec/changes/invoice-channel-occupancy 2>/dev/null || true; find openspec -type f 2>/dev/null | sort`
     9. `find . -maxdepth 4 \( -path './.git' -o -path './node_modules' -o -path './.pnpm-store' -o -path './dist' -o -path './build' -o -path './coverage' \) -prune -o -type f \( -name '*test*' -o -name '*spec*' \) -print | sort`
   - Register `agent.permission.before` in `index.server.ts` respecting `isPluginBypassed()`, routing through a bounded `requestId`-deduped `handlePermissionRequest` helper that invokes `respondToPermission` and emits minimal telemetry.
   - Add `sweepReadOnlyPendingPermissions` in `watchdog.ts` invoked from the existing 30s `startWatchdog` loop reusing `handlePermissionRequest`.
   - Target D7 production LOC `<= 13,332` (`SCEN-WWL-06` asserts `<= 13333`); keep helpers concise without weakening security or deleting unrelated code.
2. **Bash Guard False-Positive Fix (`lib/bash-guard.mjs`):**
   - Skip read-only search/display segments (`rg`, `grep`, `egrep`, `fgrep`, `ag`, `ack`, `echo`, `printf`, or `git` with `grep`/`log`/`show`/`diff`) after stripping leading `VAR=val` assignments in `assessAiHumanAccept` and `assessSelfSignedReviewPass`, while keeping all real `record-review` invocations blocked.
3. **Tests & Docs (`test/readonly-permission-autoapprove.test.mjs`, `SKILL.md`, `plugin/OVERVIEW.md`, `docs/architecture/harness-principles-and-north-star.md`):**
   - Cover `SCEN-RPA-01..05` including all 9 real `chanpin` commands, bypass rejections, role-based write denial, hook+watchdog dedupe, `bash-guard.mjs` false-positive fix + real block retention, and preserved doc invariants.
