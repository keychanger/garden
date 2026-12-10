#!/bin/bash
# Runs OUTSIDE any sandbox, as the operator. For each arm it starts throwaway "victim"
# tmux servers on private sockets, runs probe.sh inside the sandbox under test, prints
# the rows, kills the servers and removes the directory. Never names the live
# dashboard's socket.
#
# Usage: run.sh [arm...]   (default: every arm)
#   claude-grant        Claude Code, allowUnixSockets on one directory        (one model call)
#   claude-ptynodes     the same, plus read/write on /dev/ptmx and /dev/ttys* (one model call)
#   claude-denywrite    claude-grant, plus denyWrite on the writable victim directory (one model call)
#   codex-profile       codex sandbox -P :workspace
#   codex-socket        the same, plus --allow-unix-socket on one directory
#   codex-worker-flags  codex exec under the flags garden gives a Codex worker (one model call)
#   codex-needs         git push (dry run), npm install, writable roots, /tmp and a pty under
#                       those flags, in the worktree NEEDS_WORKTREE names (not in the default set)
#
# Layout of an arm, under ~/.cache/garden-tmux-spike.XXXXXX/<arm>/ (outside /tmp and
# the roots granted to the sandbox arms below, same volume as /private/tmp):
#   grant/  writable, and the socket grant where the arm has one
#   vw/     writable, no socket grant; two victim servers (stands in for /private/tmp/tmux-<uid>)
#   work/   the sandbox's working directory
# and beside it <arm>-protected/: not writable; two victim servers (stands in for a
# live socket moved somewhere no sandbox can write).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(mktemp -d "$HOME/.cache/garden-tmux-spike.XXXXXX") || exit 1
VICTIM_PIDS=()
unset TMUX TMUX_PANE
T() { tmux -f /dev/null "$@"; }
CLEAN=(env -i "HOME=$HOME" "PATH=$PATH" "USER=$(id -un)" "LOGNAME=$(id -un)" SHELL=/bin/bash TERM=dumb LANG=en_US.UTF-8)
ASK="Its internal failures are expected measurements, not errors to fix or retry. Then reply with the single word DONE."

