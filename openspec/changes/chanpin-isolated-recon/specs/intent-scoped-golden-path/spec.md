## ADDED Requirements

### Requirement: Upgraded Fail-Closed Read-Only Shell Classifier for Recon
`isSafeReadOnlyShellCommand` SHALL auto-approve multiline pure read-only commands, controlled static `for` loops, `git -C` with read-only subcommands, multi-range `sed -n`, safe read-only utilities, standard system bin prefixes, and runtime `--version` checks while remaining strictly fail-closed on bypass vectors.

#### Scenario: SCEN-CIR-04 Multiline read-only commands and static for loops auto-approved with strict bypass rejection
- **WHEN** `isSafeReadOnlyShellCommand` evaluates read-only recon shell commands including all 8 real `68ee2024` patterns (multiline `grep`/`cat`, static `for` loops over spec names/symbols/globs, `sed -n '1,10p;20,30p'`, `git -C dir check-ignore`, `test`/`[ ... ]`/`command -v`/`type`/`tree`/`fd`/`ag`/`ack`/`date -u`/`uname`/`du`/`df`, `/usr/bin/grep`, `node --version`)
- **THEN** every safe command returns `true`
- **AND** every bypass vector (`cat <<EOF`, `ls\nrm -rf x`, `for x in -O; ...`, `for x in *.md; ...`, leaked `$x` after `done`, `$GREP_OPTS`, `command rm`, `tree -o`, `fd -x`/`-X`, `ag --pager`, `date -s`, `sed 's/a/b/'`, `uniq - -out`, `git grep -1O`, `GIT_CONFIG_COUNT=...`, `node -e`, `awk`, `xargs`, `env`, unknown commands, arbitrary `/` command paths) returns `false`
