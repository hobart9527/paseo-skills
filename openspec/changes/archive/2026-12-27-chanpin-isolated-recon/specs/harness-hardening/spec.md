## ADDED Requirements

### Requirement: Literal `cd <dir>` Segment Tracking in `bash-guard.mjs`
`assessBashWriteEscape` in `skills/paseo-pipeline/lib/bash-guard.mjs` SHALL track literal non-variable `cd <dir>` transitions across command segments and resolve relative write/redirection targets against the active segment directory before checking `isEphemeralPath(abs, wtRoot)`, preventing false-positive `task_bash_scope_escape` on ephemeral `/tmp` operations while keeping out-of-scope and variable-`cd` writes blocked.

#### Scenario: SCEN-CIR-05 Literal cd tracking eliminates /tmp false positives without weakening guards
- **WHEN** `assessBashWriteEscape` evaluates a guarded worker command containing `cd <dir>` followed by a relative write or redirection
- **THEN** `cd /tmp/<dir> && sed -i '' 's/a/b/' localfile` resolves `localfile` inside `/tmp/<dir>` and is allowed as ephemeral
- **AND** `cd ../outside && rm file` and `cd $VAR && rm file` remain blocked under scope/worktree guards
