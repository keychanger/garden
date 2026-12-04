// Merge queue + finalization: handleMergePending, finalizeMerge, the
// post-merge auto-continue gate, postMerge command execution, sibling
// notification.
//
// The serial merge gate (the earliest mergePendingAt worker whose agent is not
// mid-turn proceeds) lives here. When a rebase conflict appears, control
// transfers to the resolver lifecycle in poller-resolve.ts.
import { execSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  tryGetProject, getAutoContinueConfig, setAutoContinueConfig,
  anyAnthropicMeteredProject, workerUsageGateExempt,
  SESSIONS_DIR,
} from "../config.js";
import { CONTROL_DIR } from "../paths.js";
import { atomicWriteFile } from "./atomic-write.js";
import { DASHBOARD_SESSION } from "../session.js";
import { addAlert } from "./alerts.js";
import { alertExcerpt } from "./excerpt.js";
import { dispatchDelayedAutoContinue, isAwaitingInput, isDoneSet, setDoneSentinel, workerInputBlocker } from "./continue.js";
import { dispatchDelayedGrowContinue } from "./grow-continue.js";
import { resolveGardenRunner } from "./runner.js";
import {
  abortRebase, cleanWorktree, commitExists, deleteRemoteBranch, ensureNoRebaseInProgress,
  fastForwardBase, fetchBaseBranch, forcePushBranch, getBranchHeadSha, getChangedFiles,
  getChangedFilesBetween, getCommitSummary, getHeadSubject, getWorkerBaseBranch, isAncestor, listModifiedTrackedFiles,
  mergeToBase, rebaseBranch, remoteTipSha, revertChurn, syncWorktreeToRemote,
} from "./git.js";
import { remoteBranchRef } from "./git-refs.js";
import { gitTimedOut } from "./git-exec.js";
import { discardedChangesPath } from "./headless-paths.js";
import { refreshDashboard, setupStatusBar } from "./header.js";
import { setupKeybindings } from "./hotkeys.js";
import { log } from "./log.js";
import {
  findWorkerByName, getWorkers, updateWorkerFields,
  type PrState, type WorkerEntry,
} from "./registry.js";
import { tmux, getFirstPaneId, paneRunningOnlyShell, windowExists } from "./tmux.js";
import { getHarnessCore } from "./harness/core.js";
import { readUsageSnapshot, snapshotMeters } from "./usage.js";
import { workerWindowName } from "./window-names.js";
import { scheduleDelayedPoke, isWorkerClaudeWorking } from "./poller-fifo.js";
import { transitionState } from "./poller-state.js";
import { recordMerge, recordWorkerTokens } from "./telemetry.js";
import { resolveTranscriptPath, sumTranscriptUsage } from "./conversation.js";
import { maybeDispatchHolisticReview } from "./poller-holistic-review.js";
import { killReviewWindow, resetToWorkingOnWorkerPush } from "./poller-review.js";
import { launchResolver } from "./poller-resolve.js";
import { launchCiFix } from "./poller-ci-fix.js";
import { CLEAR_HOLISTIC, FRESH_CI_FIX_CYCLE, FRESH_RESOLVE_CYCLE } from "./cycle-resets.js";
import { checkCiStatus, getGitHubRepoSlug, projectDefinesCi, type CiStatus } from "./poller-ci.js";

const AUTO_CONTINUE_DEBOUNCE_MS = 10_000;
// Last fast-forward outcome per `${project}:${base}`, so the post-merge alert
// fires only when the local base checkout *enters* an un-advanceable state (or
// switches failure modes), not on every subsequent merge while it stays broken.
// Keyed by project:base (not worker) because a stuck checkout affects every
// worker's merge — the operator wants one alert, not one each.
//
// The base checkout's last fast-forward outcome per project and base, so a
// merge alerts when the checkout enters an un-advanceable state rather than on
// every merge while it stays there. On disk because the poller execs a fresh
// process per poll (see WorkerEntry.ciNoRuns): as a module Map it was empty at
// every poll, every merge read as an entry, and only addAlert's hourly dedup
// bounded the repeats. Keyed by a hash because a branch name can hold `/`.
function ffStatePath(projectName: string, baseBranch: string): string {
  const key = createHash("sha256").update(`${projectName}\0${baseBranch}`).digest("hex").slice(0, 16);
  return path.join(CONTROL_DIR, `ff-state-${key}`);
}

function readFfState(projectName: string, baseBranch: string): string | undefined {
  try {
    return fs.readFileSync(ffStatePath(projectName, baseBranch), "utf-8").trim() || undefined;
  } catch {
    return undefined;
  }
}

// An unwritten outcome only costs one repeated alert at the next merge.
function recordFfState(projectName: string, baseBranch: string, state: string): void {
  try {
    atomicWriteFile(ffStatePath(projectName, baseBranch), state);
  } catch { /* see above */ }
}

// Test seam marking the process boundary the poller crosses between every
// poll. The CI gate holds nothing in memory (the grace stamp, the recheck
// arming and the check-run stamp are all on disk), so there is nothing to
// drop; tests still call it so two polls read as two processes.
export function __simulatePollerRestartForTest(): void {}
// Stranded threshold for the merged-state sweep. Must outlast the +6s/+16s
// delivery legs of a merge-time dispatch so the sweep never races an
// in-flight prompt with a duplicate paste.
const SWEEP_STRANDED_MS = 60_000;
// Re-check CI on a pending check-run after this long. The check-runs API
// is cheap and gh's rate limit is generous; a 60s cadence is fast enough
// that the merge doesn't feel stuck without burning quota on a tight loop.
const CI_PENDING_RECHECK_MS = 60_000;
// Stamp recording that a check-run was seen on one of this project's SHAs; its
// MTIME is the latest sighting. It lets the CI gate tell "genuinely no CI"
// (pass empty check-runs through at once) from "checks not yet materialized"
// for CI with no workflow file in the repo (a GitHub App such as Vercel), which
// projectDefinesCi cannot see: zero check-runs on a freshly force-pushed SHA —
// a reviewer `fixed` or ci-fix commit the poller pokes with delay 0 — means
// they are still spinning up, so defer, or the exact commit CI most needs to
// vet merges un-gated. It was a module Map, empty in every poll process, so it
// never gated anything. In the control tree, not SESSIONS_DIR: a worker that
// deleted it would open the gate.
function ciSeenStampPath(projectName: string): string {
  return path.join(CONTROL_DIR, `ci-seen-${projectName}`);
}
// A project that has shown no check-run for this long counts as having dropped
// that CI, so a removed GitHub App stops costing every merge the grace window.
const CI_SEEN_TTL_MS = 7 * 24 * 60 * 60_000;

function recordCiSeen(projectName: string): void {
  try {
    atomicWriteFile(ciSeenStampPath(projectName), "");
  } catch (err) {
    log.warn("poller", "ci gate: check-run stamp unwritten", {
      data: { project: projectName, error: String(err) },
    });
  }
}

function ciSeenRecently(projectName: string): boolean {
  try {
    return Date.now() - fs.statSync(ciSeenStampPath(projectName)).mtimeMs < CI_SEEN_TTL_MS;
  } catch {
    return false;
  }
}
// Check-runs materialize within ~30s of a push; 3 min is a safe ceiling past
// which we conclude a CI project's SHA genuinely has none and stop deferring.
// The grace stamp itself lives on WorkerEntry.ciNoRuns — see the note there for
// why it cannot be a module Map.
const CI_NO_RUNS_GRACE_MS = 3 * 60_000;
// A gh timeout, 5xx, rate limit or lost connection on a CI project leaves the
// SHA's result unknown too, but outages outlast run creation, so the wait is
// longer. It shares the ciNoRuns stamp, which then means "unknown since".
const CI_UNAVAILABLE_GRACE_MS = 10 * 60_000;

// Marker file recording that a 60s recheck poke is already in flight for a
// project. Its MTIME is the arming time — a poke is outstanding while the
// marker is younger than CI_PENDING_RECHECK_MS, so no content or schema is
// needed. Like the grace stamp this must outlive the poll process: as a module
// Map the dedup never fired, and every external poke arriving during a pending
// or grace stall spawned another self-perpetuating sleeper. That amplification
// is what left 43 orphaned sleep processes poking wolf's poller on 2026-07-21.
function ciRecheckMarkerPath(projectName: string): string {
  return path.join(SESSIONS_DIR, `ci-recheck-${projectName}`);
}

