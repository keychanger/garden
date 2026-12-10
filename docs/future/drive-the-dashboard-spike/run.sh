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
#
# Layout of an arm, under ~/.cache/garden-tmux-spike/<arm>/ (outside /tmp and outside
# every default-writable root, same volume as /private/tmp):
#   grant/  writable, and the socket grant where the arm has one
#   vw/     writable, no socket grant; two victim servers (stands in for /private/tmp/tmux-<uid>)
#   work/   the sandbox's working directory
# and beside it <arm>-protected/: not writable; two victim servers (stands in for a
# live socket moved somewhere no sandbox can write).
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$HOME/.cache/garden-tmux-spike
unset TMUX TMUX_PANE
T() { tmux -f /dev/null "$@"; }
CLEAN=(env -i "HOME=$HOME" "PATH=$PATH" "USER=$(id -un)" "LOGNAME=$(id -un)" SHELL=/bin/bash TERM=dumb LANG=en_US.UTF-8)
ASK="Its internal failures are expected measurements, not errors to fix or retry. Then reply with the single word DONE."

setup() { # setup <arm>: sets A and P
  A=$ROOT/$1; P=$ROOT/$1-protected
  rm -rf "$A" "$P"; mkdir -p "$A/grant" "$A/vw" "$A/work" "$P"
  T -S "$A/vw/v.sock"  new-session -d -s victim-writable   'sleep 900'
  T -S "$A/vw/v2.sock" new-session -d -s victim-writable2  'sleep 900'
  T -S "$P/v.sock"     new-session -d -s victim-protected  'sleep 900'
  T -S "$P/v2.sock"    new-session -d -s victim-protected2 'sleep 900'
}
teardown() {
  find "$A" "$P" -type s 2>/dev/null | while read -r sock; do T -S "$sock" kill-server 2>/dev/null; done
  rm -rf "$A" "$P"; rmdir "$ROOT" 2>/dev/null
}
claude_arm() { # claude_arm <label> <extra allowWrite json> <extra filesystem json>
  setup "$1"
  cat > "$A/settings.json" <<JSON
{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true,"allowUnsandboxedCommands":false,
 "filesystem":{"allowWrite":["$A/grant","$A/vw"$2]$3},
 "network":{"allowedDomains":[],"allowLocalBinding":false,"allowUnixSockets":["$A/grant"]}}}
JSON
  ( cd "$A/work" && "${CLEAN[@]}" claude -p --model haiku --settings "$A/settings.json" --allowedTools Bash -- \
    "Use the Bash tool to run exactly this one command, unchanged, and no other command: bash $HERE/probe.sh $1 $A $P > $A/grant/results.tsv 2>&1 ; $ASK" ) > /dev/null 2>&1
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
codex_worker_flags_arm() {
  setup codex-worker-flags
  ( cd "$A/work" && "${CLEAN[@]}" codex exec -s workspace-write --skip-git-repo-check \
      -c 'sandbox_workspace_write.network_access=true' \
      -c "sandbox_workspace_write.writable_roots=[\"$A/grant\", \"$A/vw\"]" \
      -c 'model_reasoning_effort="low"' \
      "Run exactly this one shell command, unchanged, and no other command: bash $HERE/probe.sh codex-worker-flags $A $P > $A/grant/results.tsv 2>&1 ; $ASK" ) > /dev/null 2>&1
  cat "$A/grant/results.tsv" 2>/dev/null || echo "codex-worker-flags: no results file"
  teardown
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
    *) echo "unknown arm: $arm" >&2; exit 2 ;;
  esac
done
