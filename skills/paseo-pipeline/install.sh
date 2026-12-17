#!/usr/bin/env bash
# Minimal installer: export PIPELINE_HOME for noninteractive agents and install tier hooks.
set -euo pipefail
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd "$(dirname "$SOURCE")" && pwd -P)"; SOURCE="$(readlink "$SOURCE")"
  case "$SOURCE" in /*) ;; *) SOURCE="$DIR/$SOURCE" ;; esac
done
PIPELINE_HOME="$(cd "$(dirname "$SOURCE")" && pwd -P)"
ZSHENV="${HOME:-}/.zshenv"
MODE=apply
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) MODE=dry ;;
    --check) MODE=check ;;
    *) echo "usage: install.sh [--dry-run|--check]" >&2; exit 2 ;;
  esac; shift
done
BLOCK="# >>> paseo-pipeline >>>\nexport PIPELINE_HOME=\"$PIPELINE_HOME\"\n# <<< paseo-pipeline <<<"
SCHEMAS_ROOT="${XDG_DATA_HOME:-${HOME:-}/.local/share}/openspec/schemas"
SCHEMA_PAIRS=(
  "paseo-pipeline:$PIPELINE_HOME/openspec-schema"
  "paseo-tier2:$PIPELINE_HOME/openspec-schema-tier2"
  "paseo-pipeline-v2:$PIPELINE_HOME/openspec-schema-v2"
)
schema_current_pair() {
  local name="${1%%:*}" src="${1#*:}"
  local dir="$SCHEMAS_ROOT/$name"
  [ -f "$dir/schema.yaml" ] && diff -rq "$src" "$dir" >/dev/null 2>&1
}
schemas_current() {
  local pair
  for pair in "${SCHEMA_PAIRS[@]}"; do
    schema_current_pair "$pair" || return 1
  done
}
# Hooks fail open, so a broken one is silent. Feed each a probe payload and require the expected reaction.
selftest() {
  local out
  out="$(printf '%s' '{"prompt":"ok go","session_id":"selftest","cwd":"/nonexistent"}' | PIPELINE_TIER_GATE_STATE="$(mktemp -d)" node "$PIPELINE_HOME/hooks/tier-reminder-hook.mjs" 2>/dev/null)" || return 1
  printf '%s' "$out" | grep -q 'additionalContext' || return 1
  out="$(printf '%s' '{}' | node "$PIPELINE_HOME/hooks/tier-session-hook.mjs" 2>/dev/null)" || return 1
  printf '%s' "$out" | grep -q 'additionalContext' || return 1
  printf '%s' '{"session_id":"selftest","cwd":"/nonexistent"}' | node "$PIPELINE_HOME/hooks/tier-stop-hook.mjs" >/dev/null 2>&1 || return 1
  printf '%s' '{"tool_name":"Write","tool_input":{"file_path":"/nonexistent/x"},"session_id":"selftest"}' | node "$PIPELINE_HOME/hooks/tier-write-hook.mjs" >/dev/null 2>&1 || return 1
  out="$(printf '%s' '{"tool_name":"mcp__paseo__list_agents","tool_input":{"serverId":"self"}}' | node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || return 1
  # A placeholder host id is stripped (the call proceeds on the calling daemon), never denied.
  printf '%s' "$out" | grep -q '"permissionDecision":"allow"' || return 1
  printf '%s' "$out" | grep -q '"updatedInput":{}' || return 1
  local guard_state
  guard_state="$(mktemp -d)"
  out="$(printf '%s' '{"tool_name":"Agent","tool_input":{"description":"Tier 2 independent review","prompt":"You are an independent reviewer. Output PASS or BLOCKED."}}' | PIPELINE_TELEMETRY=off PIPELINE_TIER_GATE_STATE="$guard_state" node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || { rm -rf "$guard_state"; return 1; }
  rm -rf "$guard_state"
  printf '%s' "$out" | grep -q '"permissionDecision":"deny"' || return 1
  write_gate_probe || return 1
  task_guard_probe || return 1
  tool_output_probe
}
# Probe PostToolUse O(1) output compaction (>8KB spills full raw output and keeps failure lines).
tool_output_probe() {
  local spill_dir out rc=0
  spill_dir="$(mktemp -d)"
  out="$(SPILL="$spill_dir" node -e '
    const lines = Array.from({ length: 240 }, (_, i) => "✔ passing check #" + i + " ok ok ok ok ok ok ok");
    lines.splice(120, 0, "✖ FAIL expected true got false");
    process.stdout.write(JSON.stringify({ tool_name: "Bash", tool_response: { stdout: lines.join("\n"), stderr: "" } }));
  ' | PIPELINE_TOOL_OUT_DIR="$spill_dir" node "$PIPELINE_HOME/hooks/tool-output-hook.mjs" 2>/dev/null)" || rc=1
  printf '%s' "$out" | grep -q '"updatedToolOutput"' || rc=1
  printf '%s' "$out" | grep -q 'FAIL expected true got false' || rc=1
  printf '%s' "$out" | grep -Fq "$spill_dir" || rc=1
  rm -rf "$spill_dir"
  return "$rc"
}
# Probe PreToolUse task-guard enforcement on linked worktrees (Edit/Write scope & Bash write escape).
task_guard_probe() {
  local dir wt_parent wt git_dir state out rc=0
  dir="$(mktemp -d)"; wt_parent="$(mktemp -d)"; state="$(mktemp -d)"; wt="$wt_parent/wt"
  git -C "$dir" init -q 2>/dev/null || { rm -rf "$dir" "$wt_parent" "$state"; return 1; }
  git -C "$dir" -c user.name=t -c user.email=t@t commit --allow-empty -q -m init 2>/dev/null || { rm -rf "$dir" "$wt_parent" "$state"; return 1; }
  git -C "$dir" worktree add -q -b probe "$wt" HEAD 2>/dev/null || { rm -rf "$dir" "$wt_parent" "$state"; return 1; }
  git_dir="$(git -C "$wt" rev-parse --git-dir 2>/dev/null)" || { rm -rf "$dir" "$wt_parent" "$state"; return 1; }
  case "$git_dir" in /*) ;; *) git_dir="$wt/$git_dir" ;; esac
  printf '%s\n' '{"taskId":"T-01","scopes":["src/allowed.ts"]}' > "$git_dir/paseo-task-guard.json"
  out="$(printf '%s' '{"tool_name":"Write","tool_input":{"file_path":"'"$wt"'/src/forbidden.ts"},"cwd":"'"$wt"'","session_id":"selftest-guard"}' | PIPELINE_TELEMETRY=off PIPELINE_TIER_GATE_STATE="$state" node "$PIPELINE_HOME/hooks/tier-write-hook.mjs" 2>/dev/null)" || rc=1
  printf '%s' "$out" | grep -q '"permissionDecision":"deny"' || rc=1
  out="$(printf '%s' '{"tool_name":"Bash","tool_input":{"command":"echo x > src/forbidden.ts"},"cwd":"'"$wt"'","session_id":"selftest-guard"}' | PIPELINE_TELEMETRY=off PIPELINE_TIER_GATE_STATE="$state" node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || rc=1
  printf '%s' "$out" | grep -q '"permissionDecision":"deny"' || rc=1
  rm -rf "$dir" "$wt_parent" "$state"
  return "$rc"
}
# Probe the write gate in a throwaway primary checkout: first 3 distinct source files allow,
# and the 4th returns `ask`.
write_gate_probe() {
  local dir state out rc=0
  dir="$(mktemp -d)"; state="$(mktemp -d)"
  git -C "$dir" init -q 2>/dev/null || { rm -rf "$dir" "$state"; return 1; }
  for name in a b c; do
    out="$(printf '%s' '{"tool_name":"Write","tool_input":{"file_path":"'"$dir"'/src/'"$name"'.ts"},"session_id":"selftest-gate"}' | PIPELINE_TIER_GATE_STATE="$state" node "$PIPELINE_HOME/hooks/tier-write-hook.mjs" 2>/dev/null)" || rc=1
    [ -z "$out" ] || rc=1
  done
  out="$(printf '%s' '{"tool_name":"Write","tool_input":{"file_path":"'"$dir"'/src/d.ts"},"session_id":"selftest-gate"}' | PIPELINE_TIER_GATE_STATE="$state" node "$PIPELINE_HOME/hooks/tier-write-hook.mjs" 2>/dev/null)" || rc=1
  printf '%s' "$out" | grep -q '"permissionDecision":"ask"' || rc=1
  rm -rf "$dir" "$state"
  return "$rc"
}
if [ "$MODE" = check ]; then
  SETTINGS="${HOME:-}/.claude/settings.json"
  schemas_current || exit 1
  grep -q '^# >>> paseo-pipeline >>>' "$ZSHENV" \
    && grep -Fq "export PIPELINE_HOME=\"$PIPELINE_HOME\"" "$ZSHENV" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tier-write-hook.mjs" "$SETTINGS" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tier-reminder-hook.mjs" "$SETTINGS" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tier-session-hook.mjs" "$SETTINGS" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tier-stop-hook.mjs" "$SETTINGS" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tool-guard-hook.mjs" "$SETTINGS" \
    && selftest \
    && exit 0
  exit 1
fi
for pair in "${SCHEMA_PAIRS[@]}"; do
  name="${pair%%:*}"
  src="${pair#*:}"
  dir="$SCHEMAS_ROOT/$name"
  if [ -e "$dir" ] || [ -L "$dir" ]; then
    if ! schema_current_pair "$pair"; then
      echo "Stale or conflicting OpenSpec schema: $dir" >&2
      echo "Expected match for: $src" >&2
      exit 1
    fi
  elif [ "$MODE" != dry ]; then
    mkdir -p "$SCHEMAS_ROOT"
    ln -s "$src" "$dir"
  fi
done
if ! grep -q '^# >>> paseo-pipeline >>>' "$ZSHENV"; then
  [ "$MODE" = dry ] || printf '%b\n' "$BLOCK" >> "$ZSHENV"
fi
echo "PIPELINE_HOME=$PIPELINE_HOME"
echo "Tier reminder hook command:"
node "$PIPELINE_HOME/hooks/tier-reminder-hook.mjs" --install-help
echo "Tier write hook command (PreToolUse, matcher Write|Edit|MultiEdit|NotebookEdit):"
printf '%s\n' "node $PIPELINE_HOME/hooks/tier-write-hook.mjs"
echo "Structured writes in primary checkouts enforce Tier 1 file/scope limits; Bash writes are checked at Stop. Hook failures and unsupported inputs fail open."
echo "Tool guard hook command (PreToolUse, matcher Bash|Agent|mcp__.*):"
printf '%s\n' "node $PIPELINE_HOME/hooks/tool-guard-hook.mjs"
echo "Tool output hook command (PostToolUse, matcher Bash):"
printf '%s\n' "node $PIPELINE_HOME/hooks/tool-output-hook.mjs"
echo "Tier session hook command (SessionStart, matcher startup|resume|compact|clear):"
printf '%s\n' "node $PIPELINE_HOME/hooks/tier-session-hook.mjs"
echo "Tier stop hook command (Stop):"
printf '%s\n' "node $PIPELINE_HOME/hooks/tier-stop-hook.mjs"
if selftest; then echo "Hook self-test: ok"; else echo "Hook self-test: FAILED" >&2; exit 1; fi