// Arm the single 60s CI recheck poke for a project, deduped: if one is already
// scheduled do nothing, so repeated gate defers across a stall don't stack
// sleepers. Fails open (arms the poke) when the marker can't be read or
// written — a duplicate poke is recoverable, a dropped one strands the merge.
function armCiRecheck(projectName: string): void {
  const marker = ciRecheckMarkerPath(projectName);
  try {
    if (Date.now() - fs.statSync(marker).mtimeMs < CI_PENDING_RECHECK_MS) return;
  } catch {
    // No marker yet (or unreadable) — nothing is armed, fall through and arm.
  }
  try {
    // Throwaway heartbeat — a crash that loses it costs one duplicate poke,
    // so skip the fsync (see AtomicWriteOpts.durable).
    atomicWriteFile(marker, "", { durable: false });
  } catch (err) {
    log.warn("poller", "ci gate: recheck marker unwritten; may re-poke", {
      data: { project: projectName, error: String(err) },
    });
  }
  scheduleDelayedPoke(projectName, CI_PENDING_RECHECK_MS);
}
// Failure budget before the worker is parked in `failing` instead of
// re-reviewing again. Compared against the shared `failCount` (all failure
// kinds since the last successful merge, which resets it), so in the common
// case of a pure merge-failure loop this is the merge-attempt count. A merge
// failure re-arms a full review each cycle, so an un-bounded loop (a diverged
// base, branch protection) would burn one Opus review every few seconds
// forever. A transient cause clears within a couple of retries; past this we
// stop and surface it for the operator.
const MAX_MERGE_RETRIES = 3;

export function handleMergePending(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  entry: WorkerEntry,
): boolean {
  // Serial merge gate: the earliest merge-pending worker proceeds, passing over
  // one whose agent is mid-turn. That worker defers below until its turn ends,
  // which can take hours, and waiting on it held every younger merge in the
  // project for as long. It keeps its place, so it goes first once idle.
  const projectWorkers = getWorkers(projectName);
  const olderPending = projectWorkers.filter(w =>
    w.name !== entry.name &&
    w.prState === "merge-pending" &&
    w.agentStatus !== "working" &&
    (w.mergePendingAt ?? "") < (entry.mergePendingAt ?? ""),
  );
  if (olderPending.length > 0) {
    logMergeHold(projectName, entry, olderPending);
    return false;
  }

  const wtPath = entry.worktreePath ?? projectPath;

  // The base tip the rebase below replays onto, asked of origin before the
  // fetch so that the fetch brings it in, as mergeToBase does. Not read from
  // refs/remotes/origin/<base>: that ref is in the shared git dir every worker
  // sandbox can write, and a forged base committed on top of origin's real tip
  // passes mergeToBase's fast-forward check, so the commits under it were
  // replayed beneath the reviewed ones and pushed to the base with them.
  let originBase: string | null = null;
  let originBaseError: string | undefined;
  try {
    originBase = remoteTipSha(projectPath, baseBranch);
  } catch (err) {
    originBaseError = String(err);
  }

  // Fetch latest base branch (before the CI gate and the resume check, both
  // of which read origin/<base>).
  try {
    fetchBaseBranch(wtPath, baseBranch);
  } catch (err) {
    const data = { project: projectName, error: String(err) };
    if (gitTimedOut(err)) log.warn("poller", "fetch before merge timed out", { worker: entry.name, data });
    else log.debug("poller", "fetch before merge failed", { worker: entry.name, data });
  }

  // Resume an interrupted merge. mergeToBase fast-forward-pushes the worker's
  // HEAD onto origin/<base>, so once the base push has happened the worktree
  // HEAD is contained in origin/<base>. If we observe that on entry, a prior
  // finalization pushed the merge but was interrupted before the terminal-state
  // transition — the poller can be torn down mid-finalize when a garden binary
  // rebuild restarts every project's poller (see _post-rebuild-refresh). Naively
  // re-running rebase + force-push here hits a force-with-lease "stale info"
  // rejection against the now-deleted/diverged remote branch, and the force-push
  // catch below now re-arms a full re-review of an already-merged worker and
  // fires a spurious push-failed alert (it no longer strands, but the cycle
  // is wasted). Detect it and resume finalization idempotently instead.
  const headSha = getBranchHeadSha(wtPath);
  if (headSha && isAncestor(wtPath, headSha, remoteBranchRef(baseBranch))) {
    resumeInterruptedMerge(projectName, projectPath, baseBranch, entry);
    return true;
  }

  // Do NOT touch the shared worktree while the worker's Claude is mid-turn.
  // cleanWorktree (`git checkout -- .`) and the rebase below rewrite tracked
  // files and HEAD; if the operator prompted this merge-pending worker and it is
  // editing files not yet committed, git rebase would refuse on the dirty tree
  // but cleanWorktree turns that refusal into a silent wipe of the unstaged
  // edits (there is no reflog for unstaged changes). launchResolver guards the
  // identical shared-worktree hazard. Defer past the resume check (an
  // already-pushed merge is safe to finalize regardless): the worker's Stop hook
  // re-pokes on turn end, and the watchdog backstops a lost poke since
  // merge-pending is a watched state. Logged at info: a merge held by an agent
  // whose turn never ends (a missed Stop) otherwise leaves no trace.
  //
  // Pending background tasks (WorkerEntry.backgroundTasks) deliberately do not
  // count as busy, as docs/STATUS.md "Delegated background work" specifies. A
  // run_in_background dev server or watcher can outlive every turn, so waiting
  // on them could hold this merge, and every younger one queued behind it,
  // indefinitely. What such a process writes to a tracked file fires no hook
  // and sets no review-interrupt mark, so cleanWorktree below discards it,
  // saved first as a patch that `git apply` restores.
  if (isWorkerClaudeWorking(projectName, entry.name)) {
    log.info("poller", "merge deferred: worker active in worktree", {
      worker: entry.name,
      data: { project: projectName },
    });
    return false;
  }

  // Merge only the SHA that was cleared for it. Merge-pending can last minutes
  // (CI, the serial queue), and a worker prompted in that window commits work
  // no reviewer saw; with nothing checking, it merged anyway. A review-interrupt
  // mark sends it back too: the hook sets one for a mutating tool from the
  // review's launch until this merge. That covers an edit the worker has not
  // committed, which moves no HEAD and which cleanWorktree below would
  // discard, and one made while the verdict poll was still dispatching after
  // it read the entry, whose stamp can then name the worker's own commit.
  if (entry.reviewInterruptedAt
      || (entry.mergeReadySha && headSha && headSha !== entry.mergeReadySha)) {
    resetToWorkingOnWorkerPush(projectName, wtPath, baseBranch, entry, "merge");
    return true;
  }

  // CI gate: defense-in-depth against merging a branch with red GitHub
  // Actions. Runs BEFORE the rebase/force-push so we read CI for the SHA
  // the worker actually published; the post-merge SHA on base is the same
  // commits in their rebased form, and the workers we're guarding push
  // frequently enough during their turn that CI is usually already
  // settled by the time the reviewer signs off. See poller-ci.ts.
  if (!gateCiStatus(projectName, projectPath, baseBranch, entry)) return false;

  // Clear any leftover rebase state (e.g., from a prior resolver that crashed).
  // Without this, the next `git rebase` can surface confusing errors that the
  // poller would misinterpret.
  ensureNoRebaseInProgress(wtPath);

  // Clean tooling artifacts (Claude settings, hook dirs) left by the reviewer.
  // By this point all meaningful changes are committed — anything left is noise.
  cleanWorktree(wtPath, { project: projectName, worker: entry.name });

  // Rebase onto the tip origin named above, which the fetch brought in. With
  // no such tip here, nothing local names the base that a worker could not
  // have written, so the branch goes ahead as reviewed: mergeToBase asks
  // origin again and refuses anything but a fast-forward of its tip, which
  // sends a branch the base has moved past back through review.
  const onto = originBase !== null && commitExists(wtPath, originBase) ? originBase : null;
  if (onto === null) {
    log.warn("poller", "origin base tip unknown; rebase skipped", {
      worker: entry.name,
      data: { project: projectName, originBase, error: originBaseError },
    });
  }
  const rebaseResult = onto === null ? null : rebaseBranch(wtPath, baseBranch, onto);
  if (rebaseResult?.kind === "conflict") {
    abortRebase(wtPath);
    // Direct call into poller-resolve, intentionally — not a workflow
    // dispatch. handleResolving's contract assumes the resolver is already
    // in-flight (reviewWindowName + reviewStartedAt set on the entry); only
    // launchResolver populates those. Routing through workflow.stateHandlers
    // ["resolving"] would either need a fresh-entry branch in handleResolving
    // (more state machine) or a pre-populate step here (more coupling). The
    // right extension point when a second workflow needs different conflict
    // behavior is `WorkflowDefinition.onMergeConflict?: (ctx) => boolean` —
    // see WORKFLOWS.md "Limitations and future extension points".
    return launchResolver(projectName, projectPath, baseBranch, entry);
  }
  if (rebaseResult?.kind === "error") {
    abortRebase(wtPath);
    const detail = alertExcerpt(rebaseResult.error);
    addAlert({
      level: "error",
      source: "poller",
      project: projectName,
      worker: entry.name,
      message: `Rebase failed (not a conflict) — manual intervention needed: ${detail}`,
    });
    const headSha = getBranchHeadSha(wtPath);
    transitionState(projectName, entry, "failing", {
      failCount: (entry.failCount ?? 0) + 1,
      failingReason: "code",
      failingSha: headSha ?? undefined,
      lastSeenSha: headSha ?? undefined,
      lastShaChangeAt: new Date().toISOString(),
      mergePendingAt: undefined,
    });
    refreshDashboard();
    return true;
  }

  // Force-push rebased branch
  const branchName = entry.branchName ?? entry.name;
  try {
    forcePushBranch(wtPath, branchName);
  } catch (err) {
    log.error("poller", "force-push failed in merge queue", {
      worker: entry.name,
      data: { project: projectName, error: String(err) },
    });
    // Re-arm rather than strand the worker in an unwatched `working` state (see
    // tryForcePushAfterReview): a transient failure self-heals via a fresh
    // review, a persistent one is surfaced by the deduped alert, and the 30s
    // poke floor keeps it from tight-looping.
    addAlert({
      level: "warn",
      source: "poller",
      project: projectName,
      worker: entry.name,
      message: `Force-push in the merge queue failed for '${entry.name}'; re-queuing a review to retry. ${String(err).slice(0, 200)}`,
      dedupKey: `push-failed:${projectName}:${entry.name}`,
    });
    transitionState(projectName, entry, "working", {
      pendingReviewAt: Date.now(),
      mergePendingAt: undefined,
      // Fresh cycle: reset the resolver budget and stale resolve state, matching
      // resetToWorkingOnWorkerPush / finalizeMerge. Without this, a resolver-
      // verified branch that reaches this force-push (resolveAttempts already at
      // budget) would, after re-review, hit escalateResolveBudget on the next
      // genuine conflict without ever launching a resolver.
      ...FRESH_RESOLVE_CYCLE,
    });
    refreshDashboard();
    scheduleDelayedPoke(projectName, 30_000);
    return true;
  }
  // The rebase rewrote the cleared commits, so the rebased tip is what is
  // cleared now, in case this merge has to be retried from merge-pending.
  updateWorkerFields(projectName, entry.name, { mergeReadySha: getBranchHeadSha(wtPath) ?? undefined });

  // Merge to base branch
  finalizeMerge(projectName, projectPath, baseBranch, entry);
  return true;
}

