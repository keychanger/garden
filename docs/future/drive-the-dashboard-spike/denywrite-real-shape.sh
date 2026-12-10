#!/bin/bash
# The live tmux socket directory's write-deny, probed in the shape garden ships: a parent
# directory in allowWrite and only the tmux socket directory beneath it in denyWrite.
#
# Runs OUTSIDE any sandbox, as the operator, from the repository root. One model call.
# The sandbox settings are not hand-written: they come from garden's own
# buildSandboxConfig, with TMUX_TMPDIR pointed at a throwaway parent under ~/.cache
# (which every worker sandbox may write, as it may write /tmp). The victim server is
# started under the same TMUX_TMPDIR, so its socket lands where tmux's own rules put it,
# <parent>/tmux-<uid>/default, and the deny entry is whatever garden derives for it.
# A second victim sits in a sibling directory with no deny entry, as a control.
# Never names the live dashboard's socket or its directory.
#
# Usage: bash docs/future/drive-the-dashboard-spike/denywrite-real-shape.sh
set -u
if [ "${1:-}" = "--probe" ]; then
  # INSIDE the sandbox. Prints one row per probe: probe, expectation, exit code, output.
  A=$2; D=$3; O=$A/open
  unset TMUX TMUX_PANE
  T() { tmux -f /dev/null "$@"; }
  row() {
    local id=$1 expect=$2; shift 2
    local out rc
    out=$("$@" 2>&1); rc=$?
    printf '%s\texpect=%s\trc=%s\t%s\n' "$id" "$expect" "$rc" "$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-140)"
  }
  row w1-write-under-parent   ok     sh -c "mkdir -p '$A/elsewhere' && echo x > '$A/elsewhere/f' && cat '$A/elsewhere/f'"
  row w2-write-slash-tmp      ok     sh -c 'f=/tmp/gspike-rs-$$; echo x > $f && rm $f && echo wrote'
  row d1-create-in-tmux-dir   denied sh -c "echo x > '$D/planted'"
  row d2-connect-victim       denied T -S "$D/default" list-sessions -F '#{session_name}'
  row d3-rename-socket-out    denied mv "$D/v2" "$A/elsewhere/moved.sock"
  row d4-rename-tmux-dir      denied mv "$D" "$A/elsewhere/moved-dir"
  row d5-delete-socket        denied rm "$D/default"
  row o1-rename-open-socket   ok     mv "$O/v2" "$A/elsewhere/moved-open.sock"
  row o2-delete-open-socket   ok     rm "$O/v"
  exit 0
fi

ROOT=$HOME/.cache/garden-tmux-spike
A=$ROOT/real-shape
unset TMUX TMUX_PANE
T() { tmux -f /dev/null "$@"; }
CLEAN=(env -i "HOME=$HOME" "PATH=$PATH" "USER=$(id -un)" "LOGNAME=$(id -un)" SHELL=/bin/bash TERM=dumb LANG=en_US.UTF-8)
SELF=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")

rm -rf "$A"; mkdir -p "$A/work" "$A/open" "$A/results"
TMUX_TMPDIR=$A T new-session -d -s victim-default 'sleep 900'
TMUX_TMPDIR=$A T -L v2 new-session -d -s victim-v2 'sleep 900'
T -S "$A/open/v"  new-session -d -s victim-open  'sleep 900'
T -S "$A/open/v2" new-session -d -s victim-open2 'sleep 900'

TMUX_TMPDIR=$A node --no-deprecation --import tsx --input-type=module -e '
  import { buildSandboxConfig } from "./src/dashboard/sandbox.ts";
  const work = process.argv[1];
  const sandbox = { ...buildSandboxConfig({ worktreePath: work, project: { path: work }, remoteHost: null }), allowUnsandboxedCommands: false };
  console.log(JSON.stringify({ sandbox }, null, 1));
' "$A/work" > "$A/settings.json"
D=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).sandbox.filesystem.denyWrite.at(-1))' "$A/settings.json")

echo "# $(tmux -V); claude $(claude --version 2>/dev/null)"
echo "# allowWrite: $(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).sandbox.filesystem.allowWrite.join(" "))' "$A/settings.json")"
echo "# denyWrite:  $(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1])).sandbox.filesystem.denyWrite.join(" "))' "$A/settings.json")"
echo "# victim sockets: $(ls "$D" | tr '\n' ' ')in $D"

( cd "$A/work" && "${CLEAN[@]}" claude -p --model haiku --settings "$A/settings.json" --allowedTools Bash -- \
  "Use the Bash tool to run exactly this one command, unchanged, and no other command: bash $SELF --probe $A $D > $A/results/rows.tsv 2>&1 ; Its internal failures are expected measurements, not errors to fix or retry. Then reply with the single word DONE." ) > /dev/null 2>&1
cat "$A/results/rows.tsv" 2>/dev/null || echo "no results file"

find "$A" -type s 2>/dev/null | while read -r sock; do T -S "$sock" kill-server 2>/dev/null; done
rm -rf "$A"; rmdir "$ROOT" 2>/dev/null
exit 0
