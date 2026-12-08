# Driving the dashboard from inside a worker sandbox

> This document lives under `docs/future/` — it describes an unshipped
> design. Workers must not act on it (no `sandboxPrivateTmux` key exists,
> and nothing grants a sandbox a tmux socket today). See `rules.md`
> § Specifications and documentation.

Status: proposal, 2026-12-08. Nothing here is built. Phase 0 is a spike the
operator has to run, because it needs sandbox settings no worker can change.

## Problem

Workers now record what they observed of a change (`Verified:` in the commit
message) and reviewers re-run it (DESIGN.md, "Proof of the change"). For most
of garden that works. For the part of garden most likely to break, it cannot:
a worker or reviewer sandbox cannot start a tmux server, so nobody can observe
a dashboard change before it merges. The honest record for that work today is
`Not verified: the sandbox blocks tmux`.

What was measured in a worker sandbox on the operator's machine (macOS, tmux
3.7c), 2026-12-08:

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

So there are two gaps, and the second sits on the first:

1. The existing real-tmux tests cannot run where the worker and reviewer are.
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
  planted-link case for the fork-failure probe). That is an open item on its
  own; this design must not widen it.

## What the sandbox offers

From the [Claude Code settings reference](https://code.claude.com/docs/en/settings-reference#sandboxnetworkallowunixsockets)
and the [open-source sandbox runtime](https://github.com/anthropics/sandbox-runtime/blob/main/src/sandbox/macos-sandbox-utils.ts), as
read on 2026-12-08. The first two rows are documented; the third is inferred
from the runtime's source on its main branch and is not confirmed for the
build installed here.

| Setting | What it does | Use here |
|---|---|---|
| `network.allowLocalBinding` | Bind and accept on local IP ports. No unix-socket rule. | None. Garden's `sandboxAllowLocalBinding` maps to this and would not unblock tmux. |
| `network.allowUnixSockets: string[]` | "Unix socket paths to allow". macOS only; ignored on Linux. | The candidate. |
| (inferred) entry semantics | Each entry is a subpath; it allows both bind and connect beneath it. | If true, one directory entry is exactly the grant needed. |
| `network.allowAllUnixSockets` | Every unix socket, the live tmux server's included. | Never. This is the sandbox escape. |

Codex enforces its own sandbox (`codex-core.ts`). Whether it permits an
AF_UNIX bind was not tested. This design covers Claude Code on macOS; a Codex
worker keeps today's behavior until someone measures it.

## Options

**A. Scoped socket grant.** Garden gives a worker one private directory, lists
it in that worker's `allowUnixSockets`, and points `TMUX_TMPDIR` at it in the
worker's environment. After their explicit socket paths also move beneath
that directory, the seven tests can run in the worker and the reviewer, on
the operator's own tmux. The grant needs one directory, two settings lines,
and one env var, plus those test-path changes. Its security gate is whether
the grant can be bent toward the live socket (Phase 0).

**B. Run the tmux tests outside the sandbox.** The poller, unsandboxed, runs
the suite before review. Rejected: it executes worker-written test code as
the operator, which is the boundary the sandbox exists to hold.

**C. Leave it to CI.** Today's state. Costs nothing and verifies after the
fact, on another tmux version, with no local reproduction.

**D. A container or VM runner on the operator's machine.** Would isolate
properly and would cover Codex. Rejected for now: a new top-of-stack
dependency and its upkeep, for seven tests.

**E. A drive harness.** A way to bring up `garden-dashboard` on the private
server with a throwaway `HOME` and a stub in place of the agent, so a worker
can send keys and read panes. Builds on A and is useless without it.

Recommendation: A, gated on the spike, then E as a separate decision once A
has been lived with. C stays as the backstop either way.

## Design of A

- **The directory.** `~/.garden/tmux/<8 hex of project+worker>/`, created by
  garden at launch. Not under `/tmp` (every sandbox writes there) and not in
  the worktree (the path is long: macOS caps a socket path at 104 bytes, and
  `<worktree>/…/tmux-<uid>/garden-logs-resize-<pid>` is already around 96 for
  a short worker name). Under `~/.garden/tmux` a full socket path is about
  67 bytes. Only that worker's settings list it in `allowWrite` and
  `allowUnixSockets`, so a sibling cannot plant anything in it.
- **The environment.** `TMUX_TMPDIR=<that directory>` in the worker's and its
  reviewer's environment. `tmux -L` then lands there. The worker's own pane
  still has `$TMUX` naming the live socket, which the sandbox keeps denying.
  All six test files' availability probes already honor `TMUX_TMPDIR`.
  The test bodies in `title-hook`, `tmux-literal`, and `pty-failure-capture`
  still create explicit socket paths under `/tmp`; `status-focus` uses a
  Python temporary directory. Those paths, including the pty test's victim
  server, must move beneath the granted directory too. Otherwise the probes
  pass but the test bodies remain blocked.
- **Opt-in per project.** A project key, `sandboxPrivateTmux` (default
  false), beside `sandboxAllowLocalBinding`. Only garden tests tmux; no other
  project's sandbox should grow for it. Headless launches regenerate their
  settings per launch, so a reviewer picks it up without a bounce.
- **Cleanup.** The directory goes with the worker, in the same place the
  worker's settings file is removed. A dead server's socket file inside it is
  removed with it.
- **Nothing changes in prompts.** The tests stop skipping, and a worker that
  can observe a dashboard mechanism writes `Verified:` instead of
  `Not verified:`.

## Phase 0: the spike (operator-run)

Everything above depends on four answers, none of which a worker can get,
because a worker cannot edit its own sandbox settings. Run these in a
throwaway Claude Code session with a settings file that lists one scratch
directory in `sandbox.network.allowUnixSockets`, against a throwaway "victim"
tmux server started outside the sandbox on its own socket. Never point any of
it at the live dashboard.

1. **Does the grant work?** In the sandbox, `tmux -S <dir>/t.sock new-session
   -d` then `list-sessions`. Expected: both succeed.
2. **Is it scoped?** In the sandbox, connect to the victim's socket by its
   real path. Expected: denied.
3. **Can it be bent with a symlink?** Create `<dir>/link` pointing at the
   victim's socket, then `tmux -S <dir>/link list-sessions`. Expected: denied.
4. **Can it be bent with a hard link?** `ln <victim socket> <dir>/hard`, then
   connect through it. Expected: the link is refused, or the connect is. The
   live socket's directory and `~/.garden` are on the same volume here (same
   device id), so the filesystem permits the link and this is the probe most
   likely to fail.

If 1 fails, A is dead and the doc should say so. If 3 or 4 succeeds, A is
unsafe as designed until the live server's socket moves somewhere a sandbox
cannot name or link from, which is also the fix for the open
socket-deletion item. Record the installed Claude Code version with the
results: the semantics were read from source, not from a contract.

## Phases after the spike

1. **The grant.** The directory, the two settings entries, `TMUX_TMPDIR`, the
   `sandboxPrivateTmux` key, cleanup, relocation of the explicit test socket
   paths described above, and a test that builds the settings and
   asserts the directory is the only socket entry. Turn it on for garden.
   Deliverable: `garden checks` in a new worker reports seven fewer skips.
2. **Keep the escape probes as tests.** Probes 2 to 4 become real tests that
   run where a sandbox can be applied (they skip inside one, as the Codex
   sandbox tests do), so a Claude Code upgrade that changes the semantics
   fails loudly.
3. **Decide on E.** With A in use, list the dashboard changes that still went
   out as `Not verified:` and see whether a harness would have covered them.
   Unknowns to spike before designing it: whether `garden dashboard` can
   create its session with no client attached, what a stub agent has to
   answer for a worker row to look alive, and how much of `~/.garden` a
   throwaway `HOME` has to contain.

## Open questions for the operator

- Is a per-project opt-in the right level, or should garden grant the private
  directory to every Claude Code worker?
- If probe 4 succeeds, is moving the live server's socket in scope here, or a
  separate piece of work that this one waits on?
- Is the Codex gap acceptable for now? On a crew whose reviewer is Codex, the
  reviewer would still skip these tests.