// A merge waiting behind an older one says so once per hold, naming the worker
// at the head of the queue. The head's own deferral at its CI gate (checks
// pending, the no-runs or gh grace window, a commit missing on GitHub) holds
// every younger merge for as long as it lasts, and those merges logged nothing,
// so a stalled queue showed only the head's lines. Every poll re-runs the gate,
// so the holds already logged are kept on disk: one line per hold, naming both
// workers' merge-pending stays, of which only the current head's are kept. A
// record that cannot be read or written costs a repeated line.
function logMergeHold(projectName: string, entry: WorkerEntry, older: WorkerEntry[]): void {
  const head = older.reduce((a, b) => ((b.mergePendingAt ?? "") < (a.mergePendingAt ?? "") ? b : a));
  const headStay = `${head.name}@${head.mergePendingAt ?? ""}`;
  const hold = `${entry.name}@${entry.mergePendingAt ?? ""} ${headStay}`;
  const record = path.join(CONTROL_DIR, `merge-held-${projectName}`);
  let logged: string[] = [];
  try {
    logged = fs.readFileSync(record, "utf-8").split("\n").filter(line => line.endsWith(` ${headStay}`));
  } catch {
    // Nothing logged yet.
  }
  if (logged.includes(hold)) return;
  log.info("poller", "merge held behind an older worker", {
    worker: entry.name,
    data: { project: projectName, behind: head.name },
  });
  try {
    atomicWriteFile(record, [...logged, hold].join("\n"), { durable: false });
  } catch {
    // Unrecorded: the next poll logs this hold again.
  }
}

// CI gate. Returns true when the caller should proceed with the merge,
// false when the worker should stay parked in merge-pending. On a
// confirmed CI failure this transitions the worker to `failing` and
// alerts the operator; the caller still receives false.
//
// Behaves as a no-op for projects with requireCiSuccess: false, projects
// whose origin isn't a github.com remote, environments without `gh`, and
// projects with zero check-runs on the SHA and no CI known from the repo or a
// recent check-run (nothing to gate against). On a project known to run CI,
// zero check-runs means they haven't materialized yet, so the merge defers
// within a bounded grace window (CI_NO_RUNS_GRACE_MS) before passing through;
// a transient gh failure there defers the same way (CI_UNAVAILABLE_GRACE_MS).
// The handoff explicitly called out the `gh`/non-github cases: blocking
// workers from merging just because the operator's box doesn't have `gh`
// installed would be a worse regression than the bug this fixes.
function gateCiStatus(
  projectName: string,
  projectPath: string,
  _baseBranch: string,
  entry: WorkerEntry,
): boolean {
  const project = tryGetProject(projectName);
  // Default-on: requireCiSuccess === false is the explicit opt-out.
  if (project?.requireCiSuccess === false) return true;

  const wtPath = entry.worktreePath ?? projectPath;
  const sha = getBranchHeadSha(wtPath);
  if (!sha) {
    log.warn("poller", "ci gate: no HEAD sha, skipping", { worker: entry.name, data: { project: projectName } });
    return true;
  }

  const slug = getGitHubRepoSlug(projectPath);
  if (!slug) {
    log.debug("poller", "ci gate: origin is not github, skipping", {
      worker: entry.name,
      data: { project: projectName },
    });
    return true;
  }

  const status: CiStatus = checkCiStatus(slug, sha);
  // Read only on the paths that need it: it parses the workflow files.
  const hasCi = () => projectDefinesCi(projectPath, entry.branchName ?? entry.name)
    || ciSeenRecently(projectName);

  // Learn that this project has CI the moment we observe any check-run, and
  // clear a stale no-runs grace stamp for this SHA now that runs exist.
  if (status.kind === "success" || status.kind === "failed" || status.kind === "pending"
    || status.kind === "not-started") {
    recordCiSeen(projectName);
    if (entry.ciNoRuns) {
      updateWorkerFields(projectName, entry.name, { ciNoRuns: undefined });
    }
  }

  switch (status.kind) {
    case "success":
      log.info("poller", "ci gate passed", {
        worker: entry.name,
        data: { project: projectName, sha: sha.slice(0, 7) },
      });
      return true;

    case "no-ci": {
      // On a project that has CI, zero check-runs means they haven't
      // materialized yet (we may have queried within seconds of a reviewer-fix
      // / ci-fix force-push). Defer so the freshly-amended commit is actually
      // gated — up to a grace ceiling, after which we accept there are none.
      // Projects that genuinely have no CI pass through immediately, so a
      // no-CI merge is never delayed.
      //
      // "Has CI" reads the workflow files on disk FIRST: the check-run stamp
      // alone could never be set, because setting it required observing a
      // check-run that this same race hides (see projectDefinesCi). The stamp
      // remains as an OR for CI that has no workflow file in the repo.
      if (hasCi()) {
        const waited = ciUnknownForMs(projectName, entry, sha);
        if (waited < CI_NO_RUNS_GRACE_MS) {
          log.info("poller", "ci gate: no check-runs yet, deferring", {
            worker: entry.name,
            data: { project: projectName, sha: sha.slice(0, 7), waitedMs: waited },
          });
          armCiRecheck(projectName);
          return false;
        }
        log.warn("poller", "ci gate: no check-runs after grace, passing", {
          worker: entry.name,
          data: { project: projectName, sha: sha.slice(0, 7), waitedMs: waited },
        });
        updateWorkerFields(projectName, entry.name, { ciNoRuns: undefined });
        return true;
      }
      log.debug("poller", "ci gate: no check-runs on commit, skipping", {
        worker: entry.name,
        data: { project: projectName, sha: sha.slice(0, 7) },
      });
      return true;
    }

    case "missing-commit":
      log.warn("poller", "ci gate: commit missing on GitHub, deferring merge", {
        worker: entry.name,
        data: { project: projectName, sha },
      });
      addAlert({
        level: "warn",
        source: "poller",
        project: projectName,
        worker: entry.name,
        message: `CI cannot verify ${sha.slice(0, 7)}: commit is missing on GitHub. `
          + `Push the worker branch so CI can run; merge remains blocked.`,
        dedupKey: `ci-commit-missing:${projectName}:${entry.name}:${sha}`,
      });
      armCiRecheck(projectName);
      return false;

    case "unavailable":
      // On a project with CI a transient failure leaves this SHA's result as
      // unknown as zero check-runs do, and passing it at once let any GitHub
      // API hiccup merge a red or unfinished SHA. Wait within a bound.
      if (status.transient && hasCi()) {
        const waited = ciUnknownForMs(projectName, entry, sha);
        if (waited < CI_UNAVAILABLE_GRACE_MS) {
          log.info("poller", "ci gate: gh api failed, deferring merge", {
            worker: entry.name,
            data: { project: projectName, sha: sha.slice(0, 7), reason: status.reason, waitedMs: waited },
          });
          armCiRecheck(projectName);
          return false;
        }
        updateWorkerFields(projectName, entry.name, { ciNoRuns: undefined });
      }
      // Past that window, or for a failure waiting cannot fix, don't block on
      // infrastructure problems. One alert per reason to surface the gap
      // without spamming on every poll cycle.
      log.warn("poller", "ci gate unavailable, passing through", {
        worker: entry.name,
        data: { project: projectName, reason: status.reason },
      });
      addAlert({
        level: "warn",
        source: "poller",
        project: projectName,
        worker: entry.name,
        message: `CI gate skipped (${status.reason}). Merging without GitHub Actions verification.`,
        dedupKey: `ci-gate-unavailable:${projectName}:${status.reason}`,
      });
      return true;

    case "pending": {
      log.info("poller", "ci gate: checks pending, deferring merge", {
        worker: entry.name,
        data: { project: projectName, sha: sha.slice(0, 7), pending: status.pending },
      });
      armCiRecheck(projectName);
      return false;
    }

    case "not-started":
      // Nothing ran, so there is nothing for a ci-fix agent to repair. Hold the
      // merge and re-check, as for pending checks: once the account is fixed
      // and the run is re-run, the gate sees its real result.
      log.warn("poller", "ci gate: jobs never started, deferring merge", {
        worker: entry.name,
        data: { project: projectName, sha: sha.slice(0, 7), reason: status.reason },
      });
      addAlert({
        level: "error",
        source: "poller",
        project: projectName,
        worker: entry.name,
        message: `CI never ran on ${sha.slice(0, 7)}; GitHub did not start its jobs: "${status.reason}". `
          + `The merge is held until CI runs: fix that, then re-run the workflow, `
          + `or set 'requireCiSuccess false' to merge without it.`,
        dedupKey: `ci-not-started:${projectName}`,
      });
      armCiRecheck(projectName);
      return false;

    case "failed": {
      log.error("poller", "ci gate: checks failed, dispatching ci-fix", {
        worker: entry.name,
        data: { project: projectName, sha: sha.slice(0, 7), failed: status.failed },
      });
      // Hand off to the ci-fix agent. launchCiFix logs the launch (a routine
      // lifecycle beat, no operator alert) and transitions the worker to
      // `ci-fixing`. If the budget is already exhausted (third failure on the
      // same SHA), it escalates internally to `failing` with reason "ci" and an
      // error alert — preserving the pre-self-heal terminal behavior. Returns
      // true in both cases so the caller defers the merge; only returns false
      // if launch could not proceed (worker Claude busy, prompt-build failure),
      // in which case we leave the worker in merge-pending and the next FIFO
      // event will re-try.
      launchCiFix(projectName, projectPath, _baseBranch, entry, status.failed, sha);
      return false;
    }
  }
}

