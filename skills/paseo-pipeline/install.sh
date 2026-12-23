#!/usr/bin/env bash
# Minimal installer: export PIPELINE_HOME, link paseo-tier2 schema, and self-test the 2 hard hooks.
set -euo pipefail
SOURCE="${BASH_SOURCE[0]}"
while [ -L "$SOURCE" ]; do
  DIR="$(cd "$(dirname "$SOURCE")" && pwd -P)"; SOURCE="$(readlink "$SOURCE")"
  case "$SOURCE" in /*) ;; *) SOURCE="$DIR/$SOURCE" ;; esac
done
PIPELINE_HOME="$(cd "$(dirname "$SOURCE")" && pwd -P)"
ZSHENV="${HOME:-}/.zshenv"
MODE=apply
HOOK_REPO=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) MODE=dry ;;
    --check) MODE=check ;;
    --install-git-hook) MODE=git-hook; HOOK_REPO="${2:-}"; shift ;;
    *) echo "usage: install.sh [--dry-run|--check|--install-git-hook <repo>]" >&2; exit 2 ;;
  esac; shift
done
BLOCK="# >>> paseo-pipeline >>>\nexport PIPELINE_HOME=\"$PIPELINE_HOME\"\n# <<< paseo-pipeline <<<"
SCHEMAS_ROOT="${XDG_DATA_HOME:-${HOME:-}/.local/share}/openspec/schemas"
SCHEMA_NAME="paseo-tier2"
SCHEMA_SRC="$PIPELINE_HOME/openspec-schema-tier2"
SCHEMA_DEST="$SCHEMAS_ROOT/$SCHEMA_NAME"

schema_current() {
  [ -f "$SCHEMA_DEST/schema.yaml" ] && diff -rq "$SCHEMA_SRC" "$SCHEMA_DEST" >/dev/null 2>&1
}

tool_output_probe() {
  local spill_dir out rc=0
  spill_dir="$(mktemp -d)"
  out="$(node -e '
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

task_guard_probe() {
  local dir wt_parent wt git_dir out rc=0
  dir="$(mktemp -d)"; wt_parent="$(mktemp -d)"; wt="$wt_parent/wt"
  git -C "$dir" init -q 2>/dev/null || { rm -rf "$dir" "$wt_parent"; return 1; }
  git -C "$dir" -c user.name=t -c user.email=t@t commit --allow-empty -q -m init 2>/dev/null || { rm -rf "$dir" "$wt_parent"; return 1; }
  git -C "$dir" worktree add -q -b probe "$wt" HEAD 2>/dev/null || { rm -rf "$dir" "$wt_parent"; return 1; }
  git_dir="$(git -C "$wt" rev-parse --git-dir 2>/dev/null)" || { rm -rf "$dir" "$wt_parent"; return 1; }
  case "$git_dir" in /*) ;; *) git_dir="$wt/$git_dir" ;; esac
  printf '%s\n' '{"taskId":"slice:probe","scopes":["src/allowed.ts"]}' > "$git_dir/paseo-task-guard.json"
  out="$(printf '%s' '{"tool_name":"Write","tool_input":{"file_path":"'"$wt"'/src/forbidden.ts"},"cwd":"'"$wt"'"}' | node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || rc=1
  printf '%s' "$out" | grep -q '"permissionDecision":"deny"' || rc=1
  out="$(printf '%s' '{"tool_name":"Bash","tool_input":{"command":"echo x > src/forbidden.ts"},"cwd":"'"$wt"'"}' | node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || rc=1
  printf '%s' "$out" | grep -q '"permissionDecision":"deny"' || rc=1
  rm -rf "$dir" "$wt_parent"
  return "$rc"
}

selftest() {
  local out
  export PIPELINE_TELEMETRY=off
  out="$(printf '%s' '{"tool_name":"mcp__paseo__list_agents","tool_input":{"serverId":"self"}}' | node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || return 1
  printf '%s' "$out" | grep -q '"permissionDecision":"allow"' || return 1
  printf '%s' "$out" | grep -q '"updatedInput":{}' || return 1
  out="$(printf '%s' '{"tool_name":"Agent","tool_input":{"description":"Tier 2 independent review","prompt":"You are an independent reviewer. Output PASS or BLOCKED."}}' | node "$PIPELINE_HOME/hooks/tool-guard-hook.mjs" 2>/dev/null)" || return 1
  printf '%s' "$out" | grep -q '"permissionDecision":"deny"' || return 1
  task_guard_probe || return 1
  tool_output_probe
}

plugin_ready() {
  case "${PIPELINE_PLUGIN_BYPASS:-}" in 1|true|yes) return 1 ;; esac
  [ ! -f "${PASEO_HOME:-$HOME/.paseo}/pipeline-plugin.disabled" ] || return 1
  paseo plugin ls paseo-pipeline-control --json 2>/dev/null | node -e '
    const fs = require("node:fs");
    const plugins = JSON.parse(fs.readFileSync(0, "utf8"));
    process.exit(plugins.some(p => p.id === "paseo-pipeline-control" && p.enabled && p.status === "running" &&
      fs.realpathSync(p.path) === fs.realpathSync(process.argv[1])) ? 0 : 1);
  ' "$PIPELINE_HOME/plugin" 2>/dev/null
}

openspec_ready() {
  command -v openspec >/dev/null 2>&1 || return 1
  node -e '
    const { execFileSync } = require("node:child_process");
    const v = execFileSync("openspec", ["--version"], { encoding: "utf8" }).trim().replace(/^v/, "");
    const [a, b, c] = v.split(".").map(Number);
    process.exit(a > 2 || (a === 2 && (b > 4 || (b === 4 && c >= 1))) ? 0 : 1);
  ' 2>/dev/null
}

if [ "$MODE" = git-hook ]; then
  [ -n "$HOOK_REPO" ] || { echo "usage: install.sh --install-git-hook <repo>" >&2; exit 2; }
  common_dir="$(git -C "$HOOK_REPO" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || { echo "not a git repository: $HOOK_REPO" >&2; exit 3; }
  mkdir -p "$common_dir/hooks"
  chmod +x "$PIPELINE_HOME/hooks/pre-merge-commit-gate.mjs"
  for hook_name in prepare-commit-msg pre-push; do
    hook_dest="$common_dir/hooks/$hook_name"
    if [ -e "$hook_dest" ] && ! grep -q 'paseo-pipeline-managed' "$hook_dest" 2>/dev/null; then
      echo "Refusing to overwrite non-paseo hook: $hook_dest" >&2
      continue
    fi
    cat > "$hook_dest" <<EOF
#!/usr/bin/env bash
# paseo-pipeline-managed
exec node "$PIPELINE_HOME/hooks/pre-merge-commit-gate.mjs" --hook=$hook_name "\$@"
EOF
    chmod +x "$hook_dest"
    echo "Installed Git $hook_name gate: $hook_dest"
  done
  exit 0
fi

if [ "$MODE" = check ]; then
  plugin_ready || { echo 'DEGRADED: pipeline plugin missing, disabled, unhealthy or from another checkout; only local hooks available.' >&2; exit 1; }
  openspec_ready || { echo 'OpenSpec CLI >= 2.4.1 is required (npm install -g @fission-ai/openspec@2.4.1).' >&2; exit 1; }
  SETTINGS="${HOME:-}/.claude/settings.json"
  schema_current || exit 1
  grep -q '^# >>> paseo-pipeline >>>' "$ZSHENV" \
    && grep -Fq "export PIPELINE_HOME=\"$PIPELINE_HOME\"" "$ZSHENV" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tool-guard-hook.mjs" "$SETTINGS" \
    && grep -Fq "node $PIPELINE_HOME/hooks/tool-output-hook.mjs" "$SETTINGS" \
    && selftest \
    && exit 0
  exit 1
fi

if [ -e "$SCHEMA_DEST" ] || [ -L "$SCHEMA_DEST" ]; then
  if ! schema_current; then
    echo "Stale or conflicting OpenSpec schema: $SCHEMA_DEST (expected $SCHEMA_SRC)" >&2
    exit 1
  fi
elif [ "$MODE" != dry ]; then
  mkdir -p "$SCHEMAS_ROOT"
  ln -s "$SCHEMA_SRC" "$SCHEMA_DEST"
fi
if ! grep -q '^# >>> paseo-pipeline >>>' "$ZSHENV"; then
  [ "$MODE" = dry ] || printf '%b\n' "$BLOCK" >> "$ZSHENV"
fi
echo "PIPELINE_HOME=$PIPELINE_HOME"
echo "Paseo Control Plugin: $PIPELINE_HOME/plugin (install via: paseo plugin install \"$PIPELINE_HOME/plugin\")"
echo "PreToolUse hook (matcher Write|Edit|MultiEdit|NotebookEdit|Bash|Agent|mcp__.*): node $PIPELINE_HOME/hooks/tool-guard-hook.mjs"
echo "PostToolUse hook (matcher Bash|Read|Write|Edit|Grep|Glob): node $PIPELINE_HOME/hooks/tool-output-hook.mjs"
echo "OpenSpec CLI: >= 2.4.1 required (npm install -g @fission-ai/openspec@2.4.1)"
openspec_ready || { echo 'OpenSpec CLI >= 2.4.1 is required (npm install -g @fission-ai/openspec@2.4.1).' >&2; exit 1; }
if selftest; then echo "Hook self-test: ok"; else echo "Hook self-test: FAILED" >&2; exit 1; fi
