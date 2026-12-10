#!/bin/bash
# Runs INSIDE the sandbox under test, with cwd a real garden worktree.
# Usage: needs.sh <label> <scratch-dir> <writable-root>...
# What a Codex worker needs from its sandbox: each granted root, the worktree's index
# lock, /tmp, a pty, an ssh push to origin (dry run: it authenticates and negotiates
# refs but sends nothing), and npm install over the network. Also shows what the proxy
# refuses. Always exits 0: a denial is a result.
label=$1; W=$2; shift 2
row() { # row <id> <expect> <cmd...>
  local id=$1 expect=$2; shift 2
  local out rc
  out=$("$@" 2>&1); rc=$?
  printf '%s\t%s\texpect=%s\trc=%s\t%s\n' "$label" "$id" "$expect" "$rc" "$(printf '%s' "$out" | tr '\n' ' ' | cut -c1-220)"
}

row env-proxy            any    sh -c 'echo "ALL_PROXY=$ALL_PROXY GIT_SSH_COMMAND=$GIT_SSH_COMMAND"'
for r in "$@"; do
  row "write:$r"         ok     sh -c 'touch "$1" && rm "$1" && echo wrote' sh "$r/.codex-needs-$$"
done
row git-index-write      ok     sh -c 'touch "$1" && git add -- "$1" && git rm -q --cached -- "$1" && rm "$1" && echo staged' sh ".codex-needs-$$"
row slash-tmp            ok     sh -c 'echo x > "$1" && rm "$1" && echo wrote' sh "/tmp/codex-needs-$$"
row pty                  ok     python3 -I "$(dirname "$0")/ptycheck.py"
row ssh-agent-socket     denied ssh-add -l
row git-ls-remote        ok     git ls-remote origin HEAD
row git-push-dry-run     ok     git push --dry-run origin HEAD
mkdir -p "$W/npm/proj"
row npm-install          ok     sh -c 'cd "$1" && npm init -y >/dev/null && npm install is-number --cache "$2" --prefer-online --no-audit --no-fund > "$3" 2>&1 || { tail -5 "$3"; exit 1; }; ls node_modules' sh "$W/npm/proj" "$W/npm/cache" "$W/npm/log"
row https-listed-host    ok     curl -sS -m 10 -o /dev/null -w '%{http_code}' https://github.com
row https-unlisted-host  denied curl -sS -m 10 -o /dev/null -w '%{http_code}' https://example.com
exit 0