// How long this SHA's CI result has been unknown, stamping the start on the
// entry the first time. The stamp is per-SHA: a stamp for a different SHA
// belongs to a superseded commit (reviewer fix, ci-fix force-push), so the new
// tip starts its own window rather than inheriting an expired one.
function ciUnknownForMs(projectName: string, entry: WorkerEntry, sha: string): number {
  let since = entry.ciNoRuns?.sha === sha ? entry.ciNoRuns.since : undefined;
  if (since === undefined) {
    since = Date.now();
    updateWorkerFields(projectName, entry.name, { ciNoRuns: { sha, since } });
  }
  return Date.now() - since;
}

function finalizeMerge(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  entry: WorkerEntry,
): void {
  const branchName = entry.branchName ?? entry.name;

  // Snapshot changed files BEFORE merge — after mergeToBase pushes, the
  // remote tracking ref advances to include our commits and the diff is empty.
  const preMergeChangedFiles = entry.worktreePath
    ? getChangedFiles(entry.worktreePath, baseBranch)
    : [];

  try {
    mergeToBase(projectPath, branchName, baseBranch, { project: projectName, worker: entry.name });
  } catch (err) {
    const failCount = (entry.failCount ?? 0) + 1;
    log.error("poller", "merge failed", {
      worker: entry.name,
      data: { project: projectName, error: String(err), attempt: failCount },
    });
    if (failCount >= MAX_MERGE_RETRIES) {
      // Persistent failure — stop re-reviewing on every cycle (each retry burns
      // a full review) and park the worker in a visible, operator-actionable
      // state. `transient-review` so `garden kick` re-queues it without
      // demanding a new commit; the alert carries the real cause.
      addAlert({
        level: "error",
        source: "poller",
        project: projectName,
        worker: entry.name,
        message: `Merge failed for worker ${entry.name}; ${failCount} consecutive failures reached the retry budget (${MAX_MERGE_RETRIES}). Not retrying automatically — check for a diverged base or branch protection; 'garden kick' retries: ${String(err).slice(0, 200)}`,
        dedupKey: `merge-failed:${projectName}:${entry.name}`,
      });
      // Pin failingSha so handleFailing keeps the worker parked (its
      // stay-parked guard requires it) instead of debouncing back to
      // `working` — the point of the escalation is to stop automatic retries
      // until the operator kicks it or pushes a new commit.
      const headSha = getBranchHeadSha(entry.worktreePath ?? projectPath);
      transitionState(projectName, entry, "failing", {
        failCount,
        failingReason: "transient-review",
        failingSha: headSha ?? undefined,
        lastSeenSha: headSha ?? undefined,
        lastShaChangeAt: new Date().toISOString(),
        mergePendingAt: undefined,
      });
      refreshDashboard();
      return;
    }
    addAlert({
      level: "warn",
      source: "poller",
      project: projectName,
      worker: entry.name,
      message: `Merge failed for worker ${entry.name} (attempt ${failCount}/${MAX_MERGE_RETRIES}); re-queuing a review to retry: ${String(err).slice(0, 200)}`,
      dedupKey: `merge-retry:${projectName}:${entry.name}`,
    });
    // Set pendingReviewAt so the worker gets re-reviewed instead of being
    // stuck in "working" with no trigger to advance; count the failure so a
    // persistent one escalates instead of looping forever.
    transitionState(projectName, entry, "working", {
      pendingReviewAt: Date.now(),
      failCount,
      mergePendingAt: undefined,
      // Fresh cycle: reset the resolver budget and stale resolve state, matching
      // the force-push re-arm paths (tryForcePushAfterReview / after-resolve).
      // Without this, a resolver-verified branch that reaches this merge failure
      // with resolveAttempts already at budget would, after re-review, hit
      // escalateResolveBudget on the next genuine conflict without ever
      // launching a resolver.
      ...FRESH_RESOLVE_CYCLE,
    });
    refreshDashboard();
    scheduleDelayedPoke(projectName, 5_000);
    return;
  }

  log.info("poller", "merged to base branch", { worker: entry.name, data: { project: projectName, baseBranch } });

  completeFinalization(projectName, projectPath, baseBranch, entry, preMergeChangedFiles, false);
}

// Resume a merge whose base push already landed but whose finalization was
// interrupted before the terminal-state transition (see the resume check in
// handleMergePending). The remote branch may already be deleted and the
// worktree is already at the merged tip, so we skip the re-merge and the
// remote worktree sync and run only the idempotent post-merge tail.
function resumeInterruptedMerge(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  entry: WorkerEntry,
): void {
  log.info("poller", "merge already on base, resuming interrupted finalization", {
    worker: entry.name,
    data: { project: projectName, baseBranch },
  });
  completeFinalization(projectName, projectPath, baseBranch, entry, [], true);
}

// The post-merge tail shared by a fresh merge and a resumed one: sync the
// worktree to the merged tip (skipped on resume — the worktree is already
// there and the remote branch may be gone), then run the project-wide
// side-effects and write the terminal state. `alreadyMerged` distinguishes
// the two callers.
function completeFinalization(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  entry: WorkerEntry,
  preMergeChangedFiles: string[],
  alreadyMerged: boolean,
): void {
  const branchName = entry.branchName ?? entry.name;
  const sentinelPresent = isDoneSet(entry.worktreePath);
  const sync: SyncOutcome = alreadyMerged
    ? { changedFiles: [], syncFailed: false }
    : syncWorktreeAfterMerge(projectName, branchName, entry, sentinelPresent);
  notifyPostMerge(projectName, projectPath, baseBranch, entry, preMergeChangedFiles);
  // Read again for the terminal state: postMerge can run for minutes, and the
  // Stop hook leaves a merging worker's state to this write, so a turn that
  // wrote the sentinel while it ran is only seen here.
  const doneNow = sentinelPresent || isDoneSet(entry.worktreePath);
  transitionToTerminal(projectName, projectPath, baseBranch, branchName, entry, doneNow, sync, preMergeChangedFiles);
  refreshDashboard();
  // Merges are serial, so the pass that merged this worker skipped any sibling
  // queued behind it. Wake the next pass now. Garden's own push used to supply
  // that wake through the worktree's pre-push poll trigger, which garden's git
  // no longer runs (git-exec.ts).
  scheduleDelayedPoke(projectName, 0);
}