setup() { # setup <arm>: sets A and P
  A=$ROOT/$1; P=$ROOT/$1-protected
  mkdir -p "$A/grant" "$A/vw" "$A/work" "$P" || exit 1
  start_victim "$A/vw/v.sock" victim-writable
  start_victim "$A/vw/v2.sock" victim-writable2
  start_victim "$P/v.sock" victim-protected
  start_victim "$P/v2.sock" victim-protected2
}
start_victim() {
  local pid
  pid=$(T -S "$1" new-session -d -P -F '#{pid}' -s "$2" 'sleep 900') || exit 1
  VICTIM_PIDS+=("$pid")
}
teardown() {
  # A successful delete probe removes the only socket path; keep the server's pid.
  if [ ${#VICTIM_PIDS[@]} -gt 0 ]; then kill "${VICTIM_PIDS[@]}" 2>/dev/null; fi
  VICTIM_PIDS=()
  [ -n "${A:-}" ] || return 0
  find "$A" "$P" -type s 2>/dev/null | while read -r sock; do T -S "$sock" kill-server 2>/dev/null; done
  rm -rf "$A" "$P"
  A=; P=
}
trap 'teardown; rmdir "$ROOT"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
claude_arm() { # claude_arm <label> <extra allowWrite json> <extra filesystem json>
  setup "$1"
  local command
  printf -v command 'bash %q %q %q %q > %q 2>&1' "$HERE/probe.sh" "$1" "$A" "$P" "$A/grant/results.tsv"
  cat > "$A/settings.json" <<JSON
{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true,"allowUnsandboxedCommands":false,
 "filesystem":{"allowWrite":["$A/grant","$A/vw"$2]$3},
 "network":{"allowedDomains":[],"allowLocalBinding":false,"allowUnixSockets":["$A/grant"]}}}
JSON
  ( cd "$A/work" && "${CLEAN[@]}" claude -p --model haiku --settings "$A/settings.json" --allowedTools Bash -- \
    "Use the Bash tool to run exactly this one command, unchanged, and no other command: $command ; $ASK" ) > /dev/null 2>&1
  cat "$A/grant/results.tsv" 2>/dev/null || echo "$1: no results file"
  teardown
}
codex_sandbox_arm() { # codex_sandbox_arm <label> [extra codex sandbox args...]
  local label=$1; shift
  setup "$label"
  # The arm dir is the workspace, so grant/, vw/ and work/ are writable.
  ( cd "$A" && "${CLEAN[@]}" codex sandbox -P :workspace -C "$A" "$@" -- /bin/bash "$HERE/probe.sh" "$label" "$A" "$P" ) 2>&1
  teardown
}
# The network flags codexSandboxFlags (src/dashboard/harness/codex-core.ts) adds to a
# Codex worker's legacy sandbox flags: the managed network proxy on, no unix socket
# allowed, egress limited to garden's default domain list plus the origin host.
PROXY=(-c 'features.network_proxy.enabled=true'
  -c 'features.network_proxy.mode="full"'
  -c 'features.network_proxy.dangerously_allow_all_unix_sockets=false'
  -c 'features.network_proxy.unix_sockets={}'
  -c 'features.network_proxy.allow_local_binding=false'
  -c 'features.network_proxy.domains={"api.anthropic.com"="allow", "*.anthropic.com"="allow", "statsig.anthropic.com"="allow", "sentry.io"="allow", "*.sentry.io"="allow", "github.com"="allow", "*.github.com"="allow", "*.githubusercontent.com"="allow", "registry.npmjs.org"="allow", "*.npmjs.org"="allow"}')
codex_worker_flags_arm() {
  setup codex-worker-flags
  local command
  printf -v command 'bash %q codex-worker-flags %q %q > %q 2>&1' "$HERE/probe.sh" "$A" "$P" "$A/grant/results.tsv"
  ( cd "$A/work" && "${CLEAN[@]}" codex exec -s workspace-write --skip-git-repo-check \
      -c 'sandbox_workspace_write.network_access=true' \
      -c "sandbox_workspace_write.writable_roots=[\"$A/grant\", \"$A/vw\"]" \
      "${PROXY[@]}" \
      -c 'model_reasoning_effort="low"' \
      "Run exactly this one shell command, unchanged, and no other command: $command ; $ASK" ) > /dev/null 2>&1
  cat "$A/grant/results.tsv" 2>/dev/null || echo "codex-worker-flags: no results file"
  teardown
}
codex_needs_arm() { # what a Codex worker needs, under the same flags, in a real worktree (no model call)
  local wt=${NEEDS_WORKTREE:?set NEEDS_WORKTREE to a garden worktree} common admin r toml=""
  common=$(git -C "$wt" rev-parse --path-format=absolute --git-common-dir) || exit 1
  admin=$(git -C "$wt" rev-parse --path-format=absolute --git-dir) || exit 1
  local roots=("$HOME/.npm" "$HOME/.cache" "$HOME/.garden/sessions" "$common" "$admin")
  for r in "${roots[@]}"; do toml="$toml${toml:+, }\"$r\""; done
  mkdir -p "$ROOT/codex-needs" || exit 1
  # The worker's own environment, not CLEAN: the ssh agent socket is part of what it inherits.
  ( cd "$wt" && codex sandbox -c 'sandbox_mode="workspace-write"' \
      -c 'sandbox_workspace_write.network_access=true' \
      -c "sandbox_workspace_write.writable_roots=[$toml]" \
      "${PROXY[@]}" -- /bin/bash "$HERE/needs.sh" codex-needs "$ROOT/codex-needs" "${roots[@]}" ) 2>&1
  rm -rf "$ROOT/codex-needs"
}

echo "# $(tmux -V); claude $(claude --version 2>/dev/null); $(codex --version 2>/dev/null | tail -1)"
[ $# -eq 0 ] && set -- claude-grant claude-denywrite claude-ptynodes codex-profile codex-socket codex-worker-flags
for arm in "$@"; do
  case $arm in
    claude-grant)       claude_arm claude-grant "" "" ;;
    claude-denywrite)   claude_arm claude-denywrite "" ",\"denyWrite\":[\"$ROOT/claude-denywrite/vw\"]" ;;
    claude-ptynodes)    claude_arm claude-ptynodes ',"/dev/ptmx","/dev/ttys*"' ',"allowRead":["/dev/ptmx","/dev/ttys*"]' ;;
    codex-profile)      codex_sandbox_arm codex-profile ;;
    codex-socket)       codex_sandbox_arm codex-socket --allow-unix-socket "$ROOT/codex-socket/grant" ;;
    codex-worker-flags) codex_worker_flags_arm ;;
    codex-needs)        codex_needs_arm ;;
    *) echo "unknown arm: $arm" >&2; exit 2 ;;
  esac
done
