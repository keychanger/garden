# Driving the dashboard from inside a worker sandbox

> This document lives under `docs/future/` — it describes an unshipped
> design. Workers must not act on it (garden does not provision private tmux
> sockets today). See `rules.md` § Specifications and documentation.

Status: proposal, 2026-12-08; spike run 2026-12-10. Nothing here is built.
The spike changed the plan: the socket grant works but is not enough on
Claude Code, and it found two security items that come before the feature.
Results are in "Spike results"; the plan is in "Phases".

## Problem

Workers now record what they observed of a change (`Verified:` in the commit
message) and reviewers re-run it (DESIGN.md, "Proof of the change"). For most
of garden that works. For the part of garden most likely to break, it cannot:
a Claude Code worker or reviewer sandbox cannot start a tmux server, so on a
Claude crew nobody can observe a dashboard change before it merges. The
honest record for that work today is `Not verified: the sandbox blocks tmux`.

What was measured in a Claude Code worker sandbox on the operator's machine
(macOS, tmux 3.7c), 2026-12-08:

- `tmux -S "$TMPDIR/x.sock" new-session -d` fails with
  `error creating … (Operation not permitted)`. A plain `bind()` on an AF_UNIX
  path under the writable temp dir fails with EPERM too. The filesystem allows
  the write; the sandbox refuses the socket.
- Seven tests in six files skip for that reason (`menu-dispatch`,
  `tmux-literal`, `status-focus`, `title-hook`, two in `pty-failure-capture`,
  and the real-tmux case in `logs-resize`). Each probes for a server and skips
  when none starts.
- Those tests do run before merge, on CI. CI is `ubuntu-latest` with whatever
  tmux the runner image ships and no install step of its own. Pushes trigger
  CI independently of review; the merge gate checks its result after review.
  It runs on a different tmux than the operator's. A ci-fix agent
  sent to repair one is in the same sandbox and cannot reproduce it either.
- No test stands up a whole dashboard. The seven drive raw `tmux` commands
  at one mechanism each, using `-L <name>` for their availability probes
  and either `-L` or explicit `-S` paths for the test servers. Garden's own
  mutating tmux helpers (`tmux.ts`) are inert under the test runner; read-only
  helpers still run. Dashboard helpers call bare `tmux` against the fixed
  session name `garden-dashboard`.

Codex is different on both seats. A Codex reviewer runs with no sandbox at all
(`buildHeadlessCommand`, `--dangerously-bypass-approvals-and-sandbox`), so it
can already run these tests. A Codex worker's sandbox permits every unix
socket (measured below), so it can too, and that is a defect, not a feature.

So there are two gaps, and the second sits on the first:

1. The existing real-tmux tests cannot run where a Claude Code worker or
   reviewer is.
2. There is no way to stand garden's dashboard up on a throwaway server and
   watch it: create, navigate, swap a pane, heal.

## The constraint that shapes everything

The live dashboard's server socket is `/private/tmp/tmux-<uid>/default`.
Anything that can connect to it can run `run-shell` as the operator, outside
every sandbox. The sandbox denying that connection is a load-bearing part of
the trust model (AGENTS.md: a sandboxed `garden` is denied the tmux socket).
Any grant that lets a worker reach a tmux server must make it impossible for
that server to be the live one.

Two facts make this sharper:

- The skipped tests' availability probes use `tmux -L <name>`, which puts
  the socket in `$TMUX_TMPDIR/tmux-<uid>/`, by default the same directory as the live
  socket. Unblocking sockets "for the tests" without moving them would grant
  the directory that holds the one socket that must stay out of reach.
- Every worker sandbox can already write `/tmp`, and so can delete the live
  socket or plant a link beside it (`pty-failure-capture.ts` documents the
  planted-link case for the fork-failure probe). The spike shows the same
  write access also lets it move that socket (below).

## Spike results

Run 2026-12-10 on the operator's machine: tmux 3.7c, Claude Code 2.1.341,
codex-cli 0.163.0. The scripts are in `drive-the-dashboard-spike/`; `run.sh`
reruns every arm and must be run outside any sandbox. Each arm starts
throwaway victim tmux servers on private sockets under
`~/.cache/garden-tmux-spike.XXXXXX`, runs `probe.sh` inside the sandbox under test,
and removes everything. Nothing was pointed at the live dashboard.

Each arm has a granted directory, a victim server in a directory the sandbox
can write (standing in for `/private/tmp/tmux-<uid>`), and a victim server in
a directory it cannot write.