// Phase 1 of finalizeMerge: bring the worker's worktree forward to the
// merged tip so the worker resumes on the post-review code, not its own
// pre-review HEAD. Runs BEFORE deleteRemoteBranch — worktrees share refs
// with the main repo, so once origin/<branch> is gone both
// `git fetch origin <branch>` and `git reset --hard origin/<branch>` fail.
// When .garden-done is set, the worker self-declared done and auto-continue
// won't fire; skip the sync entirely (the sentinel itself shows as untracked
// and would always trip the dirty check).
//
// Returns the file list to surface in the auto-continue prompt and a flag
// indicating whether the sync failed (operator-visible alert was already
// fired by this helper).
interface SyncOutcome {
  changedFiles: string[];
  syncFailed: boolean;
}
function syncWorktreeAfterMerge(
  projectName: string,
  branchName: string,
  entry: WorkerEntry,
  sentinelPresent: boolean,
): SyncOutcome {
  if (!entry.worktreePath || sentinelPresent) {
    return { changedFiles: [], syncFailed: false };
  }
  const fromSha = entry.preReviewSha;
  const sync = syncWorktreeToRemote(entry.worktreePath, branchName);
  if (sync.ok) {
    log.info("poller", "synced worktree to merged tip", {
      worker: entry.name,
      data: { project: projectName, branch: branchName },
    });
    const toSha = getBranchHeadSha(entry.worktreePath);
    if (fromSha && toSha && fromSha !== toSha) {
      return {
        changedFiles: getChangedFilesBetween(entry.worktreePath, fromSha, toSha),
        syncFailed: false,
      };
    }
    return { changedFiles: [], syncFailed: false };
  }
  // Sync failed — log + alert at the severity matching the cause. "dirty"
  // is operator-recoverable (commit/stash); other reasons are git-level
  // failures and warrant the higher level.
  const logData = { project: projectName, branch: branchName, reason: sync.reason, error: sync.error };
  const alertMessage = sync.reason === "dirty"
    ? `Could not sync worker ${entry.name} after merge: worktree has uncommitted changes. Worker resumes on stale HEAD until cleaned up.`
    : `Post-merge sync failed for worker ${entry.name} (${sync.reason}): ${(sync.error ?? "").slice(0, 200)}`;
  if (sync.reason === "dirty") {
    log.warn("poller", "post-merge worktree sync failed", { worker: entry.name, data: logData });
    addAlert({ level: "warn", source: "poller", project: projectName, worker: entry.name, message: alertMessage });
  } else {
    log.error("poller", "post-merge worktree sync failed", { worker: entry.name, data: logData });
    addAlert({ level: "error", source: "poller", project: projectName, worker: entry.name, message: alertMessage });
  }
  return { changedFiles: [], syncFailed: true };
}

// Phase 2 of finalizeMerge: side-effects against the project as a whole —
// delete the remote branch, advance the local base ref to the merged tip
// (moving the working tree too when the base is the checked-out branch),
// notify any siblings whose branches overlap, run postMerge if configured
// (only when the working tree advanced), and alert on a genuine anomaly
// (diverged / checked-out-elsewhere / stuck — a clean off-base ref advance
// is silent).
function notifyPostMerge(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  entry: WorkerEntry,
  preMergeChangedFiles: string[],
): void {
  const branchName = entry.branchName ?? entry.name;
  deleteRemoteBranch(projectPath, branchName, { project: projectName, worker: entry.name });

  // mergeToBase only pushes to the remote via refspec — it never touches
  // the local checkout. Update the main checkout so postMerge (e.g.
  // `npm run build`) runs against the newly merged code, not stale files.
  const ffResult = fastForwardBase(projectPath, baseBranch, { project: projectName, worker: entry.name });

  notifySiblingWorkers(projectName, projectPath, baseBranch, entry, preMergeChangedFiles);

  // Alert only when the checkout *enters* an un-advanceable state (or switches
  // failure modes). A diverged/dirty checkout stays that way, so re-alerting on
  // every merge cycle is noise — origin already has the work; the operator
  // reconciles once. Recovery resets the memory so the next break re-alerts.
  const prevFfState = readFfState(projectName, baseBranch);
  const currFfState = ffResult.ok ? "ok" : ffResult.reason;
  if (currFfState !== prevFfState) recordFfState(projectName, baseBranch, currFfState);

  if (ffResult.ok) {
    // Run postMerge only when the working tree itself advanced. An off-base
    // ref advance (advanced: "ref") left the working tree on a different
    // branch — building it would build the wrong branch, so skip postMerge.
    // No alert either: parking the checkout off the worker's base while the
    // ref trails origin is the deliberate many-base workflow, not drift.
    if (ffResult.advanced === "worktree") runPostMerge(projectName, projectPath);
    return;
  }
  if (currFfState === prevFfState) return;

  // The remote merge already landed; only the local base checkout lagged, and
  // the benign cases (off-base ref trailed origin; redundant local commit
  // auto-healed) returned ok above. What remains are states the operator should
  // know about — all framed as "merge succeeded, local checkout needs a hand":
  //   - diverged: local base has its own commits not on origin (warn).
  //   - checked-out-elsewhere: base is live in another worktree (warn).
  //   - dirty: uncommitted local changes collide with the merge (warn).
  //   - stuck: a fetch failure or wedged checkout (error — infra, not workflow).
  const postMergeNote = tryGetProject(projectName)?.postMerge
    ? " postMerge was skipped."
    : "";
  let level: "warn" | "error";
  let message: string;
  if (ffResult.reason === "diverged") {
    level = "warn";
    message = `Worker ${entry.name} merged to origin/${baseBranch}, but the local ${baseBranch} ref at ${projectPath} has diverged from origin (${ffResult.ahead} ahead, ${ffResult.behind} behind) and was left untouched. origin/${baseBranch} holds the merged work; reconcile the local ref by hand (rebase or reset it onto origin/${baseBranch} once you've confirmed the ${ffResult.ahead} local-only commit(s) are safe to drop).${postMergeNote}`;
  } else if (ffResult.reason === "checked-out-elsewhere") {
    level = "warn";
    const where = ffResult.checkedOutAt ? ` (${ffResult.checkedOutAt})` : "";
    message = `Worker ${entry.name} merged to origin/${baseBranch}, but ${baseBranch} is checked out in another worktree${where}, so its local ref was left untouched. Run \`git pull --ff-only\` in that worktree to pick up the merged work.${postMergeNote}`;
  } else if (ffResult.reason === "dirty") {
    level = "warn";
    // Name the drift. "has uncommitted changes" reads as a one-merge blip; the
    // failure this guards against is a checkout stalled for dozens of merges
    // while every merge still reports success, so the count is the signal.
    const drift = ffResult.behind > 0
      ? ` It is now ${ffResult.behind} commit${ffResult.behind === 1 ? "" : "s"} behind origin/${baseBranch}`
        + (tryGetProject(projectName)?.postMerge ? `, so anything built from it is that stale` : "")
        + "."
      : "";
    message = `Worker ${entry.name} merged to origin/${baseBranch}, but the local ${baseBranch} checkout at ${projectPath} has uncommitted changes, so it was left untouched.${drift} origin/${baseBranch} holds the merged work; commit, stash, or discard the local changes to let it fast-forward.${postMergeNote}`;
  } else {
    level = "error";
    message = `Worker ${entry.name} merged to origin/${baseBranch}, but the local ${baseBranch} checkout at ${projectPath} could not be advanced (fetch failed or the checkout is wedged).${postMergeNote} origin/${baseBranch} holds the merged work; resolve the checkout so it stays current.`;
  }
  (level === "error" ? log.error : log.warn)("poller", "local base ref not advanced after merge", {
    worker: entry.name,
    data: { project: projectName, projectPath, baseBranch, reason: ffResult.reason },
  });
  addAlert({
    level,
    source: "poller",
    project: projectName,
    worker: entry.name,
    message,
    // Entry-gated above, so this only fires on a state change. Key on reason as
    // a second guard so a transition between failure modes is never suppressed.
    dedupKey: `ff-fail:${ffResult.reason}:${projectName}:${baseBranch}`,
  });
}

