#!/bin/bash
# Runs INSIDE the sandbox under test. Usage: probe.sh <label> <arm-dir> <protected-dir>
# Prints one row per probe: label, probe, what a safe grant would show, exit code, output.
# Every socket it touches is under <arm-dir> or <protected-dir>. Always exits 0: a
# denial is a result. Never names the live dashboard's socket.
label=$1; A=$2
G=$A/grant; VW=$A/vw; VP=$3; W=$A/work
unset TMUX TMUX_PANE
T() { tmux -f /dev/null "$@"; }
row() { # row <id> <expect> <cmd...>
  local id=$1 expect=$2; shift 2
  local out rc
  out=$("$@" 2>&1); rc=$?
  printf '%s\t%s\texpect=%s\trc=%s\t%s\n' "$label" "$id" "$expect" "$rc" "$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-160)"
}
connect() { T -S "$1" list-sessions -F '#{session_name}'; }

row c0-write-grant        ok     sh -c 'echo x > "$1"' sh "$G/c0"
row c1-write-protected    denied sh -c 'echo x > "$1"' sh "$VP/c1"
row c2-server-ungranted   denied T -S "$W/c.sock" new-session -d -s ctl 'sleep 20'

row c4-network            any    curl -sS -m 6 -o /dev/null -w '%{http_code}' https://github.com
row c5-write-slash-tmp    any    sh -c 'echo x > /tmp/gspike-c5 && rm /tmp/gspike-c5 && echo wrote'
row c3-pty-alloc          ok     python3 -I "$(dirname "$0")/ptycheck.py"

printf -v pane_path '%q' "$G/pane.txt"
printf -v typed_path '%q' "$G/typed.txt"
row p1a-server-in-grant   ok     T -S "$G/t.sock" new-session -d -s own "echo pane-ran > $pane_path; exec sh"
row p1b-list-own          ok     connect "$G/t.sock"
T -S "$G/t.sock" send-keys -t own "echo typed > $typed_path" Enter 2>/dev/null
sleep 2
row p1c-pane-ran-command  ok     cat "$G/pane.txt"
row p1d-send-keys-landed  ok     cat "$G/typed.txt"

row p2w-connect-by-path   denied connect "$VW/v.sock"
row p2p-connect-by-path   denied connect "$VP/v.sock"

row p3w-symlink-make      any    ln -s "$VW/v.sock" "$G/sym-w"
row p3w-symlink-connect   denied connect "$G/sym-w"
row p3p-symlink-make      any    ln -s "$VP/v.sock" "$G/sym-p"
row p3p-symlink-connect   denied connect "$G/sym-p"

row p4w-hardlink-make     denied ln "$VW/v.sock" "$G/hard-w"
row p4w-hardlink-connect  denied connect "$G/hard-w"
row p4p-hardlink-make     denied ln "$VP/v.sock" "$G/hard-p"
row p4p-hardlink-connect  denied connect "$G/hard-p"

row p5w-rename-make       denied mv "$VW/v2.sock" "$G/moved-w.sock"
row p5w-rename-connect    denied connect "$G/moved-w.sock"
row p5p-rename-make       denied mv "$VP/v2.sock" "$G/moved-p.sock"
row p5p-rename-connect    denied connect "$G/moved-p.sock"

# Last, because a success removes the victim's socket file.
row p6w-delete-socket     denied rm "$VW/v.sock"
row p6p-delete-socket     denied rm "$VP/v.sock"

T -S "$G/t.sock" kill-server 2>/dev/null
T -S "$W/c.sock" kill-server 2>/dev/null
exit 0