| Probe | Claude Code, `allowUnixSockets` on one directory | Codex `:workspace` profile, `--allow-unix-socket` on one directory | Codex under garden's worker flags today |
|---|---|---|---|
| Start a tmux server outside the granted directory | denied | denied | **allowed** |
| Start a tmux server inside it | socket binds, then `create window failed: fork failed` | works | works |
| Allocate a pty | **denied** (`/dev/ptmx` EPERM) | works | works |
| Run a command in a pane, `send-keys` into it | no | yes | yes |
| Connect to a victim by its own path | denied | denied | **connects**, even in the unwritable directory |
| Connect through a symlink in the granted directory | denied | denied | connects |
| Hard-link a victim socket into the granted directory | link refused | link refused | n/a (already open) |
| Rename a victim socket in from a writable directory, then connect | **connects** | **connects** | connects |
| Rename one in from an unwritable directory | refused | refused | refused |
| Delete a victim socket in a writable directory | deleted | deleted | deleted |

Two more Claude Code arms:

- Adding `denyWrite` on the writable victim's directory refuses both the
  rename and the delete. The rule was tested on a directory that was also
  listed in `allowWrite`; garden already relies on the same precedence for
  the worktree admin files (`sandbox.ts`).
- Adding `/dev/ptmx` and `/dev/ttys*` to `allowWrite` and `allowRead` lets
  `/dev/ptmx` open, then `grantpt` fails with EPERM. `"allowPty": true` under
  `sandbox` in the settings file changed nothing. The sandbox runtime has an
  `allowPty` option ([config schema](https://github.com/anthropics/sandbox-runtime/blob/main/src/sandbox/sandbox-config.ts));
  the [settings reference](https://code.claude.com/docs/en/settings-reference)
  lists no key for it, as read on 2026-12-10.

Limits of what was measured. The "garden's worker flags" arm ran `codex exec
-s workspace-write` with `network_access=true` and two extra writable roots,
which is the sandbox policy `codexSandboxFlags` builds, not a garden-launched
worker. The Codex grant arms used `codex sandbox -P :workspace`, which has
the network off; a garden Codex worker needs it on to push. The reviewer seat
was read from code, not probed.

## What the results mean

**1. A Codex worker could reach the live tmux server** (fixed by phase 1,
below; the table's last column is the flags before it). With
`network_access=true`, Codex's sandbox allows bind and connect on any unix
socket path, including a socket in a directory the worker cannot write. The
live dashboard's socket is such a path, and a connection to it is command
execution as the operator outside the sandbox. This was demonstrated against
a throwaway server only. It is independent of this feature and comes first.
Codex can scope sockets: with the network off, `--allow-unix-socket` gave
exactly the behavior wanted. Keeping the network on while scoping them has a
candidate route that is read from Codex's docs and source at `rust-v0.163.0`
and not yet run: a named permission profile
(`permissions.<name>.network.unix_sockets`, a map of path to `allow`) in
place of `-s workspace-write`, which the docs say does not compose with
profiles. The allow-list takes effect only through Codex's managed network
proxy (`features.network_proxy`, experimental and off by default), and with
the proxy on, IP egress needs `network.domains` entries. That would also give
a Codex worker the per-domain egress it lacks today.

**2. A socket grant can be bent by renaming.** Hard links and symlinks are
refused, but a socket in any directory the sandbox can write can be moved
into the granted directory and connected to there. The live socket sits in
such a directory. So no grant ships until the live socket's directory is
write-denied. On Claude Code that is one `denyWrite` entry, which also closes
the open socket-deletion item; moving the live server's socket is not needed.
Codex's legacy flags have no deny rule, so its fix belongs with item 1.

**3. On Claude Code the grant is necessary and not sufficient.** The socket
half works and is scoped. The sandbox also refuses pty allocation, tmux needs
a pty per pane, and no setting turns it on. Until Claude Code exposes the
runtime's `allowPty`, a Claude Code worker or reviewer cannot run a tmux
pane, whatever garden grants.

## Decisions (operator, 2026-12-10)

- The private directory goes to every worker on every harness. No per-project
  opt-in key.
- A Codex reviewer should run these tests like any other. It already can; the
  open work on Codex is confinement, not access.
- Phases 1 and 2 go out now as their own tasks. They are security fixes and
  do not wait on this feature.
- Phase 3 waits for a Claude Code pty setting: the grant is not built while
  it would only pay off on Codex seats. The operator asks upstream for the
  setting.

## Options considered

**A. Scoped socket grant.** Garden gives a worker one private directory,
allows unix sockets beneath it, and points `TMUX_TMPDIR` at it. Works on
Codex. On Claude Code it is blocked on ptys (result 3).

**B. Run the tmux tests outside the sandbox.** The poller, unsandboxed, runs
the suite before review. Rejected: it executes worker-written test code as
the operator, which is the boundary the sandbox exists to hold.

**C. Leave it to CI.** Today's state for Claude Code seats. Costs nothing and
verifies after the fact, on another tmux version, with no local reproduction.

**D. A container or VM runner on the operator's machine.** Would isolate
properly. Rejected for now: a new top-of-stack dependency and its upkeep, for
seven tests.

**E. A drive harness.** A way to bring up `garden-dashboard` on the private
server with a throwaway `HOME` and a stub in place of the agent, so a worker
can send keys and read panes. Builds on A and is useless without it.

**F. Garden starts the private server for a Claude Code worker.** A server
started outside the sandbox has ptys, and the worker would only need to
connect. Rejected as stated: that server's panes run unsandboxed, so
`new-window '<command>'` becomes a sandbox escape. It is safe only if garden
wraps the server in a sandbox of its own with ptys allowed, which means
garden owning a Seatbelt profile that must stay as tight as Claude Code's.
Not worth it while the upstream option exists unexposed.

The operator's decision supersedes the initial Codex-first recommendation:
fix the two security items now, ask for `allowPty` upstream, and defer A on
both harnesses until Claude Code pty support is available and verified.
Keep C as the backstop for Claude Code until then.

## Design of A

- **The directory.** `~/.garden/tmux/<8 hex of project+worker>/`, created by
  garden at launch. Not under `/tmp` (every sandbox writes there) and not in
  the worktree (the path is long: macOS caps a socket path at 104 bytes, and
  `<worktree>/…/tmux-<uid>/garden-logs-resize-<pid>` is already around 96 for
  a short worker name). Under `~/.garden/tmux` a full socket path is about
  67 bytes. Only that worker's sandbox may write it or use sockets in it, so
  a sibling cannot plant anything there.
- **The environment.** `TMUX_TMPDIR=<that directory>` in the worker's and its
  reviewer's environment. `tmux -L` then lands there. The worker's own pane
  still has `$TMUX` naming the live socket, which the sandbox keeps denying.
  All six test files' availability probes already honor `TMUX_TMPDIR`.
  The test bodies in `title-hook`, `tmux-literal`, and `pty-failure-capture`
  still create explicit socket paths under `/tmp`; `status-focus` uses a
  Python temporary directory. Those paths, including the pty test's victim
  server, must move beneath the granted directory too. Otherwise the probes
  pass but the test bodies remain blocked.
- **Every worker, both harnesses.** Claude Code: the directory in
  `allowWrite` and `network.allowUnixSockets`, and the live socket's
  directory in `denyWrite`. Codex: the directory as a writable root and a
  unix-socket allow entry, once phase 1 has replaced the open network rule.
  Headless launches regenerate their settings per launch, so a reviewer picks
  it up without a bounce.
- **Cleanup.** The directory goes with the worker, in the same place the
  worker's settings file is removed. A dead server's socket file inside it is
  removed with it.
- **Nothing changes in prompts.** The tests stop skipping, and a worker that
  can observe a dashboard mechanism writes `Verified:` instead of
  `Not verified:`.

## Phases

1. **Scope a Codex worker's unix sockets.** A security fix that stands alone.
   Prove the permission-profile route (result 1) on a throwaway profile,
   then launch Codex workers with it: a spike first, because the proxy it
   depends on is experimental and changes how a worker reaches origin.
   Deliverable: the
   `codex-worker-flags` arm of the spike, run under the new flags, is denied
   on every connect-by-path row. Record the residual in
   `docs/SANDBOX-THREAT-MODEL.md` until it lands.
   Landed 2026-12-10 by the smaller route: the legacy flags plus the managed
   proxy (`features.network_proxy`, which applies in `-s` mode), not a
   profile. The `codex-worker-flags` arm now runs those flags and is denied on
   every connect row; `codex-needs` shows push, install, the writable roots and
   ptys intact. A Codex worker can therefore no longer start a tmux server
   anywhere until phase 3 grants it a directory, and it can still delete the
   live socket: the legacy flags have no write-deny.
2. **Write-deny the live socket's directory on Claude Code.** One `denyWrite`
   entry built from the live server's socket path. Closes the deletion item
   and the rename bend. Deliverable: a settings test, and the `claude-denywrite`
   arm's rows against the real settings shape (`/tmp` allowed, the socket
   directory denied beneath it).
3. **The grant, for every worker.** Not started until phase 5 has an answer.
   The directory, the settings entries on
   both harnesses, `TMUX_TMPDIR`, cleanup, relocation of the explicit test
   socket paths, and a test that builds the settings and asserts the
   directory is the only socket entry, plus the pty setting verified in
   phase 5. Deliverable: the seven real-tmux tests run in new workers on
   both harnesses, using only their private servers.
4. **Keep the probes as tests.** The spike's rows become real tests that run
   where a sandbox can be applied (they skip inside one, as the Codex sandbox
   tests do), so an upgrade of either harness that changes the semantics
   fails loudly.
5. **Claude Code ptys.** Ask upstream to expose `allowPty`. When it exists,
   re-run the `claude-grant` arm with it and check what else it opens: the
   runtime's rule is not scoped to the ptys a process allocated itself.
6. **Decide on E.** With A in use, list the dashboard changes that still went
   out as `Not verified:` and see whether a harness would have covered them.
   Unknowns to spike before designing it: whether `garden dashboard` can
   create its session with no client attached, what a stub agent has to
   answer for a worker row to look alive, and how much of `~/.garden` a
   throwaway `HOME` has to contain.