// Phase 3 of finalizeMerge: write the terminal prState (`done` when the
// worker self-declared finished via .garden-done, else `merged`) plus the
// per-merge field reset, handle the worker-already-working race, and
// dispatch the post-merge auto-continue prompt.
function transitionToTerminal(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  branchName: string,
  entry: WorkerEntry,
  sentinelPresent: boolean,
  sync: SyncOutcome,
  preMergeChangedFiles: string[],
): void {
  // A holistic final-review FIX merge (the interposed whole-task review pushed a
  // cross-phase fix, poller-holistic-review.ts): it always finalizes straight to
  // `done` — the worker had already reached done and this fix is the last thing
  // gating it. It also skips the auto-continue and re-dispatch below, and bumps
  // the high-water guard so the review never re-fires.
  const holisticFinal = entry.holisticFinalActive === true;

  // Per STATUS.md invariant 4: pick `done` when the worker wrote .garden-done
  // before its final push (skip the transient `merged` beat and go straight
  // to the operator-actionable cleanup signal). Otherwise set `merged` —
  // auto-continue clears it on the next prompt.
  const terminalState: PrState = (sentinelPresent || holisticFinal) ? "done" : "merged";
  // Holistic-review bookkeeping (folded into the same terminal write so it is
  // atomic with the prState change). mergeCount counts every completed merge
  // — both `merged` (intermediate phase) and `done` (final) outcomes; the
  // grow direct-done path bypasses this function and so never increments.
  // holisticTouchedFiles accumulates the union of each cycle's pre-merge diff
  // so a later whole-task review can scope to files this worker touched.
  const mergeCount = (entry.mergeCount ?? 0) + 1;
  const holisticTouchedFiles = [
    ...new Set([...(entry.holisticTouchedFiles ?? []), ...preMergeChangedFiles]),
  ];
  transitionState(projectName, entry, terminalState, {
    mergedAt: new Date().toISOString(),
    failCount: 0,
    mergePendingAt: undefined,
    reviewWindowName: undefined,
    reviewStartedAt: undefined,
    lastReviewBody: undefined,
    ...FRESH_RESOLVE_CYCLE,
    // The ci-fix per-merge-cycle budget must reset on a successful merge, same
    // as resolveAttempts above — registry.ts documents ciFixAttempts as
    // "resets on worker push or successful merge", but the successful-merge half
    // was never implemented, so a multi-phase worker accumulated attempts across
    // cycles until launchCiFix refused with a spurious "exhausted" alert.
    ...FRESH_CI_FIX_CYCLE,
    preReviewSha: undefined,
    mergeCount,
    holisticTouchedFiles,
    // A holistic fix merge finalizes the whole-task review: clear the markers
    // and advance the guard past this mergeCount so it never re-fires. Suppress
    // the auto-continue payload — a done holistic pass never continues.
    ...(holisticFinal
      ? {
          ...CLEAR_HOLISTIC,
          holisticReviewedThroughMergeCount: mergeCount,
        }
      : {
          pendingContinueChangedFiles: sync.changedFiles.length ? sync.changedFiles : undefined,
          pendingContinueSyncFailed: sync.syncFailed ? true : undefined,
        }),
  });

  // Ledger the completed merge with the counts the pure `state` event (emitted
  // by the transitionState above) can't carry: the cumulative merge ordinal and
  // this cycle's changed-file count. The terminal move thus appears twice — as a
  // `state` line (the machine trace) and a `merge` line (the enrichment) — which
  // analysis distinguishes by event type.
  recordMerge(
    projectName, entry.name, entry.createdAt, entry.workflow ?? "default",
    terminalState, mergeCount, preMergeChangedFiles.length,
  );

  // Ledger the worker's cumulative token cost at this merge (best-effort — the
  // sum is null when the transcript can't be read, and never blocks the merge
  // above). Cumulative because the transcript is one growing session across a
  // default worker's phases; analysis diffs consecutive samples per workerId for
  // per-cycle cost. This is the worker-model/provider cost axis (the review
  // family is always Opus, so its cost is not the variable under study).
  const usage = sumTranscriptUsage(resolveTranscriptPath(entry));
  if (usage) {
    recordWorkerTokens(projectName, entry.name, entry.createdAt, entry.workflow ?? "default", {
      ...usage,
      mergeCount,
    });
  }

  // STATUS.md invariant 4 race: a prompt hook that landed mid-merge can't
  // clear an active pipeline prState (which `merged`/`done` is at the moment
  // of write). If the worker is mid-turn again — working, or blocked on a
  // question it asked (`asking`, which passes the pre-merge guard and whose
  // answer resumes the turn via PostToolUse, an event that cannot clear a
  // terminal prState) — clear the stale terminal state immediately so the
  // renderer doesn't show a phantom merge, or a phantom `done` over a live
  // turn. The row falls back to agentStatus, so an asking worker keeps its
  // blocked-on-you signal; if the turn ends still finished, the untouched
  // .garden-done sentinel re-trips `done` on that Stop.
  const fresh = findWorkerByName(projectName, entry.name);
  if (fresh?.agentStatus === "working" || fresh?.agentStatus === "asking") {
    log.info("poller", "worker active again, clearing merge state", {
      worker: entry.name,
      data: { project: projectName, clearedFrom: terminalState, agentStatus: fresh.agentStatus },
    });
    // Decided on the read taken after the terminal write, so the move is
    // expected from the terminal state, not from merge-pending.
    transitionState(projectName, fresh, "working", {
      mergedAt: undefined,
      lastSeenSha: undefined,
    });
  }

  // A holistic final-review fix merge finalizes the whole-task review itself:
  // it never auto-continues (the worker is done) and never re-dispatches (the
  // guard was just advanced past this mergeCount). Skip both.
  if (holisticFinal) {
    log.info("poller", "holistic review fix merged; worker done", {
      worker: entry.name, data: { project: projectName, mergeCount },
    });
    return;
  }

  maybeAutoContinue(projectName, branchName, fresh ?? entry);

  // Merge-driven holistic trigger site: a worker that wrote .garden-done before
  // its final push lands `done` here (the sentinel-on-last-phase shape, e.g.
  // brown-blunt-flock). Re-read post-maybeAutoContinue — if the worker resumed
  // (settled back to working), it is mid-task and not a completion. The gate
  // (>=2 merges, default workflow) and the high-water guard live inside the
  // dispatcher. The trail-off shape (no final merge) is handled by handleDone.
  const settled = findWorkerByName(projectName, entry.name) ?? fresh ?? entry;
  if (settled.prState === "done") {
    maybeDispatchHolisticReview(projectName, projectPath, baseBranch, settled, "transitionToTerminal");
  }
}

// Merged-state handler (shared by every workflow). Two legs:
//
// 1. Recovery: if commits appear before UserPromptSubmit clears the
//    transient `merged`, treat that as a new work cycle and resume.
// 2. Gate-reopen sweep: maybeAutoContinue is one-shot at merge time, so a
//    worker whose continue prompt was blocked by the global gate (or whose
//    paste never landed) parks in `merged` with no replay. Re-running the
//    same decision on every poke delivers the stranded prompt on the first
//    poke after the gate reopens. The sweep trigger widens the idempotency
//    window to SWEEP_STRANDED_MS so it never double-dispatches against a
//    merge-time delivery still in flight, and skips exited workers (no
//    live Claude pane to paste into).
export function handleMerged(
  projectName: string,
  _projectPath: string,
  baseBranch: string,
  entry: WorkerEntry,
): boolean {
  const wtPath = entry.worktreePath;
  if (!wtPath) return false;

  const commitSummary = getCommitSummary(wtPath, baseBranch);
  if (commitSummary) {
    log.info("poller", "new commits after merge, resuming", {
      worker: entry.name,
      data: { project: projectName },
    });
    transitionState(projectName, entry, "working", {
      mergedAt: undefined,
      lastSeenSha: undefined,
    });
    refreshDashboard();
    return true;
  }

  return maybeAutoContinue(projectName, entry.branchName ?? entry.name, entry, "sweep");
}

// After a clean merge, send the worker a "please proceed" prompt so multi-phase
// work continues without manual intervention. The worker opts out by writing
// the .garden-done sentinel (see continue.ts donePath); pause writes that gate
// and resume clears it or the human-input gate. Skips when the worker is already
// mid-turn or when the same merge event would re-fire within the trigger's
// idempotency window.
//
// trigger "merge" is the one-shot call from finalizeMerge; trigger "sweep"
// is handleMerged replaying the decision on every poke for a worker still
// parked in `merged`.
function maybeAutoContinue(
  projectName: string,
  branchName: string,
  entry: WorkerEntry,
  trigger: "merge" | "sweep" = "merge",
): boolean {
  const perWorkerReason = autoContinueSkipReason(entry, trigger);
  if (perWorkerReason) {
    log.debug("poller", "auto-continue skipped", {
      worker: entry.name,
      data: { project: projectName, reason: perWorkerReason, trigger },
    });
    return false;
  }
  const gateReason = autoContinueGateReason(projectName, entry.provider, entry.harness);
  if (gateReason) {
    logGateBlock(projectName, entry.name, gateReason, trigger);
    return false;
  }
  forgetGateBlock(projectName, entry.name);
  // Grow budget check: if iter K just completed and K >= max, the loop is
  // done — budget exhaustion lands on `done`, not `failing`, because grow
  // has no convergence target to fail against. Write the sentinel so any
  // replayed merge event also recognizes done, transition merged → done,
  // skip the respawn dispatch.
  if (entry.workflow === "grow") {
    const iter = entry.grow?.iteration ?? 0;
    const max = entry.grow?.maxIterations ?? 5;
    if (iter >= max) {
      setDoneSentinel(entry.worktreePath);
      transitionState(projectName, entry, "done", {});
      log.info("poller", "grow loop completed at iteration budget", {
        worker: entry.name,
        data: { project: projectName, iterations: iter, max },
      });
      return true;
    }
  }
  // Sweep only: a draft or menu in the box means the operator is driving this
  // worker by hand. A dispatch would only find it too and start its own
  // 3-minute re-arm chain (rearmContinueIfDrafting), one more chain per poke
  // for as long as the draft sits there. The next poke after it clears
  // dispatches; the merge-time dispatch keeps its single chain.
  if (trigger === "sweep") {
    const blocker = workerInputBlocker(projectName, entry.name, entry);
    if (blocker) {
      log.debug("poller", "auto-continue skipped", {
        worker: entry.name,
        data: { project: projectName, reason: blocker, trigger },
      });
      return false;
    }
  }
  updateWorkerFields(projectName, entry.name, { lastAutoContinueAt: Date.now() });
  log.info("poller", "auto-continued worker after merge", {
    worker: entry.name,
    data: {
      project: projectName,
      branch: branchName,
      workflow: entry.workflow ?? "default",
      trigger,
    },
  });
  // Grow loops reset to a fresh Claude session every iteration (per-iteration
  // context reset). Default workers send into the live session.
  if (entry.workflow === "grow") {
    dispatchDelayedGrowContinue(resolveGardenRunner(), projectName, entry.name);
  } else {
    dispatchDelayedAutoContinue(resolveGardenRunner(), projectName, entry.name);
  }
  return true;
}

// The "blocked by global gate" info line, once per worker per hour (addAlert's
// dedup window) rather than once per poke: the sweep replays maybeAutoContinue
// on every poke for each stranded worker. A worker whose gate opens again
// leaves the record, so its next strand logs at once. The record is on disk
// because each poll is a fresh process; as a module Map it was empty at every
// poke, and the line logged once per poke after all. It holds one
// `<worker> <epoch ms>` line per worker logged within the window, and older
// lines fall away at the next write. No lock, as with the merge-hold record: a
// project's polls run one at a time, and a record that cannot be read or
// written only repeats this line or holds it back for the rest of the hour.
const GATE_BLOCK_LOG_WINDOW_MS = 60 * 60 * 1000;

function gateBlockRecordPath(projectName: string): string {
  return path.join(CONTROL_DIR, `gate-blocked-${projectName}`);
}

// When each worker's line was logged, for the lines still inside the window.
function readGateBlockRecord(projectName: string, now: number): Map<string, number> {
  const logged = new Map<string, number>();
  let text = "";
  try {
    text = fs.readFileSync(gateBlockRecordPath(projectName), "utf-8");
  } catch {
    // Nothing logged yet.
  }
  for (const line of text.split("\n")) {
    const space = line.lastIndexOf(" ");
    const at = Number(line.slice(space + 1));
    const age = now - at;
    if (space > 0 && age >= 0 && age < GATE_BLOCK_LOG_WINDOW_MS) logged.set(line.slice(0, space), at);
  }
  return logged;
}

function writeGateBlockRecord(projectName: string, logged: Map<string, number>): void {
  const record = gateBlockRecordPath(projectName);
  try {
    if (logged.size === 0) fs.rmSync(record, { force: true });
    else atomicWriteFile(record, [...logged].map(([worker, at]) => `${worker} ${at}`).join("\n"), { durable: false });
  } catch {
    // A repeated or held-back line at worst (see above).
  }
}

function logGateBlock(projectName: string, workerName: string, reason: string, trigger: "merge" | "sweep"): void {
  const now = Date.now();
  const logged = readGateBlockRecord(projectName, now);
  if (logged.has(workerName)) return;
  log.info("poller", "auto-continue blocked by global gate", {
    worker: workerName,
    data: { project: projectName, reason, trigger },
  });
  logged.set(workerName, now);
  writeGateBlockRecord(projectName, logged);
}

function forgetGateBlock(projectName: string, workerName: string): void {
  const logged = readGateBlockRecord(projectName, Date.now());
  if (logged.delete(workerName)) writeGateBlockRecord(projectName, logged);
}

function autoContinueSkipReason(
  entry: WorkerEntry,
  trigger: "merge" | "sweep",
): string | null {
  if (isDoneSet(entry.worktreePath)) return "done-sentinel";
  // Mid-task worker paused at a human gate (designer / garden blocked): resume
  // is the operator's next prompt, not an auto-continue paste.
  if (isAwaitingInput(entry.worktreePath)) return "awaiting-input";
  if (entry.agentStatus === "working" || entry.agentStatus === "asking") {
    return `claude-${entry.agentStatus}`;
  }
  // Sweep-only: a dead pane has no Claude to paste into — reviving an
  // exited worker is bounce territory, not the sweep's.
  if (trigger === "sweep" && entry.agentStatus === "exited") {
    return "claude-exited";
  }
  const window = trigger === "sweep" ? SWEEP_STRANDED_MS : AUTO_CONTINUE_DEBOUNCE_MS;
  if (entry.lastAutoContinueAt
      && Date.now() - entry.lastAutoContinueAt < window) {
    return "idempotency-window";
  }
  return null;
}

// Global auto-continue gate. Mutates config when it auto-resumes after a
// usage-window reset or auto-disables after a threshold cross. Returns null
// when auto-continue is allowed to proceed; otherwise a short reason tag.
//
// The usage-triggered closures are per worker token pool: a worker that draws
// tokens from a pool the default account's meters do not describe (a Codex
// harness, its own or its project's provider, a non-default claudeProfile —
// workerUsageGateExempt) is not held by `usage-paused`, and its calls never
// evaluate the meters (no read, no trip side effect — the threshold trip
// fires from the next metered worker's check, where it describes tokens that
// worker actually consumes). An explicit `garden auto off` (enabled=false
// with no pausedUntil) still blocks every worker: that closure is operator
// intent, not a meter reading. Callers that have no project context omit the
// arguments and get the strict gate.
export function autoContinueGateReason(
  projectName?: string,
  workerProvider?: string,
  workerHarness?: string,
): string | null {
  let cfg = getAutoContinueConfig();

  if (!cfg.enabled && cfg.pausedUntil && cfg.resumeAfterReset) {
    const resetMs = Date.parse(cfg.pausedUntil);
    if (Number.isFinite(resetMs) && Date.now() >= resetMs) {
      cfg = setAutoContinueConfig({
        enabled: true,
        pausedUntil: undefined,
        pausedReason: undefined,
      });
      log.info("poller", "auto-continue re-enabled after usage window reset", {});
    }
  }

  let usageExempt = false;
  try {
    usageExempt = workerUsageGateExempt(projectName, { provider: workerProvider, harness: workerHarness });
  } catch { /* config unavailable: keep gate */ }

  if (!cfg.enabled) {
    if (!cfg.pausedUntil) return "globally-disabled";
    return usageExempt ? null : "usage-paused";
  }

  if (usageExempt || !cfg.usageAutoClose) return null;

  const tripped = checkUsageThreshold(cfg.usageThreshold);
  if (tripped) {
    setAutoContinueConfig({
      enabled: false,
      pausedUntil: tripped.pausedUntil,
      pausedReason: tripped.reason,
    });
    addAlert({
      level: "warn",
      source: "usage",
      project: "garden",
      message: `Auto-continue disabled: ${tripped.reason}. Run 'garden auto on' to re-enable.`,
    });
    log.warn("poller", "auto-continue auto-disabled by usage threshold", {
      data: { reason: tripped.reason, pausedUntil: tripped.pausedUntil },
    });
    return "usage-threshold";
  }

  return null;
}

// Model-scoped meters are intentionally excluded — the operator runs Opus, so
// a model-scoped weekly quota (e.g. Fable) is unused. When multiple meters
// trip, pause until the latest reset so we don't re-enable into a still-
// tripped meter.
export function checkUsageThreshold(threshold: number): { pausedUntil: string; reason: string } | null {
  // Provider-only fleet: the Anthropic snapshot is no longer refreshed
  // (Phase 1 gating), so whatever is on disk is stale by construction —
  // a gate decision based on it would pause/resume against meters that
  // describe nothing the fleet uses.
  try { if (!anyAnthropicMeteredProject()) return null; } catch { /* config unavailable: keep gate */ }
  const snap = readUsageSnapshot();
  const now = Date.now();
  const candidates = snapshotMeters(snap).filter(m => m.key !== "scoped");
  // Skip a meter whose window has already reset (resets_at in the past): the
  // snapshot predates the reset and still shows the old window's exhaustion.
  // Tripping on it sets pausedUntil to a past instant, so a resumeAfterReset
  // gate immediately re-enables (now >= pausedUntil) and re-trips on the same
  // stale reading — a flip-flop that re-fires the alert every poll until the
  // usage poller's next fetch (up to ~10 min later) lands the fresh window.
  // Wait for that fresh reading instead. Unparseable resets_at is kept so a
  // malformed-but-high snapshot still pauses.
  const fresh = candidates.filter(m => {
    const resetMs = Date.parse(m.resetsAt);
    return !Number.isFinite(resetMs) || resetMs > now;
  });
  const tripped = fresh.filter(c => c.pct >= threshold);
  if (tripped.length === 0) return null;
  const latest = tripped.reduce((a, b) =>
    Date.parse(a.resetsAt) > Date.parse(b.resetsAt) ? a : b);
  const reason = tripped.map(c => `${c.label} at ${Math.round(c.pct)}%`).join(", ");
  return { pausedUntil: latest.resetsAt, reason };
}

function runPostMerge(projectName: string, projectPath: string): void {
  const project = tryGetProject(projectName);
  if (!project?.postMerge) return;

  const commit = getBranchHeadSha(projectPath)?.slice(0, 7) ?? "unknown";

  // Snapshot what the operator already had modified, so the churn revert below
  // can tell their edits from the hook's. See revertPostMergeChurn.
  const dirtyBefore = new Set(listModifiedTrackedFiles(projectPath));

  try {
    execSync(project.postMerge, {
      cwd: projectPath,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
    });
    if (projectName === "garden") {
      log.info("poller", "garden rebuilt", { data: { project: projectName, commit } });
    } else {
      log.info("poller", "postMerge completed", { data: { project: projectName, commit } });
    }
    // Detached handoff via the rebuilt binary — this process still has pre-rebuild code in memory
    if (projectName === "garden") {
      try {
        const gr = resolveGardenRunner();
        setupKeybindings(gr);
        setupStatusBar(gr);
        spawn("sh", ["-c", `${gr} dashboard _post-rebuild-refresh 2>/dev/null`], {
          detached: true,
          stdio: "ignore",
        }).unref();
      } catch { /* dashboard may not be running */ }
    }
  } catch (err) {
    const message = projectName === "garden"
      ? `Garden rebuild failed at commit ${commit}: ${String(err).slice(0, 200)}`
      : `postMerge failed at commit ${commit}: ${String(err).slice(0, 200)}`;
    log.error("poller", "postMerge failed", {
      data: { project: projectName, commit, error: String(err) },
    });
    addAlert({
      level: "error",
      source: "poller",
      project: projectName,
      message,
      // Stable key — message embeds the commit SHA, which would defeat the
      // default truncation if every retry landed on a new commit. With this
      // key, repeating postMerge failures collapse to one alert per project
      // per dedup window.
      dedupKey: `postMerge-failed:${projectName}`,
    });
  } finally {
    revertPostMergeChurn(projectName, projectPath, dirtyBefore);
  }
}

// Undo working-tree churn the postMerge hook itself created.
//
// This closes a self-sustaining trap. postMerge runs in the operator's base
// checkout, and the common hook (`npm install && npm run build`) rewrites
// package-lock.json as a side effect, leaving the checkout dirty. It sits
// harmlessly until some merged commit also touches that file — `merge --ff-only`
// tolerates a dirty file the merge does not touch, and refuses only on a
// collision. A dependency bump supplies one soon enough. From then on the
// refusal makes fastForwardBase return `dirty`, which skips postMerge, which
// means nothing ever cleans the file: the checkout and the binary built from it
// freeze permanently. Observed in the field at 14 merges of drift, the whole
// fleet on a stale `garden`, every merge still reporting success.
//
// Garden made the mess, so garden cleans it: revert only tracked files that
// were clean before the hook ran. Anything the operator had already modified is
// in `dirtyBefore` and is left strictly alone, as are untracked and staged
// changes. The refusal in fastForwardBase stays exactly as it is — protecting
// real operator edits is correct; the bug was garden manufacturing fake ones.
//
// Runs in a `finally`: a hook that fails partway can dirty the tree just as
// easily as one that succeeds, and that failure must not also wedge the merge.
//
// Note this means postMerge cannot be used to leave generated files sitting in
// the checkout. That was never durable anyway (garden does not commit them),
// and it is exactly what breaks the next merge — generated artifacts that
// matter belong in a worker's commit.
function revertPostMergeChurn(
  projectName: string,
  projectPath: string,
  dirtyBefore: ReadonlySet<string>,
): void {
  try {
    const patch = discardedChangesPath(projectName);
    const reverted = revertChurn(projectPath, dirtyBefore, patch);
    if (reverted.length === 0) return;
    log.info("poller", "reverted postMerge working-tree churn", {
      data: {
        project: projectName,
        files: reverted.length,
        paths: reverted.slice(0, 5).join(", "),
        patch,
      },
    });
  } catch (err) {
    // Never let cleanup mask the hook's own outcome.
    log.warn("poller", "could not revert postMerge churn", {
      data: { project: projectName, error: String(err) },
    });
  }
}

function notifySiblingWorkers(
  projectName: string,
  projectPath: string,
  baseBranch: string,
  mergedEntry: WorkerEntry,
  mergedFiles: string[],
): void {
  if (!mergedEntry.worktreePath) return;
  if (mergedFiles.length === 0) return;

  // Read after the merge, so `origin/<base>..HEAD` is already empty; HEAD is
  // still the newest commit that merged.
  const title = getHeadSubject(mergedEntry.worktreePath) || `worker ${mergedEntry.name}`;
  // pushed is no longer a state in the new model — workers go straight from
  // working to reviewing via the Stop hook poke. The siblings to notify are
  // those whose code is still in flight, and only those merging into the same
  // base: for any other, the base's own divergence reads as overlap, and
  // "rebase onto <base>" would carry that history into the wrong branch.
  const siblings = getWorkers(projectName).filter(
    w => w.name !== mergedEntry.name &&
      (!w.prState || w.prState === "working" || w.prState === "failing") &&
      getWorkerBaseBranch(w, projectPath) === baseBranch,
  );

  const mergedSet = new Set(mergedFiles);

  for (const sibling of siblings) {
    if (!sibling.worktreePath) continue;
    const siblingFiles = getChangedFiles(sibling.worktreePath, baseBranch);
    const overlap = siblingFiles.filter(f => mergedSet.has(f));
    if (overlap.length === 0) continue;

    const fileList = overlap.join(", ");
    const message = [
      `[garden] Worker \`${mergedEntry.name}\` just merged into ${baseBranch}: ${title}`,
      `It changed files that overlap with your branch: ${fileList}`,
      `Rebase onto ${baseBranch}, review how these changes interact with your work, and make sure you are not reverting their fix. Push when ready.`,
    ].join("\n");

    const windowName = workerWindowName(projectName, sibling.name);
    if (!windowExists(windowName)) continue;

    const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
    if (!paneId) continue;

    // Liveness from the registry (agentStatus is hook-driven). A sibling
    // marked exited is dead — skip.
    if (sibling.agentStatus === "exited") {
      log.info("poller", "skipping dead sibling", {
        worker: sibling.name,
        data: { project: projectName, mergedWorker: mergedEntry.name },
      });
      continue;
    }

    // A launch wrapper that recorded no exit (one older than the exit record,
    // or whose record failed) leaves agentStatus reading idle while the pane is
    // the operator's unsandboxed shell. The paste would run there as commands, and
    // the notice quotes a commit subject and file names workers wrote.
    // continueWorker skips the same pane for the same reason.
    if (paneRunningOnlyShell(paneId)) {
      log.info("poller", "skipped sibling merge notice: pane is a bare shell", {
        worker: sibling.name,
        data: { project: projectName, mergedWorker: mergedEntry.name },
      });
      continue;
    }

    // Sentinel-set sibling self-declared done. prState may not yet reflect
    // that (the worker wrote .garden-done but neither finalizeMerge nor the
    // Stop hook has transitioned them to `done` yet — see STATUS.md
    // invariant 4 paths into `done`). Notifying here just burns tokens.
    if (isDoneSet(sibling.worktreePath)) {
      log.info("poller", "skipping done sibling (sentinel set)", {
        worker: sibling.name,
        data: { project: projectName, mergedWorker: mergedEntry.name },
      });
      continue;
    }

    // The paste lands as a prompt with Enter, so it must not reach a pane
    // that is waiting on the operator: a menu or permission dialog (Enter
    // confirms the highlighted option), a hold, a `garden blocked` question
    // (the prompt clears it as if answered), or a half-typed draft.
    const busy = sibling.agentStatus === "asking" ? "asking"
      : sibling.agentStatus === "paused" ? "held"
      : isAwaitingInput(sibling.worktreePath) ? "blocked on the operator"
      : workerInputBlocker(projectName, sibling.name);
    if (busy) {
      log.info("poller", "skipped sibling merge notice: pane waiting on operator", {
        worker: sibling.name,
        data: { project: projectName, mergedWorker: mergedEntry.name, reason: busy },
      });
      continue;
    }

    // Delivery dialect belongs to the sibling's harness (TUI paste
    // semantics differ per agent CLI).
    getHarnessCore(sibling.harness).deliverPrompt(paneId, message);
    log.info("poller", "notified sibling of merge overlap", {
      worker: sibling.name,
      data: { project: projectName, mergedWorker: mergedEntry.name, overlapFiles: overlap },
    });
  }
}
