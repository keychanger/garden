import { describe, it, expect, vi, beforeEach } from "vitest";
import { execSync, execFileSync, spawn } from "node:child_process";
import { claudeCodeAdapter, installHeadlessSettings } from "../src/dashboard/harness/claude-code.js";

vi.mock("../src/dashboard/harness/claude-code.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../src/dashboard/harness/claude-code.js")>();
  return {
    ...actual,
    installHeadlessSettings: vi.fn(),
    claudeCodeAdapter: { ...actual.claudeCodeAdapter, installRuntimeConfig: vi.fn() },
  };
});

vi.mock("node:child_process", () => ({
  execSync: vi.fn(() => ""),
  execFileSync: vi.fn(() => ""),
  spawnSync: vi.fn(() => ({ status: 0, stdout: "Looks good.\nCLEAN", stderr: "" })),
  spawn: vi.fn(() => ({ unref: vi.fn() })),
}));

// Written-file mtimes, keyed by path. The CI recheck-poke dedup marker is a
// real file whose MTIME is the arming time, so a stat that reports no mtime
// makes the dedup comparison NaN and the guard silently never fires. Living at
// module scope (outside any poll() call) also models the property that matters:
// the marker outlives the per-poll process, which is the whole point of it
// being on disk rather than in a module Map.
const fsMtimes = vi.hoisted(() => new Map<string, number>());
// Contents too, for the state a poll reads back from disk (the base checkout's
// last fast-forward outcome, the gate-block log record).
const fsContents = vi.hoisted(() => new Map<string, string>());

vi.mock("node:fs", () => ({
  default: {
    existsSync: vi.fn((p: string) => fsMtimes.has(p)),
    statSync: vi.fn((p: string) => ({ isFIFO: () => true, mtimeMs: fsMtimes.get(p) })),
    openSync: vi.fn(() => 3),
    writeSync: vi.fn(),
    closeSync: vi.fn(),
    unlinkSync: vi.fn((p: string) => { fsMtimes.delete(p); fsContents.delete(p); }),
    rmSync: vi.fn((p: string) => { fsMtimes.delete(p); fsContents.delete(p); }),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn((p: string) => fsContents.get(p) ?? "{}"),
    writeFileSync: vi.fn((p: string, data?: unknown) => {
      fsMtimes.set(p, Date.now());
      if (typeof data === "string") fsContents.set(p, data);
    }),
    renameSync: vi.fn((from: string, to: string) => {
      fsMtimes.set(to, fsMtimes.get(from) ?? Date.now());
      fsMtimes.delete(from);
      const content = fsContents.get(from);
      if (content !== undefined) fsContents.set(to, content);
      fsContents.delete(from);
    }),
    // The review backoff re-poke dates its marker to the poke's deadline.
    utimesSync: vi.fn((p: string, _atime: Date, mtime: Date) => { fsMtimes.set(p, mtime.getTime()); }),
    readdirSync: vi.fn(() => []),
    constants: { O_CREAT: 0, O_EXCL: 0, O_WRONLY: 0 },
  },
}));

vi.mock("../src/config.js", () => ({
  tryGetProject: vi.fn(() => ({ path: "/repo/myproject", checks: null })),
  tryResolveClaudeProfile: vi.fn(() => null),
  tryResolveProvider: vi.fn(() => null),
  anyAnthropicMeteredProject: vi.fn(() => true),
  ENV_VAR_NAME_RE: /^[A-Z_][A-Z0-9_]*$/,
  loadConfig: vi.fn(() => ({ projects: { myproject: { path: "/repo/myproject" } } })),
  SESSIONS_DIR: "/tmp/fake-sessions",
  GARDEN_DIR: "/tmp/fake-garden",
  getMaxConcurrentReviews: vi.fn(() => 0),
  getAutoContinueConfig: vi.fn(() => ({
    enabled: true, usageThreshold: 95, resumeAfterReset: false,
  })),
  workerUsageGateExempt: vi.fn(() => false),
  setAutoContinueConfig: vi.fn((patch) => ({
    enabled: true, usageThreshold: 95, resumeAfterReset: false, ...patch,
  })),
}));

vi.mock("../src/dashboard/usage.js", () => ({
  readUsageSnapshot: vi.fn(() => null),
  // Mirror the real accessor's null-snapshot behavior: no data, no meters.
  snapshotMeters: vi.fn(() => []),
}));

vi.mock("../src/dashboard/log.js", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// Spy on the review-family telemetry writes so tests can assert an outcome is
// (or is not) ledgered; the rest of the module stays real (writes swallow under
// the fs mock, which has no appendFileSync — best-effort, exactly as in prod).
vi.mock("../src/dashboard/telemetry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/dashboard/telemetry.js")>()),
  recordReviewVerdict: vi.fn(),
  recordResolveOutcome: vi.fn(),
  recordCiFixOutcome: vi.fn(),
}));

vi.mock("../src/dashboard/review-notes.js", () => ({
  recordReviewNotes: vi.fn(),
}));

vi.mock("../src/dashboard/header.js", () => ({
  refreshDashboard: vi.fn(),
  setupStatusBar: vi.fn(),
}));

vi.mock("../src/dashboard/hotkeys.js", () => ({
  setupKeybindings: vi.fn(),
}));

vi.mock("../src/dashboard/runner.js", () => ({
  resolveGardenRunner: vi.fn(() => "node /usr/local/bin/garden"),
}));

vi.mock("../src/dashboard/tmux.js", () => ({
  tmux: vi.fn(),
  tmuxOutput: vi.fn(),
  newDashboardWindow: vi.fn(),
  newDashboardWindowPaned: vi.fn(),
  setPaneVar: vi.fn(),
  paneRunningOnlyShell: vi.fn(),
  pasteAndSubmit: vi.fn(),
  getFirstPaneId: vi.fn(() => "%5"),
  windowExists: vi.fn(() => true),
  windowIndices: vi.fn(() => [1]),
  listAllWindowNames: vi.fn(() => []),
  killWindowSafe: vi.fn(),
  killWindowsByName: vi.fn(),
  dedupeWindows: vi.fn(() => 0),
  // Mirror the real shellEscape: pass safe-token strings through unquoted,
  // wrap others in single quotes with the inner-quote escape. headless-agent
  // and poller-* import it for bash command construction.
  shellEscape: vi.fn((s: string) =>
    /^[a-zA-Z0-9_./:=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`,
  ),
}));

vi.mock("../src/dashboard/registry.js", () => {
  const entries: Record<string, import("../src/dashboard/registry.js").WorkerEntry[]> = {};
  const updateWorkerFields = vi.fn(
    (project: string, name: string, fields: Record<string, unknown>) => {
      const list = entries[project];
      if (!list) return;
      const entry = list.find(e => e.name === name);
      if (entry) Object.assign(entry, fields);
    },
  );
  return {
    // The real cap: the review, resolve and ci-fix timeouts read it from here.
    REVIEW_TIMEOUT_MS: 2 * 60 * 60 * 1000,
    readRegistry: vi.fn(() => ({ workers: entries })),
    getWorkers: vi.fn((project: string) => entries[project] ?? []),
    updateWorkerFields,
    updateWorkerFieldsIf: vi.fn(
      (project: string, name: string, decide: (entry: import("../src/dashboard/registry.js").WorkerEntry) => {
        fields: Record<string, unknown> | null;
        result: unknown;
      }) => {
        const entry = entries[project]?.find(candidate => candidate.name === name);
        if (!entry) return undefined;
        const decision = decide(entry);
        if (decision.fields !== null) updateWorkerFields(project, name, decision.fields);
        return decision.result;
      },
    ),
    findWorkerByName: vi.fn(
      (project: string, name: string) => {
        const list = entries[project];
        return list?.find(e => e.name === name);
      },
    ),
    // Mirrors the real write-only-on-change helper so the poller tests
    // exercise the same no-op-when-unchanged path production takes.
    setReviewBlockedReason: vi.fn(
      (project: string, entry: { name: string; reviewBlockedReason?: string }, reason?: string) => {
        if (entry.reviewBlockedReason === reason) return false;
        updateWorkerFields(project, entry.name, { reviewBlockedReason: reason });
        return true;
      },
    ),
    _setEntries: (project: string, list: import("../src/dashboard/registry.js").WorkerEntry[]) => {
      entries[project] = list;
    },
    _clear: () => {
      for (const key of Object.keys(entries)) delete entries[key];
    },
  };
});

vi.mock("../src/dashboard/state.js", () => ({
  readDashState: vi.fn(() => ({
    activeProject: null,
    activePaneId: null,
    activePaneType: null,
    activeWindowName: null,
  })),
  STATE_FILE: "/tmp/fake-sessions/dashboard.state.json",
}));

vi.mock("../src/dashboard/validate.js", () => ({
  healStatusPane: vi.fn(),
  // poll() calls this on every cycle; without the mock the call throws
  // TypeError and gets silently swallowed by poll()'s try/catch, masking
  // wiring regressions. Default to false (no ghosts swept) so
  // refreshDashboard isn't invoked unless a test opts in.
  sweepGhostEntries: vi.fn(() => false),
}));

vi.mock("../src/dashboard/alerts.js", () => ({
  addAlert: vi.fn(),
  readAlerts: vi.fn(() => ({ alerts: [] })),
  alertCount: vi.fn(() => 0),
  clearAlerts: vi.fn(),
  ALERTS_FILE: "/tmp/fake-sessions/dashboard.alerts.json",
}));

vi.mock("../src/dashboard/git.js", () => ({
  getBranchHeadSha: vi.fn(() => "abc123"),
  getRemoteTrackingSha: vi.fn(() => "abc123"),
  getDiffAgainstBase: vi.fn(() => "diff --git a/file.ts b/file.ts"),
  getDiffStat: vi.fn(() => " file.ts | 2 +-\n 1 file changed"),
  forcePushBranch: vi.fn(),
  mergeToBase: vi.fn(),
  rebaseBranch: vi.fn(() => ({ kind: "ok" })),
  // The base tip the merge queue asks origin for, and whether the fetch
  // brought that commit in.
  remoteTipSha: vi.fn(() => "base000"),
  commitExists: vi.fn(() => true),
  abortRebase: vi.fn(),
  cleanWorktree: vi.fn(),
  deleteRemoteBranch: vi.fn(),
  fastForwardBase: vi.fn(() => ({ ok: true, advanced: "worktree" })),
  getChangedFiles: vi.fn(() => []),
  getChangedFilesNoRenames: vi.fn(() => [] as string[] | null),
  getChangedFilesBetween: vi.fn(() => []),
  getReviewFixNumstat: vi.fn(() => ({ files: 0, insertions: 0, deletions: 0 })),
  getCommitSummary: vi.fn(() => "abc123 fix something"),
  hasCommitsAhead: vi.fn(() => true),
  isWorktreeDirty: vi.fn(() => false),
  listUncommittedPaths: vi.fn(() => [] as string[] | null),
  listModifiedTrackedFiles: vi.fn(() => [] as string[]),
  revertChurn: vi.fn(() => [] as string[]),
  getNewCommitSummary: vi.fn(() => "def456 address review feedback"),
  resolveBaseBranch: vi.fn(() => "main"),
  getWorkerBaseBranch: vi.fn((entry: { baseBranch?: string }) => entry.baseBranch ?? "main"),
  getHeadSubject: vi.fn(() => ""),
  syncWorktreeToRemote: vi.fn(() => ({ ok: true })),
  ensureNoRebaseInProgress: vi.fn(),
  hasRebaseInProgress: vi.fn(() => false),
  // Two callers, opposite argument orders. The resolver checks "is base an
  // ancestor of HEAD" (rebased onto base → true). handleMergePending's resume
  // check asks "is HEAD an ancestor of origin/<base>" (merge already landed).
  // Default the resume check to false (a worker about to merge has unmerged
  // commits) by keying off the remote ref appearing as the descendant.
  isAncestor: vi.fn((_wt: string, _ancestor: string, descendant: string) =>
    !String(descendant).startsWith("refs/remotes/origin/")),
  getUnmergedFiles: vi.fn(() => []),
  fetchBaseBranch: vi.fn(),
  readCommittedFiles: vi.fn(() => new Map<string, string>()),
}));

vi.mock("../src/rules.js", () => ({
  buildRulesContext: vi.fn(() => "test rules"),
}));

// The bd shell-outs behind the review-rejection breaker writer. Only the
// shell-out functions are stubbed; incrementFailedLabel stays real so the
// max-wins + straggler-GC behavior is exercised through the mocked writes.
vi.mock("../src/dashboard/beads.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/dashboard/beads.js")>()),
  showBeads: vi.fn(() => []),
  addLabel: vi.fn(() => true),
  removeLabel: vi.fn(() => true),
}));

// The Haiku verdict-extraction fallback runs (default workflow) before the
// unparseable-verdict re-review paths. Default it to "no verdict recovered" so
// the existing unparseable-path tests exercise the fall-through; individual
// tests override the return to cover the recovery path.
vi.mock("../src/dashboard/verdict-extract.js", () => ({
  extractReviewVerdict: vi.fn(() => null),
}));

vi.mock("../src/dashboard/poller-ci.js", () => ({
  // Default: no github remote → gate is a pass-through. Individual tests
  // override these to exercise the success/pending/failed/unavailable paths.
  getGitHubRepoSlug: vi.fn(() => null),
  checkCiStatus: vi.fn(() => ({ kind: "success" })),
  // Default: no workflow files on disk, so zero check-runs reads as "this
  // project has no CI" and passes through.
  projectDefinesCi: vi.fn(() => false),
}));

vi.mock("../src/dashboard/continue.js", () => ({
  dispatchDelayedAutoContinue: vi.fn(),
  dispatchDelayedContinue: vi.fn(),
  continueWorker: vi.fn(),
  continueWorkerAfterMerge: vi.fn(),
  isDoneSet: vi.fn(() => false),
  donePath: vi.fn((wt: string) => `${wt}/.garden-done`),
  clearDoneSentinel: vi.fn(),
  setDoneSentinel: vi.fn(),
  isAwaitingInput: vi.fn(() => false),
  awaitingInputPath: vi.fn((wt: string) => `${wt}/.garden-awaiting-input`),
  clearAwaitingInput: vi.fn(),
  workerInputBlocker: vi.fn(() => null),
}));

// Stub scheduleDelayedPoke (a detached `bash -c` that sleeps, then pokes the FIFO)
// and triggerProjectPoll (non-blocking FIFO write) so tests can assert "the
// poller scheduled a re-poke" without spawning real subprocesses. Other
// exports are kept real because callers (e.g. isWorkerClaudeWorking in
// poller-resolve gating) read the registry-mocked entry shape and tests rely
// on that behavior.
vi.mock("../src/dashboard/poller-fifo.js", async () => {
  const actual = await vi.importActual<typeof import("../src/dashboard/poller-fifo.js")>(
    "../src/dashboard/poller-fifo.js",
  );
  return {
    ...actual,
    triggerProjectPoll: vi.fn(),
    scheduleDelayedPoke: vi.fn(),
    ensureSignalFifo: vi.fn(() => true),
  };
});

import fs from "node:fs";
import path from "node:path";
import {
  ensureProjectPoller, poll, postPush, restartLongLivedPollers, startProjectPoller, stopProjectPoller,
} from "../src/dashboard/poller.js";
import { __simulatePollerRestartForTest } from "../src/dashboard/poller-merge.js";
import { tryGetProject, getAutoContinueConfig, getMaxConcurrentReviews, workerUsageGateExempt } from "../src/config.js";
import { updateWorkerFields, findWorkerByName } from "../src/dashboard/registry.js";
import {
  getBranchHeadSha, getRemoteTrackingSha, deleteRemoteBranch,
  forcePushBranch, mergeToBase, rebaseBranch, abortRebase, cleanWorktree,
  fastForwardBase,
  getChangedFiles, getChangedFilesNoRenames, getChangedFilesBetween, getHeadSubject, readCommittedFiles, fetchBaseBranch,
  getCommitSummary, hasCommitsAhead, getNewCommitSummary, getDiffAgainstBase, getDiffStat,
  isWorktreeDirty, listUncommittedPaths,
  listModifiedTrackedFiles, revertChurn,
  syncWorktreeToRemote,
  ensureNoRebaseInProgress, hasRebaseInProgress, isAncestor, getUnmergedFiles,
  remoteTipSha, commitExists,
} from "../src/dashboard/git.js";
import { tmuxOutput, newDashboardWindow, newDashboardWindowPaned, setPaneVar, paneRunningOnlyShell, pasteAndSubmit, windowExists, windowIndices, dedupeWindows, getFirstPaneId, killWindowSafe, killWindowsByName, listAllWindowNames } from "../src/dashboard/tmux.js";
import { addAlert } from "../src/dashboard/alerts.js";
import { log } from "../src/dashboard/log.js";
import { dispatchDelayedAutoContinue, isAwaitingInput, isDoneSet, setDoneSentinel, workerInputBlocker } from "../src/dashboard/continue.js";
import { scheduleDelayedPoke } from "../src/dashboard/poller-fifo.js";
import { getGitHubRepoSlug, checkCiStatus, projectDefinesCi } from "../src/dashboard/poller-ci.js";
import { sweepGhostEntries } from "../src/dashboard/validate.js";
import { refreshDashboard } from "../src/dashboard/header.js";
import { recordCiFixOutcome } from "../src/dashboard/telemetry.js";
import { recordReviewNotes } from "../src/dashboard/review-notes.js";
import { extractReviewVerdict } from "../src/dashboard/verdict-extract.js";
import { showBeads, addLabel, removeLabel } from "../src/dashboard/beads.js";
import {
  MAX_REVIEW_PROMPT_BYTES, reviewPromptBytes,
} from "../src/dashboard/prompt-compose.js";
import { buildRulesContext } from "../src/rules.js";
import type { WorkerEntry } from "../src/dashboard/registry.js";
import { CONTROL_DIR } from "../src/paths.js";
import { editsUnwatchedMarkerPath } from "../src/dashboard/headless-paths.js";

const registryMock = await import("../src/dashboard/registry.js") as {
  _setEntries: (project: string, list: WorkerEntry[]) => void;
  _clear: () => void;
} & typeof import("../src/dashboard/registry.js");

function makeWorker(overrides: Partial<WorkerEntry> = {}): WorkerEntry {
  return {
    name: "bold-ash",
    sessionId: "sess-1",
    task: "fix stuff",
    worktreePath: "/tmp/wt/myproject/bold-ash",
    branchName: "bold-ash",
    ...overrides,
  };
}

// Replace the stored entry with `moved` as the named agent window opens. The
// poll's own entry is then no longer the one the registry holds, as when a
// hook or another command moves the worker while the poller prepares an agent.
function moveWorkerOnLaunch(windowName: string, moved: WorkerEntry): void {
  vi.mocked(newDashboardWindow).mockImplementation((name: string) => {
    if (name === windowName) registryMock._setEntries("myproject", [moved]);
  });
}

// Whether the named agent window was killed after it opened. The launcher
// clears a same-named window before opening one, so a kill alone does not
// show that the new agent was stopped.
function killedAfterLaunch(windowName: string): boolean {
  const launches = vi.mocked(newDashboardWindow).mock;
  const launch = launches.calls.findIndex(c => c[0] === windowName);
  if (launch < 0) return false;
  const kills = vi.mocked(killWindowSafe).mock;
  return kills.calls.some((c, i) =>
    c[0] === windowName && kills.invocationCallOrder[i] > launches.invocationCallOrder[launch]);
}

beforeEach(() => {
  vi.resetAllMocks();
  registryMock._clear();
  fsContents.clear();
  // The CI recheck-poke dedup marker is a real file under SESSIONS_DIR (it has
  // to outlive the poll process). Clear it so each test starts unarmed.
  try { fs.rmSync("/tmp/fake-sessions/ci-recheck-myproject"); } catch { /* not armed */ }
  // Same for the review re-poke dedup markers, which live in the control tree.
  try { fs.rmSync(path.join(CONTROL_DIR, "review-cap-recheck-myproject")); } catch { /* not armed */ }
  try { fs.rmSync(path.join(CONTROL_DIR, "review-retry-recheck-myproject")); } catch { /* not armed */ }
  try { fs.rmSync(path.join(CONTROL_DIR, "review-backoff-recheck-myproject")); } catch { /* not armed */ }
  // And the CI gate's check-run stamp, so no test inherits "this project has CI".
  try { fs.rmSync(path.join(CONTROL_DIR, "ci-seen-myproject")); } catch { /* never seen */ }
  // Re-establish factory defaults after reset
  vi.mocked(windowExists).mockReturnValue(true);
  // Review cap defaults to unlimited with no live reviewer windows, so the
  // fleet-wide gate is inert unless a test opts in.
  vi.mocked(getMaxConcurrentReviews).mockReturnValue(0);
  vi.mocked(listAllWindowNames).mockReturnValue([]);
  vi.mocked(getFirstPaneId).mockReturnValue("%5");
  vi.mocked(getChangedFiles).mockReturnValue([]);
  vi.mocked(getChangedFilesNoRenames).mockReturnValue([]);
  vi.mocked(getDiffAgainstBase).mockReturnValue("diff --git a/file.ts b/file.ts");
  vi.mocked(getDiffStat).mockReturnValue(" file.ts | 2 +-\n 1 file changed");
  vi.mocked(buildRulesContext).mockReturnValue("test rules");
  vi.mocked(getCommitSummary).mockReturnValue("abc123 fix something");
  vi.mocked(hasCommitsAhead).mockReturnValue(true);
  vi.mocked(isWorktreeDirty).mockReturnValue(false);
  vi.mocked(listUncommittedPaths).mockReturnValue([]);
  vi.mocked(getNewCommitSummary).mockReturnValue("def456 address review feedback");
  vi.mocked(sweepGhostEntries).mockReturnValue(false);
  vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject", checks: undefined } as ReturnType<typeof tryGetProject>);
  vi.mocked(getBranchHeadSha).mockReturnValue("abc123");
  vi.mocked(getRemoteTrackingSha).mockReturnValue("abc123");
  vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
  vi.mocked(remoteTipSha).mockReturnValue("base000");
  vi.mocked(commitExists).mockReturnValue(true);
  vi.mocked(hasRebaseInProgress).mockReturnValue(false);
  vi.mocked(isAncestor).mockImplementation((_wt, _ancestor, descendant) =>
    !String(descendant).startsWith("refs/remotes/origin/"));
  vi.mocked(getUnmergedFiles).mockReturnValue([]);
  vi.mocked(fs.existsSync).mockReturnValue(false);
  // Default the Haiku verdict-extraction fallback to "no verdict recovered"
  // (resetAllMocks wiped the factory impl to undefined). The unparseable-path
  // tests rely on this; the recovery test overrides it.
  vi.mocked(extractReviewVerdict).mockReturnValue(null);
});

// The worker's PreToolUse Bash hook exits before starting node while this
// marker exists, so each poll keeps it in step with the worker's state.
describe("poll — edits-unwatched marker", () => {
  const marker = editsUnwatchedMarkerPath("/tmp/wt/myproject/bold-ash");

  it("leaves the marker for a worker with no review or merge in flight", () => {
    registryMock._setEntries("myproject", [makeWorker({ prState: "working", agentStatus: "working" })]);
    poll("myproject");
    expect(fs.writeFileSync).toHaveBeenCalledWith(marker, "");
  });

  it("takes it away when the poll launches a review", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("reviewing");
    expect(fs.rmSync).toHaveBeenCalledWith(marker, { force: true });
    expect(fs.writeFileSync).not.toHaveBeenCalledWith(marker, "");
  });
});

// In the new model, review is launched when pendingReviewAt is set on the
// worker. Per STATUS.md invariant 2, working→reviewing requires the Stop
// hook to fire with new commits — and the Stop hook is the only place that
// sets pendingReviewAt. Idle workers without pendingReviewAt are NOT
// candidates for review even if they have stale commits ahead of base.
describe("poll — working state", () => {
  it("restores missing reviewer settings using the Codex worker's project sandbox policy", () => {
    const project = { path: "/repo/myproject", sandboxDomains: ["packages.example.org"] };
    vi.mocked(tryGetProject).mockReturnValue({ ...project, name: "myproject" });
    registryMock._setEntries("myproject", [
      makeWorker({ harness: "codex", prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    expect(installHeadlessSettings).toHaveBeenCalledWith(
      "/tmp/wt/myproject/bold-ash", expect.objectContaining(project),
      expect.stringContaining("review-prompt.txt.settings.json"),
    );
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      "-c", "/tmp/wt/myproject/bold-ash", "bash", "-c", expect.any(String),
    );
  });

  it("launches review when pendingReviewAt is set and commits exist", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    // The base the reviewer rebases onto is refreshed through the bounded helper.
    expect(fetchBaseBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "main");

    // The prompt file path matches the convention in poller.ts:87
    // (`${project}-${worker}-review-prompt.txt`). Bare toHaveBeenCalled would
    // pass even if writeFileSync wrote garbage to a wrong path.
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      expect.stringContaining("myproject-bold-ash-review-prompt.txt"),
      expect.any(String),
    );
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      "-c", "/tmp/wt/myproject/bold-ash", "bash", "-c", expect.any(String),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
      }),
    );
  });

  it("alerts when a review has waited 15 minutes on a diff git cannot produce", () => {
    // website/slow-wan-drake retried this 871 times over three days with no alert.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() - 20 * 60_000 }),
    ]);
    vi.mocked(getDiffAgainstBase).mockImplementation(() => {
      throw new Error("fatal: ambiguous argument 'refs/remotes/origin/main...HEAD'");
    });

    poll("myproject");

    expect(newDashboardWindow).not.toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      dedupKey: "review-diff-failed:myproject:bold-ash",
      message: "Review for worker bold-ash has waited 20 min: garden cannot diff the branch against "
        + "origin/main, so no reviewer can start. The git error is in `garden logs -w bold-ash`.",
    }));
  });

  it("does not alert on a diff failure the next poke may clear", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() - 60_000 }),
    ]);
    vi.mocked(getDiffAgainstBase).mockImplementation(() => { throw new Error("index.lock exists"); });

    poll("myproject");

    expect(addAlert).not.toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "review-diff-failed:myproject:bold-ash",
    }));
  });

  // The reviewer is already running when the review's state is written. A
  // worker moved meanwhile (here the Stop hook turned it `done`) keeps its
  // state, and the reviewer is stopped rather than left in a worktree no
  // review owns.
  it("stops the reviewer when the worker moved before the review could start", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    moveWorkerOnLaunch("_myproject-review-bold-ash", makeWorker({ prState: "done", agentStatus: "idle" }));

    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("done");
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }));
    expect(killedAfterLaunch("_myproject-review-bold-ash")).toBe(true);
    expect(log.warn).toHaveBeenCalledWith("poller", "stale state transition: working -> reviewing, worker is now done",
      expect.objectContaining({ worker: "bold-ash" }));
  });

  it("clears a leaked mid-review-edit marker on a fresh review launch", () => {
    // The marker can be stamped in the instant between a prior pass's verdict
    // dispatch and the hook's registry write — it then leaks forward through
    // states handleReviewing never sees. If a fresh launch didn't clear it,
    // the new review would cancel itself on its first handleReviewing tick.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle",
        pendingReviewAt: Date.now(), reviewInterruptedAt: Date.now() - 5000 }),
    ]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "reviewing",
        reviewInterruptedAt: undefined,
      }),
    );
  });

  it("clears a leaked holistic final-review marker on a fresh per-phase review launch", () => {
    // A prior holistic FIX that reached merge-pending but then failed to merge
    // (resolver/ci-fix budget exhausted, wedged merge) parks the worker in
    // `failing` with holisticFinalActive still set — none of those merge-side
    // failing transitions clear it, and failing -> working doesn't either. When
    // the worker recovers and a fresh per-phase review launches here, the marker
    // must be cleared: otherwise handleReviewing would misroute this review to
    // handleHolisticFinalReview, which finalizes a CLEAN verdict to `done`
    // WITHOUT merging the recovery commits (they'd strand unmerged under a
    // false green done). A per-phase review launched via launchReview is never
    // the interposed holistic pass, so clearing the markers is always correct.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(),
        holisticFinalActive: true, holisticReviewMode: "fix",
      }),
    ]);

    poll("myproject");

    const call = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "reviewing",
    );
    expect(call).toBeDefined();
    const fields = call![2] as Record<string, unknown>;
    // The key must be present-and-undefined (an explicit clear), not merely absent.
    expect("holisticFinalActive" in fields).toBe(true);
    expect(fields.holisticFinalActive).toBeUndefined();
    expect(fields.holisticReviewMode).toBeUndefined();
  });

  it("does NOT review an idle worker without pendingReviewAt (the regression)", () => {
    // This is the spec invariant 2 case: a worker may be idle with stale
    // commits ahead of base for any reason — Q&A session, abandoned branch,
    // resume-after-restart. Without pendingReviewAt set by the Stop hook,
    // we MUST NOT launch a review on it.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle" }),
    ]);
    // Commits ahead of base, but no pendingReviewAt
    vi.mocked(getCommitSummary).mockReturnValue("abc123 some old commit");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });

  it("defers review launch when the worktree is dirty at launch time", () => {
    // pendingReviewAt can outlive the clean tree it was set on: an earlier
    // clean-tree Stop armed it, then a later turn dirtied the worktree (its
    // dirty Stop skips re-arming but cannot unset the stale flag). The
    // launch-point backstop must defer — never review a dirty tree — while
    // leaving pendingReviewAt set so a later clean-tree Stop re-drives.
    vi.mocked(isWorktreeDirty).mockReturnValue(true);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    // pendingReviewAt must survive the deferral (no clearing write).
    const cleared = vi.mocked(updateWorkerFields).mock.calls.some(
      c => "pendingReviewAt" in (c[2] as Record<string, unknown>)
        && (c[2] as Record<string, unknown>).pendingReviewAt === undefined,
    );
    expect(cleared).toBe(false);
  });

  it("defers review launch when worktree dirtiness is indeterminate at launch time", () => {
    // isWorktreeDirty returns null when the git call itself failed. Fail
    // closed: a review must not launch when cleanliness cannot be established.
    vi.mocked(isWorktreeDirty).mockReturnValue(null);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });

  it("does nothing when agentStatus is working (Claude still active)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "working", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
  });

  it("defers review launch when agentStatus=working with a fresh lastEventAt", () => {
    // Normal mid-turn race: Claude is actively working and emitted a hook
    // recently. Don't launch the review — wait for the next Stop hook.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "working",
        pendingReviewAt: Date.now(),
        lastEventAt: Date.now() - 30_000, // 30s ago: fresh
      }),
    ]);

    poll("myproject");

    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });

  it("proceeds with review launch when agentStatus=working is stale and the worktree is clean", () => {
    // Hung-Claude case: status is pinned to "working" but no hook has fired
    // in over an hour. Without this escape hatch, `garden kick` on a failing
    // worker whose Claude hung would never actually start the review. Only
    // proceeds because the worktree is clean (default mock) — nothing to clobber.
    vi.mocked(isWorktreeDirty).mockReturnValue(false);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "working",
        pendingReviewAt: Date.now(),
        lastEventAt: Date.now() - 70 * 60 * 1000, // 70min ago: past the 60min ceiling
      }),
    ]);

    poll("myproject");

    // Review window is launched even though agentStatus says "working".
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      "-c", "/tmp/wt/myproject/bold-ash", "bash", "-c", expect.any(String),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  it("defers review launch when agentStatus=working is stale but the worktree is dirty", () => {
    // A worker silently running `garden checks` looks identical to a hung one
    // (a single Bash call fires no hook for up to the semaphore wait ceiling).
    // The reviewer force-pushes in this same worktree, so uncommitted edits
    // must never be clobbered: defer even though the status looks stale.
    vi.mocked(isWorktreeDirty).mockReturnValue(true);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "working",
        pendingReviewAt: Date.now(),
        lastEventAt: Date.now() - 70 * 60 * 1000, // stale
      }),
    ]);

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });

  it("records why the launch-point clean-tree backstop deferred, so the row can show it", () => {
    // pendingReviewAt can outlive the clean tree it was armed on. The deferral
    // is otherwise invisible: prState stays `working`, the row renders `idle`,
    // and the operator sees nothing distinguishing it from a finished worker.
    vi.mocked(isWorktreeDirty).mockReturnValue(true);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "idle",
        pendingReviewAt: Date.now(),
      }),
    ]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ reviewBlockedReason: "dirty" }));
    // pendingReviewAt must survive: the next clean-tree Stop re-drives the launch.
    const entry = vi.mocked(findWorkerByName)("myproject", "bold-ash")!;
    expect(entry.pendingReviewAt).toBeDefined();
  });

  it("clears the blocked reason when a provably clean tree lets the review launch", () => {
    // The stale-working escape hatch launches with no Stop hook involved, so
    // the hook's arming path cannot be the only place the flag is cleared.
    vi.mocked(isWorktreeDirty).mockReturnValue(false);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "idle",
        pendingReviewAt: Date.now(),
        reviewBlockedReason: "dirty",
      }),
    ]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ reviewBlockedReason: undefined }));
  });

  it("defers review launch when agentStatus=working is stale but worktree dirtiness is indeterminate", () => {
    // isWorktreeDirty returns null when the git call itself failed. Treat that
    // as "not provably clean" and defer, rather than risk a force-push over
    // live edits we couldn't rule out.
    vi.mocked(isWorktreeDirty).mockReturnValue(null);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "working",
        pendingReviewAt: Date.now(),
        lastEventAt: Date.now() - 70 * 60 * 1000, // stale
      }),
    ]);

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });

  it("does not treat agentStatus=working as stale when lastEventAt is undefined", () => {
    // Legacy entries without lastEventAt should fall through to today's
    // behavior (defer). Treating undefined as "infinitely stale" would
    // launch reviews against genuinely active workers that pre-date the
    // lastEventAt field.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "working",
        pendingReviewAt: Date.now(),
        // lastEventAt deliberately undefined
      }),
    ]);

    poll("myproject");

    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
  });

  it("defers review launch when reviewRetryAt is in the future (transient backoff)", () => {
    // handleTransientReviewFailure schedules a delayed poke at reviewRetryAt,
    // but sibling FIFO pokes (another worker's Stop hook, kick, etc.) can
    // wake the poller earlier. handleWorking must honor the backoff and
    // re-schedule, not launch the review immediately.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "idle",
        pendingReviewAt: Date.now(),
        reviewRetryCount: 1,
        reviewRetryAt: Date.now() + 60_000, // 60s in the future
      }),
    ]);

    poll("myproject");

    // No review window launched.
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    // Re-schedules a delayed poke for the remaining time.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", expect.any(Number));
  });

  // Every poke re-runs the backoff gate, and it armed a re-poke each time: one
  // sleeper per backed-off worker per poll, all firing together when the
  // backoff ran out. One outstanding poke, due at the earliest deadline, covers
  // every worker; when it fires, a worker still backed off arms its own.
  it("arms one backoff re-poke per project, due at the earliest deadline, across polls", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      registryMock._setEntries("myproject", [
        makeWorker({
          prState: "working", agentStatus: "idle", pendingReviewAt: t0,
          reviewRetryCount: 1, reviewRetryAt: t0 + 60_000,
        }),
        makeWorker({
          name: "calm-fen", branchName: "calm-fen", worktreePath: "/tmp/wt/myproject/calm-fen",
          prState: "working", agentStatus: "idle", pendingReviewAt: t0,
          reviewRetryCount: 1, reviewRetryAt: t0 + 150_000,
        }),
      ]);
      const backoffPokes = () => vi.mocked(scheduleDelayedPoke).mock.calls.filter(c => c[1] < 1_000_000);

      // Two backed-off workers, two polls (each its own process in production).
      poll("myproject");
      __simulatePollerRestartForTest();
      nowSpy.mockReturnValue(t0 + 10_000);
      poll("myproject");
      expect(backoffPokes()).toEqual([["myproject", 60_000]]);

      // The armed poke has fired: bold-ash's review launches, and calm-fen,
      // still backed off, arms the poke for its own deadline.
      nowSpy.mockReturnValue(t0 + 60_000);
      poll("myproject");
      expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("reviewing");
      expect(backoffPokes()).toEqual([["myproject", 60_000], ["myproject", 90_000]]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("a backoff due before the armed re-poke arms its own instead of waiting", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      registryMock._setEntries("myproject", [
        makeWorker({
          name: "calm-fen", branchName: "calm-fen", worktreePath: "/tmp/wt/myproject/calm-fen",
          prState: "working", agentStatus: "idle", pendingReviewAt: t0,
          reviewRetryCount: 1, reviewRetryAt: t0 + 150_000,
        }),
        makeWorker({
          prState: "working", agentStatus: "idle", pendingReviewAt: t0,
          reviewRetryCount: 1, reviewRetryAt: t0 + 60_000,
        }),
      ]);
      const backoffPokes = () => vi.mocked(scheduleDelayedPoke).mock.calls.filter(c => c[1] < 1_000_000);

      poll("myproject");
      __simulatePollerRestartForTest();
      nowSpy.mockReturnValue(t0 + 10_000);
      poll("myproject");

      expect(backoffPokes()).toEqual([["myproject", 150_000], ["myproject", 60_000]]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("clears pendingReviewAt and a stale blocked reason when commits no longer exist", () => {
    // Stop hook said commits existed; by the time the poller wakes, they're
    // gone (force-pushed away, base advanced past them, etc.). Clear the
    // flag so we don't keep retrying.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "idle",
        pendingReviewAt: Date.now(),
        reviewBlockedReason: "dirty",
      }),
    ]);
    vi.mocked(hasCommitsAhead).mockReturnValue(false);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        pendingReviewAt: undefined,
        reviewBlockedReason: undefined,
      }),
    );
    expect(refreshDashboard).toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
    // No review launched: clearing and launching both null pendingReviewAt, so
    // the assertion above cannot tell them apart — pin down that the false
    // branch clears and stops rather than falling through to launchReview,
    // which is the one path that transitions to "reviewing".
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  it("designer (skipsReviewMerge) with a docs-only diff goes straight to merge-pending, no reviewer", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/notification-levels.md"]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending", pendingReviewAt: undefined }),
    );
    // No reviewer window is ever opened for a skip-review worker.
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  // The merge queue checks CI for the SHA on GitHub before it pushes anything,
  // so an unpushed publish commit read as missing and never merged.
  it("designer publish is pushed before it enters the merge queue", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/notification-levels.md"]);

    poll("myproject");

    const push = vi.mocked(forcePushBranch).mock.invocationCallOrder[0];
    const queued = vi.mocked(updateWorkerFields).mock.calls.findIndex(c => c[2].prState === "merge-pending");
    expect(push).toBeLessThan(vi.mocked(updateWorkerFields).mock.invocationCallOrder[queued]);
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
  });

  it("a failed designer push stays working and retries instead of queueing an unpublished SHA", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/notification-levels.md"]);
    vi.mocked(forcePushBranch).mockImplementation(() => { throw new Error("remote hung up"); });

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }));
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({ dedupKey: "push-failed:myproject:bold-ash" }));
  });

  // Every poke re-runs the publish, and the watchdog pokes a working worker with
  // a review armed, so a retry armed per failed push started another
  // self-perpetuating sleeper for as long as the push kept failing (offline).
  it("a designer push that keeps failing arms one retry per window across polls", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/notification-levels.md"]);
    vi.mocked(forcePushBranch).mockImplementation(() => { throw new Error("remote hung up"); });

    poll("myproject");
    __simulatePollerRestartForTest();
    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(scheduleDelayedPoke).mock.calls.filter(c => c[1] === 30_000)).toHaveLength(1);
  });

  it("designer committing a file outside docs/ parks in failing with an operator alert", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/ok.md", "src/dashboard/sneaky.ts"]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failingReason: "designer-scope" }),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", worker: "bold-ash" }),
    );
  });

  // The scope check is the only gate on a merge with no reviewer, and the old
  // diff helper answered every git failure with [], which read as "nothing
  // outside docs/": a timed-out diff merged a designer's src/ commit unreviewed.
  it("a designer whose scope-check diff git cannot list stays working and retries", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(null);

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }));
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }));
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")?.pendingReviewAt).toBeDefined();
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
  });

  // pendingReviewAt can outlive the clean tree it was armed on. The skip route
  // ran before the clean-tree gate, so a designer with uncommitted edits went
  // to merge-pending, where the queue's cleanWorktree discards them.
  it("a designer whose tree is not clean is not queued for merge", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/notification-levels.md"]);
    vi.mocked(isWorktreeDirty).mockReturnValue(true);

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }));
    expect(forcePushBranch).not.toHaveBeenCalled();
    const entry = findWorkerByName("myproject", "bold-ash");
    expect(entry?.reviewBlockedReason).toBe("dirty");
    expect(entry?.pendingReviewAt).toBeDefined();
  });

  // A designer launches no reviewer, so the fleet review cap does not hold it.
  it("a designer publish is not held by the fleet review cap", () => {
    vi.mocked(getMaxConcurrentReviews).mockReturnValue(1);
    vi.mocked(listAllWindowNames).mockReturnValue(["_other-review-calm-bay"]);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(), workflow: "designer" }),
    ]);
    vi.mocked(getChangedFilesNoRenames).mockReturnValue(["docs/future/notification-levels.md"]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }));
    expect(scheduleDelayedPoke).not.toHaveBeenCalledWith("myproject", 20_000);
  });

  it("does NOT clear pendingReviewAt when the commit check errors (transient git failure)", () => {
    // hasCommitsAhead returns null when the git call itself failed. Treating
    // that as "no commits" would silently cancel a review that should still
    // run. Leave pendingReviewAt set and re-poke to retry.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    vi.mocked(hasCommitsAhead).mockReturnValue(null);

    poll("myproject");

    // pendingReviewAt must NOT be cleared.
    const clearedPending = vi.mocked(updateWorkerFields).mock.calls.some(
      ([, , fields]) => (fields as { pendingReviewAt?: unknown }).pendingReviewAt === undefined
        && "pendingReviewAt" in (fields as object),
    );
    expect(clearedPending).toBe(false);
    // And a retry is scheduled.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
  });

  // The commit check's retry re-runs every worker's check, so a retry armed per
  // failing worker per poll multiplied while git kept failing, the shape the
  // review-cap and CI recheck markers were added for.
  it("arms one commit-check retry per window across workers and polls", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      registryMock._setEntries("myproject", [
        makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: t0 }),
        makeWorker({
          name: "calm-fen", branchName: "calm-fen", worktreePath: "/tmp/wt/myproject/calm-fen",
          prState: "working", agentStatus: "idle", pendingReviewAt: t0,
        }),
      ]);
      vi.mocked(hasCommitsAhead).mockReturnValue(null);
      const retryPokes = () => vi.mocked(scheduleDelayedPoke).mock.calls.filter(c => c[1] === 30_000);

      // Two failing workers, two polls (each its own process in production).
      poll("myproject");
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(retryPokes()).toEqual([["myproject", 30_000]]);

      // The armed poke has fired by now; a check still failing re-arms.
      nowSpy.mockReturnValue(t0 + 30_000);
      poll("myproject");
      expect(retryPokes()).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("launchReview clears pendingReviewAt", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    const launchCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "reviewing",
    );
    expect(launchCall).toBeDefined();
    expect((launchCall![2] as Record<string, unknown>).pendingReviewAt).toBeUndefined();
  });

  // A branch diff larger than any reviewer's context window used to park the
  // worker outright. It no longer does: the builder replaces the inline diff
  // with the per-file summary and the reviewer pages the delta itself in the
  // worktree. This is the weak-brave-snow shape (a sensitive-history rewrite
  // squashed five commits into one 2.9MB delta) and the wolf/dense-long-tide
  // shape (215 files, +50k lines) — both are now reviewed, if shallowly,
  // instead of stranded.
  it("launches a degraded review rather than parking on an oversized branch diff", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    vi.mocked(getDiffAgainstBase).mockReturnValue("x".repeat(MAX_REVIEW_PROMPT_BYTES + 1));

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ failingReason: "oversized-diff" }),
    );
  });

  // The ceiling still parks a worker, but only when the non-diff context is
  // what does not fit — nothing can be summarized away, so no reviewer can be
  // launched at all and every retry would fail identically.
  it("parks a worker whose prompt exceeds the ceiling even without the diff", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    vi.mocked(buildRulesContext).mockReturnValue("r".repeat(MAX_REVIEW_PROMPT_BYTES + 1));

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failingReason: "oversized-diff" }),
    );
    // Never launched: no reviewer window, and no `reviewing` transition to
    // start a timeout clock against.
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      expect.stringContaining("review"),
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  it("names the size and the remedy in the oversized-diff alert", () => {
    // The whole point of the guard is a message the operator can act on —
    // "unavailable or unparseable" sent them to the logs for nothing.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    vi.mocked(buildRulesContext).mockReturnValue("r".repeat(MAX_REVIEW_PROMPT_BYTES + 1));

    poll("myproject");

    const alert = vi.mocked(addAlert).mock.calls.find(
      ([a]) => a.worker === "bold-ash",
    )?.[0];
    expect(alert).toBeDefined();
    expect(alert!.level).toBe("error");
    expect(alert!.message).toMatch(/too large/i);
    expect(alert!.message).toMatch(/smaller branches/i);
  });

  it("measures the review ceiling in UTF-8 bytes rather than JavaScript characters", () => {
    const rules = "é".repeat(Math.floor(MAX_REVIEW_PROMPT_BYTES / 2) + 1);
    expect(rules.length).toBeLessThan(MAX_REVIEW_PROMPT_BYTES);
    expect(reviewPromptBytes(rules)).toBeGreaterThan(MAX_REVIEW_PROMPT_BYTES);

    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    vi.mocked(buildRulesContext).mockReturnValue(rules);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failingReason: "oversized-diff" }),
    );
  });

  // Guard against the threshold creeping down onto real work: the largest
  // healthy review delta observed across 160 commits of two active repos was
  // 336KB, so a diff of that order must still reach the reviewer.
  it("still launches a review for a large-but-reviewable diff", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    vi.mocked(getDiffAgainstBase).mockReturnValue("x".repeat(400 * 1024));

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ failingReason: "oversized-diff" }),
    );
  });

  // grow.iteration counts working -> reviewing transitions (WORKFLOWS.md "Grow
  // workflow"). A launch that never reached `reviewing` is not one, and the
  // watchdog re-pokes a working worker with a review armed every few minutes,
  // so counting each attempt ended the loop early once a review finally ran.
  describe("grow iteration counter", () => {
    const growWorker = () => makeWorker({
      name: "tall-fern", branchName: "tall-fern", worktreePath: "/tmp/wt/myproject/tall-fern",
      prState: "working", agentStatus: "idle", pendingReviewAt: Date.now(),
      workflow: "grow", grow: { seed: "harden auth", iteration: 2, maxIterations: 5 },
    });
    const iterationWrites = () => vi.mocked(updateWorkerFields).mock.calls.filter(
      c => c[1] === "tall-fern" && (c[2] as { grow?: { iteration?: number } }).grow?.iteration !== undefined,
    );

    it("advances once when the review launches", () => {
      registryMock._setEntries("myproject", [growWorker()]);

      poll("myproject");

      expect(iterationWrites().map(c => c[2])).toEqual([{ grow: { iteration: 3 } }]);
      expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "tall-fern",
        expect.objectContaining({ prState: "reviewing" }));
    });

    it("does not advance when the review prompt cannot be built", () => {
      registryMock._setEntries("myproject", [growWorker()]);
      vi.mocked(getDiffAgainstBase).mockImplementation(() => { throw new Error("spawnSync git ETIMEDOUT"); });

      poll("myproject");

      expect(iterationWrites()).toEqual([]);
    });

    it("does not advance when the reviewer window cannot be opened", () => {
      registryMock._setEntries("myproject", [growWorker()]);
      vi.mocked(newDashboardWindow).mockImplementation(() => { throw new Error("fork failed: Device not configured"); });

      poll("myproject");

      expect(iterationWrites()).toEqual([]);
    });

    it("does not advance when the worker moved before the review could start", () => {
      registryMock._setEntries("myproject", [growWorker()]);
      moveWorkerOnLaunch("_myproject-review-tall-fern", { ...growWorker(), prState: "done" });

      poll("myproject");

      expect(iterationWrites()).toEqual([]);
      expect(killedAfterLaunch("_myproject-review-tall-fern")).toBe(true);
    });

    it("does not advance when the prompt is over the ceiling and the worker parks", () => {
      registryMock._setEntries("myproject", [growWorker()]);
      vi.mocked(buildRulesContext).mockReturnValue("r".repeat(MAX_REVIEW_PROMPT_BYTES + 1));

      poll("myproject");

      expect(iterationWrites()).toEqual([]);
      expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "tall-fern",
        expect.objectContaining({ prState: "failing", failingReason: "oversized-diff" }));
    });
  });

  it("allows multiple workers to transition independently", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ name: "calm-bay", prState: "reviewing", agentStatus: "idle",
        sessionId: "s1", task: "t1", reviewWindowName: "_myproject-review-calm-bay",
        worktreePath: "/tmp/wt/myproject/calm-bay", branchName: "calm-bay",
        lastSeenSha: "abc123" }),
      makeWorker({ name: "bold-ash", prState: "working", agentStatus: "idle",
        pendingReviewAt: Date.now(),
        sessionId: "s2", task: "t2" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("bold-ash"),
    );

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  it("launchReview stamps reviewStartedAt and arms the timeout poke", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    const launchCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "reviewing",
    );
    expect(launchCall).toBeDefined();
    expect((launchCall![2] as Record<string, unknown>).reviewStartedAt).toEqual(expect.any(Number));
    // scheduleReviewTimeoutPoke now delegates to scheduleDelayedPoke, which
    // spawns a detached bash subprocess so the timer survives `_poll`'s exit.
    // The previous in-process `setTimeout(...).unref()` was dropped at exit
    // (Node terminates unref'd timers when the event loop empties) — a hung
    // reviewer never got pinged, the worker wedged in `reviewing`, the merge
    // never happened, and post-merge auto-continue never fired.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 2 * 60 * 60 * 1000);
  });

  // Fleet-wide review concurrency cap (garden-level limits.maxConcurrentReviews).
  // When the number of live `-review-` windows across the session already meets
  // the cap, handleWorking defers the launch: no `reviewing` transition, a
  // re-poke is scheduled, and pendingReviewAt is left set so the next poll (or a
  // sibling event freeing a slot) re-drives the launch.
  it("defers a review launch when the fleet review cap is already met", () => {
    vi.mocked(getMaxConcurrentReviews).mockReturnValue(2);
    // Two reviewers already running elsewhere in the fleet — cap reached. The
    // worker window is excluded by the -worker- filter, so it does not count.
    vi.mocked(listAllWindowNames).mockReturnValue([
      "_other-review-calm-bay",
      "_third-review-swift-oak",
      "_myproject-worker-bold-ash",
    ]);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    const launched = vi.mocked(updateWorkerFields).mock.calls.some(
      c => (c[2] as Record<string, unknown>).prState === "reviewing",
    );
    expect(launched).toBe(false);
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 20_000);
  });

  // Every poke re-runs each deferred launch, and a re-poke armed per deferral
  // multiplied: each poke landing during the stall started another
  // self-perpetuating sleeper, the shape armCiRecheck was fixed for.
  it("arms one review-cap re-poke per window across repeated deferrals", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      vi.mocked(getMaxConcurrentReviews).mockReturnValue(2);
      vi.mocked(listAllWindowNames).mockReturnValue(["_other-review-calm-bay", "_third-review-swift-oak"]);
      registryMock._setEntries("myproject", [
        makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: t0 }),
        makeWorker({
          name: "calm-fen", branchName: "calm-fen", worktreePath: "/tmp/wt/myproject/calm-fen",
          prState: "working", agentStatus: "idle", pendingReviewAt: t0,
        }),
      ]);
      const capPokes = () => vi.mocked(scheduleDelayedPoke).mock.calls.filter(c => c[1] === 20_000);

      // Two deferred workers, two polls (each its own process in production).
      poll("myproject");
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(capPokes()).toEqual([["myproject", 20_000]]);

      // The armed poke has fired by now; a launch still over the cap re-arms.
      nowSpy.mockReturnValue(t0 + 20_000);
      poll("myproject");
      expect(capPokes()).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("launches under the cap when a review slot is free", () => {
    vi.mocked(getMaxConcurrentReviews).mockReturnValue(2);
    vi.mocked(listAllWindowNames).mockReturnValue(["_other-review-calm-bay"]); // 1 < 2
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    const launched = vi.mocked(updateWorkerFields).mock.calls.some(
      c => (c[2] as Record<string, unknown>).prState === "reviewing",
    );
    expect(launched).toBe(true);
  });

  // The review family defaults to explicit strong Anthropic Opus on the
  // claude-code path — operator choice 2026-07 (resolveReviewRole's
  // SAFE_REVIEW_MODEL) — so a cheap/experimental worker is never reviewed
  // cheaply. This holds for BOTH provider-backed and first-party projects; a
  // provider project additionally gets its inherited provider env neutralized
  // so the Opus reviewer never runs on the worker's backend. Overridable per
  // role via `garden config <p> role reviewer ...`.
  it("pins the reviewer to opus and neutralizes provider env for provider projects", async () => {
    const { tryResolveProvider } = await import("../src/config.js");
    vi.mocked(tryResolveProvider).mockReturnValueOnce({
      name: "deepseek", label: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic", authTokenEnv: "DEEPSEEK_API_KEY",
    });
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    const reviewLaunch = vi.mocked(newDashboardWindow).mock.calls.find(
      c => String(c[0]).includes("review"),
    );
    expect(reviewLaunch).toBeDefined();
    expect(String(reviewLaunch![5])).toContain("--model opus");
    // The Opus default no longer depends on a provider probe: resolveReviewRole
    // resolves the reviewer env exactly once (reviewerEnvPrefix ->
    // tryResolveProvider), which the Once stub feeds so the neutralization
    // fires. If this count changes, the stub is feeding the wrong consumer.
    expect(String(reviewLaunch![5])).toContain("ANTHROPIC_BASE_URL=''");
    expect(vi.mocked(tryResolveProvider).mock.calls.length).toBe(1);
  });

  it("defaults the reviewer to opus for first-party projects too", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    const reviewLaunch = vi.mocked(newDashboardWindow).mock.calls.find(
      c => String(c[0]).includes("review"),
    );
    expect(reviewLaunch).toBeDefined();
    // Explicit Opus default now applies to every claude-code review, not just
    // provider-backed projects (operator choice, overridable per role).
    expect(String(reviewLaunch![5])).toContain("--model opus");
  });
});

describe("poll — review/resolve timeout", () => {
  // The cap is `Date.now() - reviewStartedAt > REVIEW_TIMEOUT_MS` (strict >).
  // At exactly 120 minutes the reviewer is NOT yet timed out; at 120 minutes +
  // 1ms it IS. These two boundary tests pin the > vs >= semantics. Keep this
  // in lockstep with REVIEW_TIMEOUT_MS in src/dashboard/poller-review.ts.
  const REVIEW_TIMEOUT_MS = 2 * 60 * 60 * 1000;
  const PAST_CAP_AGO = Date.now() - REVIEW_TIMEOUT_MS - 60 * 1000;

  it("reviewing → failing when the reviewer exceeds the 120-minute cap", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: PAST_CAP_AGO,
        lastSeenSha: "abc123",
      }),
    ]);
    // Reviewer window is still alive — that is what makes this a timeout,
    // not a normal completion.
    vi.mocked(windowExists).mockReturnValue(true);

    poll("myproject");

    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-review-bold-ash");
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "review",
        worker: "bold-ash",
        message: expect.stringContaining("120-minute timeout"),
      }),
    );
    const call = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(call).toBeDefined();
    const fields = call![2] as Record<string, unknown>;
    expect(fields.failCount).toBe(1);
    // A timeout is a reviewer-side failure: the reason is the kick-recoverable
    // "review-timeout", never "code" — the agent never judged the branch.
    expect(fields.failingReason).toBe("review-timeout");
    expect(fields.reviewWindowName).toBeUndefined();
    expect(fields.reviewStartedAt).toBeUndefined();
  });

  it("resolving → failing when the resolver exceeds the cap, clears mergePendingAt", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "resolving",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: PAST_CAP_AGO,
        mergePendingAt: new Date(Date.now() - 2000).toISOString(),
        preResolveSha: "pre-sha",
        resolveAttempts: 1,
        lastSeenSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockReturnValue(true);
    vi.mocked(hasRebaseInProgress).mockReturnValue(true);

    poll("myproject");

    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-review-bold-ash");
    // A killed resolver can strand Git mid-rebase. The re-queued reviewer must
    // start from a clean branch state; completed resolver commits still remain.
    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "review",
        message: expect.stringContaining("Resolver"),
      }),
    );
    const call = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(call).toBeDefined();
    const fields = call![2] as Record<string, unknown>;
    // Resolver timeouts abandon the merge slot; the budget retry path is
    // skipped because the timer's job is to break a wedge, not to keep
    // retrying a wedged run.
    expect(fields.mergePendingAt).toBeUndefined();
    expect(fields.reviewStartedAt).toBeUndefined();
  });

  it("does not fire when the review window is already gone (normal completion)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: PAST_CAP_AGO,
        lastSeenSha: "abc123",
      }),
    ]);
    // Window is gone and no result file — this is a regular "review process
    // failed" path, which must increment failCount via the normal flow, not
    // via the timeout alert message.
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);

    poll("myproject");

    expect(killWindowSafe).not.toHaveBeenCalled();
    const timeoutAlert = vi.mocked(addAlert).mock.calls.find(
      c => String((c[0] as { message: string }).message).includes("120-minute timeout"),
    );
    expect(timeoutAlert).toBeUndefined();
  });

  it("does not fire when the reviewer is still within the cap", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: Date.now() - 60_000, // 1 minute ago
        lastSeenSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockReturnValue(true);

    poll("myproject");

    expect(killWindowSafe).not.toHaveBeenCalled();
    expect(addAlert).not.toHaveBeenCalled();
    // Normal "still in-flight" path — no transition.
    expect(updateWorkerFields).not.toHaveBeenCalled();
  });

  it("does NOT time out at exactly 120 minutes (boundary, > cap)", () => {
    // Freeze Date.now so the elapsed = REVIEW_TIMEOUT_MS exactly. Without
    // this, coverage instrumentation slows the run enough that real-clock
    // drift between setup and the poller's `Date.now()` call pushes
    // elapsed > cap and flips the assertion.
    const frozen = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(frozen);
    try {
      registryMock._setEntries("myproject", [
        makeWorker({
          prState: "reviewing",
          reviewWindowName: "_myproject-review-bold-ash",
          reviewStartedAt: frozen - REVIEW_TIMEOUT_MS,
          lastSeenSha: "abc123",
        }),
      ]);
      vi.mocked(windowExists).mockReturnValue(true);

      poll("myproject");

      expect(killWindowSafe).not.toHaveBeenCalled();
      const timeoutAlert = vi.mocked(addAlert).mock.calls.find(
        c => String((c[0] as { message: string }).message).includes("120-minute timeout"),
      );
      expect(timeoutAlert).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  it("times out at 120 minutes + 1ms (boundary, just past cap)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: Date.now() - REVIEW_TIMEOUT_MS - 1,
        lastSeenSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockReturnValue(true);

    poll("myproject");

    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-review-bold-ash");
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("120-minute timeout"),
      }),
    );
  });
});

describe("poll — reviewing state (async)", () => {
  it("cancels the in-flight review when the worker edited the worktree mid-review", () => {
    // The operator prompted the worker mid-review and it ran a mutating tool
    // (hooks/default.ts stamped reviewInterruptedAt). The reviewer shares the
    // worktree, so the pass must be cancelled: window killed, worker reset to
    // working with the review re-armed for its next quiescence.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        agentStatus: "working", reviewInterruptedAt: Date.now(), lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockReturnValue(true); // reviewer still live

    poll("myproject");

    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-review-bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        reviewInterruptedAt: undefined,
        reviewWindowName: undefined,
        reviewStartedAt: undefined,
        pendingReviewAt: expect.any(Number),
      }),
    );
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
  });

  it("does not re-arm the review on cancel when nothing is ahead of base", () => {
    // The cancelled pass had commits, but by the time the poller runs the
    // branch holds none (the worker's mid-review edit was a revert, or it
    // reset onto base). Re-arming pendingReviewAt here would send handleWorking
    // looking for a review with no diff to review.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        agentStatus: "working", reviewInterruptedAt: Date.now(), lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockReturnValue(true);
    vi.mocked(getCommitSummary).mockReturnValue("");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working", pendingReviewAt: undefined }),
    );
  });

  it("discards an already-written verdict when the worker edited mid-review", () => {
    // The reviewer finished (window gone, CLEAN result on disk) but the marker
    // says the tree was rewritten during the pass — the verdict certifies a
    // tree that no longer exists. It must be discarded, not dispatched.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        agentStatus: "working", reviewInterruptedAt: Date.now(), lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockReturnValue(false);
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Looks good.\nCLEAN";
      return "{}";
    });

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working", reviewInterruptedAt: undefined }),
    );
  });

  // The reviewer rebases first. One that stopped at a conflicting pick leaves a
  // detached HEAD at the base tip; pushed, that replaces the worker's branch,
  // and the merge queue reads a HEAD inside origin/<base> as a merge that
  // already landed.
  function reviewerStoppedMidRebase(output: string): void {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", agentStatus: "idle", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", preReviewSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? output : "{}");
    vi.mocked(hasRebaseInProgress).mockReturnValue(true);
    vi.mocked(getBranchHeadSha).mockReturnValue("basetip0");
    vi.mocked(abortRebase).mockImplementation(() => {
      vi.mocked(hasRebaseInProgress).mockReturnValue(false);
      vi.mocked(getBranchHeadSha).mockReturnValue("abc123");
    });
  }

  it("does not certify a CLEAN verdict from a reviewer whose rebase is still in progress", () => {
    reviewerStoppedMidRebase("Resolved the conflict in poller.ts; looks clean.\nCLEAN");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), unparseableRetryCount: 1,
    });
  });

  it("restores the branch before an unparseable verdict's recovery reads HEAD", () => {
    // Out of turns mid-rebase: no verdict, so the unparseable recovery runs, and
    // it force-pushes HEAD whenever HEAD moved past preReviewSha.
    reviewerStoppedMidRebase("Resolving the conflict in poller.ts now.");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
  });

  it("does not let the Haiku fallback certify a reviewer whose rebase is still in progress", () => {
    reviewerStoppedMidRebase("Resolved the conflict in poller.ts; looks clean.");
    vi.mocked(extractReviewVerdict).mockReturnValue("CLEAN");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("working");
  });

  it("alerts when a cancelled review leaves its rebase in progress under the worker", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        agentStatus: "working", reviewInterruptedAt: Date.now(), lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockReturnValue(true);
    vi.mocked(hasRebaseInProgress).mockReturnValue(true);

    poll("myproject");

    // Aborting would reset the tree the worker is editing; say so instead.
    expect(abortRebase).not.toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn", worker: "bold-ash", message: expect.stringContaining("rebase in progress"),
    }));
  });

  it("returns false while review window is still running", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    // Review window still exists, head SHA unchanged
    vi.mocked(windowExists).mockImplementation(() => true);

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
  });

  it("transitions to merge-pending when review returns CLEAN", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Looks good.\nCLEAN";
      return "{}";
    });

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "merge-pending",
        mergePendingAt: expect.any(String),
        lastReviewBody: "Looks good.",
        reviewWindowName: undefined,
      }),
    );
    // Must poke the poller so it processes handleMergePending next tick
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  it("hands the review body to the notes recorder without changing the CLEAN dispatch", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    const body = "Looks good.\n\nNon-blocking notes:\n- new latch cites no incident";
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return `${body}\nCLEAN`;
      return "{}";
    });

    poll("myproject");

    expect(recordReviewNotes).toHaveBeenCalledWith({
      project: "myproject", worker: "bold-ash", branch: "bold-ash", verdict: "clean", body,
    });
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("transitions to merge-pending when review returns FIXED", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Added missing tests.\nFIXED";
      return "{}";
    });

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    // The reviewed tip, including the reviewer's own fix, is what may merge.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending", mergeReadySha: "abc123" }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  it("records a durable lastReview snapshot at verdict dispatch", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", preReviewSha: "pre1234" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "Looks good.\nCLEAN" : "{}");

    poll("myproject");

    const lastReviewCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).lastReview !== undefined,
    );
    expect(lastReviewCall).toBeDefined();
    expect((lastReviewCall![2] as { lastReview: Record<string, unknown> }).lastReview).toMatchObject({
      verdict: "clean",
      preReviewSha: "pre1234",
      at: expect.any(Number),
    });
  });

  it("re-arms and alerts (does not silently strand) when force-push fails after review", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Looks good.\nCLEAN";
      return "{}";
    });
    vi.mocked(forcePushBranch).mockImplementation(() => { throw new Error("push failed"); });

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    // Re-arm rather than strand: pendingReviewAt set so handleWorking re-reviews
    // (retrying the push), review window cleared.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        reviewWindowName: undefined,
      }),
    );
    // A delayed poke guarantees the retry even with no other event, and the
    // operator is alerted (deduped) so a persistent failure is visible.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: "push-failed:myproject:bold-ash" }),
    );
  });

  it("transitions to failing when reviewer returns FAILED", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Fundamental architecture issue.\nFAILED";
      return "{}";
    });

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        reviewWindowName: undefined,
      }),
    );
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "review",
        worker: "bold-ash",
      }),
    );
  });

  it("puts the end of a FAILED report, where the blocker is, in the alert", () => {
    // Reviewers open with the rebase outcome and a list of what they fixed; the
    // blocker that made them fail comes last. A head cut showed only the preamble.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    const report = "Rebase skipped: `origin/main` is already an ancestor.\n\n"
      + "Fixed: ".padEnd(700, "a fix, ")
      + "\n\nRemaining blocker: the runner enables lab sessions without isolation.\n\n"
      + "FAILED — lab-session isolation remains unimplemented.";
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return report;
      return "{}";
    });

    poll("myproject");

    const alert = vi.mocked(addAlert).mock.calls.find(c => c[0].source === "review")?.[0];
    expect(alert?.message).toMatch(
      /^Reviewer could not fix issues for worker bold-ash: lab-session isolation remains unimplemented\.\n\n…/,
    );
    expect(alert?.message).toContain("Remaining blocker: the runner enables lab sessions without isolation.");
    expect(alert?.message).not.toContain("Rebase skipped");
  });

  it("stamps dispatch:failed:N on the bead when a bead-carrying worker's review fails", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, beadsDir: "/board/.beads",
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", bead: "gard-b1" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Cannot fix this.\nFAILED";
      return "{}";
    });
    vi.mocked(showBeads).mockReturnValue([
      { id: "gard-b1", title: "t", status: "in_progress", priority: 2, labels: ["dispatch:failed:1"] },
    ]);
    vi.mocked(addLabel).mockReturnValue(true);
    vi.mocked(removeLabel).mockReturnValue(true);

    poll("myproject");

    // The write runs against the project checkout (worktrees have no bd DB),
    // incremented max-wins from the bead's current labels, stragglers GC'd.
    const store = expect.objectContaining({ path: "/repo/myproject", beadsDir: "/board/.beads" });
    expect(showBeads).toHaveBeenCalledWith(store, ["gard-b1"]);
    expect(addLabel).toHaveBeenCalledWith(store, "gard-b1", "dispatch:failed:2");
    expect(removeLabel).toHaveBeenCalledWith(store, "gard-b1", "dispatch:failed:1");
    // One alert, with the bead folded into the message — not a second alert.
    expect(vi.mocked(addAlert).mock.calls.filter(c => c[0].source === "review")).toHaveLength(1);
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("gard-b1 marked dispatch:failed:2"),
      }),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failingReason: "code" }),
    );
  });

  it("makes no bd calls on a failed review when the worker carries no bead", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Cannot fix this.\nFAILED";
      return "{}";
    });

    poll("myproject");

    expect(showBeads).not.toHaveBeenCalled();
    expect(addLabel).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("a bead label-write failure does not change the failing transition", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", bead: "gard-b1" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Cannot fix this.\nFAILED";
      return "{}";
    });
    vi.mocked(showBeads).mockReturnValue([
      { id: "gard-b1", title: "t", status: "in_progress", priority: 2, labels: [] },
    ]);
    vi.mocked(addLabel).mockReturnValue(false);

    poll("myproject");

    // Best-effort: the breaker may fail open — the worker still parks in
    // failing and the alert still fires, naming the failed write.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failingReason: "code" }),
    );
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("gard-b1: dispatch:failed write failed"),
      }),
    );
  });

  it("parses verdict with trailing period (CLEAN.)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Looks good.\nCLEAN.";
      return "{}";
    });

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("parses verdict with trailing blank lines", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Looks good.\nCLEAN\n\n";
      return "{}";
    });

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("parses verdict that appears mid-output, not on the last line", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "Reviewed 3 findings.\nFIXED\nTSC CLEAN, VITEST 856/856";
      }
      return "{}";
    });

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("re-queues review when verdict is unparseable but reviewer committed work", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "TSC CLEAN, VITEST 856/856 (WAS 848 BEFORE THE 8 NEW TESTS)";
      }
      return "{}";
    });
    // Reviewer advanced HEAD past the pre-launch SHA.
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        unparseableReviewAt: expect.any(Number),
        reviewWindowName: undefined,
        preReviewSha: undefined,
      }),
    );
  });

  it("falls through to failing when unparseable verdict retry is already exhausted", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
        unparseableReviewAt: Date.now() - 1000,
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "still no verdict line";
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        // Pin failingSha so handleFailing's debounce gate refuses to retry the
        // same broken commit. Without this, the worker loops failing→working
        // every DEBOUNCE_MS forever when no new commits arrive.
        failingSha: "post789",
      }),
    );
  });

  it("retries with backoff when reviewer output ends in API Error: 500", () => {
    // Transient Anthropic API failure — reviewer never produced a verdict
    // because Claude itself was unavailable. Head is unchanged. The poller
    // should NOT transition to failing on the first attempt; it should
    // increment reviewRetryCount, set a backoff timestamp, and schedule a
    // delayed poke.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment. If it persists, check status.claude.com.";
      }
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        reviewRetryCount: 1,
        reviewRetryAt: expect.any(Number),
        reviewWindowName: undefined,
      }),
    );
    // Backoff scheduled, not immediate.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
    // Worker is not in failing.
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("auto-retries on a long backoff when the reviewer hits the Claude session limit", () => {
    // Quota cutoff (the operator's rolling window), NOT a transient API blip:
    // the reviewer produced no verdict and did not advance HEAD. Auto-retry on
    // the 15-min quota cadence so it self-heals when the window resets, rather
    // than hard-failing into unparseable-verdict.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result")
        ? "Reviewing…\nYou've hit your session limit · resets 3:40pm (America/Denver)"
        : "{}");
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456"); // reviewer did NOT advance HEAD
    vi.mocked(listUncommittedPaths).mockReturnValue(["unfinished.ts"]);

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "review-left-dirty:myproject:bold-ash",
    }));
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        quotaRetryCount: 1,
        reviewRetryAt: expect.any(Number),
        reviewWindowName: undefined,
      }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 900_000);
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
    // The alert names the reviewer's harness (Claude for the claude-code path)
    // and the extracted reset time, not a hardcoded "Claude ... window".
    const quotaAlert = vi.mocked(addAlert).mock.calls.find(
      c => String((c[0] as { dedupKey?: string }).dedupKey).startsWith("quota-review:"),
    );
    expect(quotaAlert).toBeDefined();
    const quotaMsg = String((quotaAlert![0] as { message: string }).message);
    expect(quotaMsg).toContain("Claude");
    expect(quotaMsg).toContain("3:40pm (America/Denver)");
  });

  it("parks in failing/quota after the quota retry budget is exhausted", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
        quotaRetryCount: 24, // at budget
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "You've hit your session limit · resets 3:40pm" : "{}");
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    const fields = failingCall![2] as Record<string, unknown>;
    expect(fields.failingReason).toBe("quota");
    expect(fields.quotaRetryCount).toBeUndefined();
  });

  it("dispatches a parsed verdict even when a session-limit line is present (parse-first, not quota)", () => {
    // A real verdict short-circuits BEFORE the quota detector, so a session-limit
    // line above a CLEAN verdict still merges — the detector can never trap a
    // verdict-emitting review.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result")
        ? "You've hit your session limit · resets 3pm\nCLEAN"
        : "{}");

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ quotaRetryCount: 1 }),
    );
  });

  it("takes the unparseable recovery (not quota) when the reviewer advanced HEAD before the cutoff", () => {
    // The !advanced guard: if the reviewer committed work before running out,
    // we do NOT relaunch on top of it — it falls through to the unparseable
    // force-push + re-queue path.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "You've hit your session limit · resets 3:40pm" : "{}");
    vi.mocked(getBranchHeadSha).mockReturnValue("post789"); // reviewer advanced HEAD

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ quotaRetryCount: 1 }),
    );
    const workingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash"
        && (c[2] as Record<string, unknown>).prState === "working"
        && (c[2] as Record<string, unknown>).unparseableReviewAt !== undefined,
    );
    expect(workingCall).toBeDefined();
  });

  it("a quota-retry relaunch does NOT re-increment the grow iteration counter (but still launches)", () => {
    // Same guard for grow: an inflated grow.iteration would make maybeAutoContinue
    // see the budget as spent and end the hardening loop several passes early once
    // the window resets and the review merges. The relaunch must still fire.
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "tall-fern",
        prState: "working",
        agentStatus: "idle",
        workflow: "grow",
        pendingReviewAt: Date.now(),
        quotaRetryCount: 2,
        reviewRetryAt: Date.now() - 1000,
        grow: { seed: "harden auth", iteration: 4, maxIterations: 5 },
      }),
    ]);

    poll("myproject");

    const iterWrite = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "tall-fern"
        && (c[2] as { grow?: { iteration?: number } }).grow?.iteration !== undefined,
    );
    expect(iterWrite).toBeUndefined();
    // The review still launches (grow uses the default prompt builder).
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "tall-fern",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  it("retries with backoff for a Codex reviewer whose transient error lands only in the stderr sidecar", () => {
    // Codex splits its streams: verdict -> stdout (result file), errors +
    // progress -> a stderr sidecar. On a transient backend error Codex
    // typically writes NOTHING to stdout, so rawOutput is null and the error is
    // ONLY in the sidecar. The transient-retry safety net must still engage,
    // which requires (a) not gating the check on rawOutput !== null, and (b)
    // reading the sidecar BEFORE cleanReviewFiles deletes it. The deletion-
    // tracking fs mock below guards both: if the sidecar were read after clean,
    // existsSync would return false and the worker would wrongly park in failing.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    const deleted = new Set<string>();
    vi.mocked(fs.unlinkSync).mockImplementation((p: unknown) => { deleted.add(String(p)); });
    // stdout result file is absent (rawOutput === null); only the sidecar exists.
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (deleted.has(s)) return false;
      return s.endsWith(".stderr");
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (deleted.has(s)) return "";
      if (s.endsWith(".stderr")) return "ERROR: 429 Too Many Requests - rate limit exceeded";
      return "{}";
    });
    // Head unchanged and remote unchanged, so neither the reviewer-committed-work
    // nor the worker-push recovery path fires — only the transient path can.
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("abc123");
    vi.mocked(listUncommittedPaths).mockReturnValue(["unfinished.ts"]);

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "review-left-dirty:myproject:bold-ash",
    }));
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        reviewRetryCount: 1,
        reviewRetryAt: expect.any(Number),
      }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("falls back to the first-party Opus reviewer immediately when a Codex reviewer is quota-blocked", () => {
    // A foreign reviewer's quota is a multi-day subscription window; waiting it
    // out (the claude-code 15-min ladder) would wedge the whole merge pipeline
    // for days. Operator decision 2026-07-16: fall back to Opus at once. Driven
    // by the real captured Codex stderr — usage limit, "try again at <date>",
    // stdout empty (the quota line lands only in the sidecar).
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    const deleted = new Set<string>();
    vi.mocked(fs.unlinkSync).mockImplementation((p: unknown) => { deleted.add(String(p)); });
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (deleted.has(s)) return false;
      return s.endsWith(".stderr"); // only the sidecar exists; stdout is empty
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (deleted.has(s)) return "";
      if (s.endsWith(".stderr")) {
        return "ERROR: You've hit your usage limit. Upgrade to Plus to continue using Codex "
          + "(https://chatgpt.com/explore/plus), or try again at Jul 31st, 2026 11:43 AM.";
      }
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");   // HEAD not advanced
    vi.mocked(getRemoteTrackingSha).mockReturnValue("abc123"); // remote not advanced

    poll("myproject");

    // Re-queued immediately on the fallback harness, NOT the 15-min quota ladder.
    expect(forcePushBranch).not.toHaveBeenCalled();
    const fallbackCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash"
        && (c[2] as Record<string, unknown>).reviewFallbackHarness === "claude-code",
    );
    expect(fallbackCall).toBeDefined();
    const fields = fallbackCall![2] as Record<string, unknown>;
    expect(fields.prState).toBe("working");
    expect(fields.pendingReviewAt).toEqual(expect.any(Number));
    expect(fields.quotaRetryCount).toBeUndefined(); // not the wait-it-out path
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
    // Warn alert names the quota-blocked harness (Codex) + the reset, deduped,
    // and says it fell back to Opus.
    const alert = vi.mocked(addAlert).mock.calls.find(
      c => String((c[0] as { dedupKey?: string }).dedupKey).startsWith("quota-fallback:"),
    );
    expect(alert).toBeDefined();
    const spec = alert![0] as { level: string; message: string };
    expect(spec.level).toBe("warn");
    expect(spec.message).toContain("Codex");
    expect(spec.message).toContain("Jul 31st, 2026 11:43 AM");
    expect(spec.message).toContain("Opus");
  });

  // The reviewer role resolves from live config, and the ⌥i reviewer row
  // rewrites the worker's crew by design while a review may be running. Read
  // back at classification time, it treated a Codex quota cutoff as a Claude
  // run with empty output: an unparseable review instead of the Opus fallback.
  it("classifies a reviewer's output by the harness it was launched on", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("reviewing");

    // The reviewer moves back to Claude; the Codex reviewer then hits its usage
    // limit, which it writes only to stderr.
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject" } as ReturnType<typeof tryGetProject>);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).endsWith(".stderr"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).endsWith(".stderr")
        ? "ERROR: You've hit your usage limit. Upgrade to Plus to continue using Codex "
          + "(https://chatgpt.com/explore/plus), or try again at Jul 31st, 2026 11:43 AM."
        : "{}");
    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", reviewFallbackHarness: "claude-code",
    });
  });

  it("waits out the 15-min ladder (naming Claude) when the Opus fallback ALSO hits quota", () => {
    // The configured reviewer is codex, but a prior quota fallback is active
    // (reviewFallbackHarness set), so THIS review already ran on claude-code/Opus.
    // If the operator's own Claude window is ALSO exhausted there is no stronger
    // fallback — wait it out on the flat 15-min ladder, and name Claude (the
    // harness that actually hit quota), not codex.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
        reviewFallbackHarness: "claude-code",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    // claude-code merges stderr into the result file (2>&1) — quota line on stdout.
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result")
        ? "Reviewing…\nYou've hit your session limit · resets 3:40pm (America/Denver)"
        : "{}");
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("abc123");

    poll("myproject");

    // The 15-min quota ladder, NOT another fallback (already fell back once).
    const quotaCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).quotaRetryCount === 1,
    );
    expect(quotaCall).toBeDefined();
    expect((quotaCall![2] as Record<string, unknown>).prState).toBe("working");
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 900_000);
    // The working-retry transition does NOT clear the fallback flag: it persists
    // on the entry so each quota retry re-uses the Opus fallback.
    expect((quotaCall![2] as Record<string, unknown>).reviewFallbackHarness).toBeUndefined();
    // No second fallback alert — this is the wait, not another downgrade.
    expect(vi.mocked(addAlert).mock.calls.some(
      c => String((c[0] as { dedupKey?: string }).dedupKey).startsWith("quota-fallback:"),
    )).toBe(false);
    // Alert names Claude (the fallback that hit quota), not codex.
    const alert = vi.mocked(addAlert).mock.calls.find(
      c => String((c[0] as { dedupKey?: string }).dedupKey).startsWith("quota-review:"),
    );
    expect(alert).toBeDefined();
    const msg = String((alert![0] as { message: string }).message);
    expect(msg).toContain("Claude");
    expect(msg).not.toContain("Codex");
    expect(msg).toContain("3:40pm (America/Denver)");
  });

  it("launchReview pins the fallback review to claude-code/Opus, ignoring the quota-blocked Codex reviewer", () => {
    // The load-bearing half of the fallback: once handleQuotaFallbackReview has
    // stamped reviewFallbackHarness, the NEXT launchReview must pin this cycle
    // to the first-party Opus safety net (claude-code + opus), regardless of the
    // configured foreign reviewer (codex) that is still quota-blocked. Without
    // the override, resolveReviewRole would relaunch on codex and re-hit quota.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "working",
        agentStatus: "idle",
        pendingReviewAt: Date.now(),
        reviewFallbackHarness: "claude-code",
      }),
    ]);

    poll("myproject");

    const reviewLaunch = vi.mocked(newDashboardWindow).mock.calls.find(
      c => String(c[0]).includes("review"),
    );
    expect(reviewLaunch).toBeDefined();
    // claude-code/Opus, NOT a `codex exec` launch for the configured reviewer.
    const cmd = String(reviewLaunch![5]);
    expect(cmd).toContain("--model opus");
    expect(cmd).not.toContain("codex");
    // The relaunch re-reviews the same commits — the transition to reviewing
    // still fires (isRetryRelaunch keys off reviewFallbackHarness, so a
    // grow iteration counter would not advance here).
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "reviewing" }),
    );
    // Its output is then read as the fallback's, not the configured Codex's.
    expect(findWorkerByName("myproject", "bold-ash")?.headlessHarness).toBe("claude-code");
  });

  it("transitions to failing with reason transient-review after the budget is exhausted", () => {
    // Three prior attempts already burned; this is attempt #4 and it should
    // escalate to failing with failingReason="transient-review" instead of
    // continuing to retry forever.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
        reviewRetryCount: 3,
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return `API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`;
      }
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failingReason: "transient-review",
        failingSha: "pre456",
        reviewRetryCount: undefined,
        reviewRetryAt: undefined,
      }),
    );
  });

  it("routes non-transient unparseable output to the unparseable retry (not the transient path)", () => {
    // Garbled reviewer output that doesn't match a transient API-error pattern
    // must go through the unparseable-verdict path, NOT the transient one. With
    // head unchanged and retry budget remaining, that path now auto-retries on a
    // short backoff instead of failing immediately (a verdict-less reviewer that
    // committed nothing is a benign flake, so give it a fresh run first).
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "reviewer wrote a long body but forgot the verdict line";
      }
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        unparseableRetryCount: 1,
        reviewRetryAt: expect.any(Number),
      }),
    );
    // Not misrouted to the transient path...
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ reviewRetryCount: 1 }),
    );
    // ...and not an immediate failing.
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("recovers an unparseable verdict via the Haiku fallback and dispatches instead of re-reviewing", () => {
    // The reviewer reached a conclusion but didn't format the token (the
    // operator's screenshot: a prose tail). parseLastLineVerdict returns null,
    // but before re-reviewing, the Haiku classifier reads the reviewer's output
    // and recovers CLEAN — so the worker dispatches to merge-pending (force-push
    // + merge), NOT the unparseable re-review/backoff.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "Reviewed the diff and reran the suite.\n"
          + "Final suite is green (2609 unit + 103 integration, lint clean).";
      }
      return "{}";
    });
    // CLEAN dispatch's stale-verdict guard compares remote vs lastSeenSha; keep
    // them equal so it doesn't reset to working on a phantom worker push.
    vi.mocked(getRemoteTrackingSha).mockReturnValue("abc123");
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");
    vi.mocked(extractReviewVerdict).mockReturnValue("CLEAN");
    vi.mocked(listUncommittedPaths).mockReturnValue(["build.log"]);

    poll("myproject");

    expect(extractReviewVerdict).toHaveBeenCalledOnce();
    expect(addAlert).not.toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "review-left-dirty:myproject:bold-ash",
    }));
    // Recovered verdict dispatched through the normal CLEAN path.
    expect(forcePushBranch).toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        lastReview: expect.objectContaining({ verdict: "clean" }),
      }),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
    // Not the unparseable re-review path.
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ unparseableRetryCount: expect.any(Number) }),
    );
  });

  it("auto-retries a no-commit unparseable verdict on a bounded backoff (the observed reviewer flake)", () => {
    // The concrete failure this path guards: a benign review where the reviewer
    // ended its turn with a filler sentence ("I'll wait for the workflow result
    // before rendering the verdict.") instead of a standalone CLEAN/FIXED/FAILED
    // token, having committed nothing. The reviewed diff is fine; the reviewer
    // just failed to verbalize. It must NOT drop straight to `failing` (which
    // needs a manual `garden kick`) — it should re-review on a short backoff.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "Kicked off 4 dimensions x independent skeptic verification.\nI'll wait for the workflow result before rendering the verdict.";
      }
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456"); // reviewer committed nothing

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        unparseableRetryCount: 1,
        reviewRetryAt: expect.any(Number),
        reviewWindowName: undefined,
      }),
    );
    // Backoff scheduled, not immediate; worker is not in failing.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 15_000);
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("alerts when a verdict-less reviewer leaves uncommitted edits the retry cannot launch over", () => {
    // vast-sure-jay, 2026-12-08: the reviewer edited five tracked files, left
    // them uncommitted and ended with an empty result. The no-commit retry
    // re-queued the review, and every later poll deferred it on the dirty tree
    // for 20+ minutes with no alert.
    const uncommitted = ["DESIGN.md", "rules.md", "src/dashboard/prompts.ts",
      "test/prompts.test.ts", "test/__snapshots__/prompts.test.ts.snap"];
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        agentStatus: "idle",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: Date.now() - 12 * 60_000,
        lastSeenSha: "abc123",
        preReviewSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "" : "{}");
    vi.mocked(isWorktreeDirty).mockReturnValue(true);
    vi.mocked(listUncommittedPaths).mockReturnValue(uncommitted);

    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), unparseableRetryCount: 1,
    });
    const leftDirty = { dedupKey: "review-left-dirty:myproject:bold-ash" };
    expect(addAlert).toHaveBeenCalledTimes(1);
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      ...leftDirty, level: "warn", worker: "bold-ash",
      message: expect.stringContaining("DESIGN.md, rules.md, src/dashboard/prompts.ts, test/prompts.test.ts, "
        + "test/__snapshots__/prompts.test.ts.snap"),
    }));
    // Uncommitted paths after a per-phase review can be the base's source that
    // the proof drill restores, and committing those would undo the fix.
    expect(vi.mocked(addAlert).mock.calls[0]![0].message).toContain(
      "Read the diff before committing: the reviewer's proof drill puts the base's version of source files in the worktree.",
    );

    // The retry's backoff has passed; each later poll defers on the dirty tree,
    // which the deferral exists to do, and repeats no alert of its own.
    vi.mocked(addAlert).mockClear();
    vi.mocked(newDashboardWindow).mockClear();
    updateWorkerFields("myproject", "bold-ash", { reviewRetryAt: Date.now() - 1 });
    poll("myproject");
    poll("myproject");

    expect(newDashboardWindow).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), reviewBlockedReason: "dirty",
    });
    expect(addAlert).not.toHaveBeenCalled();
  });

  it("raises no left-dirty alert when the verdict-less reviewer left the tree clean", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        reviewStartedAt: Date.now() - 12 * 60_000,
        lastSeenSha: "abc123",
        preReviewSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "" : "{}");
    vi.mocked(listUncommittedPaths).mockReturnValue([]);

    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({ unparseableRetryCount: 1 });
    expect(addAlert).not.toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "review-left-dirty:myproject:bold-ash",
    }));
  });

  it("auto-retries a SECOND no-commit unparseable verdict before failing (budget 2, not 1)", () => {
    // Boundary guard for MAX_UNPARSEABLE_REVIEW_RETRIES=2: a worker that already
    // spent one retry (unparseableRetryCount=1) must retry AGAIN (to 2), not park
    // in failing. This prior-count is the only value that distinguishes a budget
    // of 2 from a budget of 1 — without it, an off-by-one (`<=` -> `<`) that
    // silently halves the advertised budget would pass every other test.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
        unparseableRetryCount: 1, // one retry already spent; one remains
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "Still deliberating.\nI'll fold in the sub-agent results next turn.";
      }
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456"); // reviewer committed nothing

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        unparseableRetryCount: 2,
        reviewRetryAt: expect.any(Number),
      }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 15_000);
    // Still under budget — must NOT escalate to failing yet.
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("a no-commit unparseable retry relaunch does NOT re-increment the grow iteration counter", () => {
    // Same guard as the transient/quota retries: an unparseable retry re-reviews
    // the SAME commits (the reviewer emitted no verdict and did no work), so
    // launchReview must not treat it as a fresh iteration. unparseableRetryCount
    // marks the retry.
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "swift-vine",
        prState: "working",
        agentStatus: "idle",
        workflow: "grow",
        pendingReviewAt: Date.now(),
        unparseableRetryCount: 1,
        reviewRetryAt: Date.now() - 1000, // backoff already elapsed
        grow: { seed: "harden", iteration: 20, maxIterations: 30 },
      }),
    ]);

    poll("myproject");

    // No iteration write of any value: the relaunch reviews iteration 20 again.
    const iterWrite = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "swift-vine"
        && (c[2] as { grow?: { iteration?: number } }).grow?.iteration !== undefined,
    );
    expect(iterWrite).toBeUndefined();
    // The review still launches.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "swift-vine",
      expect.objectContaining({ prState: "reviewing" }),
    );
  });

  it("falls through to unparseable-verdict retry when reviewer committed work even if tail looks transient", () => {
    // Defensive: the unparseable-verdict retry path handles the case where
    // the reviewer rebased + committed fixes before crashing. Even if the
    // tail matches a transient pattern, we must not re-launch the same
    // review on top of unpushed reviewer work — handleUnparseableReview
    // force-pushes and re-queues exactly one review.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) {
        return "API Error: 500 server-side issue";
      }
      return "{}";
    });
    // Head HAS advanced — reviewer committed fixes before the API blew up.
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        unparseableReviewAt: expect.any(Number),
      }),
    );
  });

  it("parks in failing/unparseable-verdict once the no-commit retry budget is exhausted (kick-recoverable)", () => {
    // The reviewer made no commits (HEAD unchanged) and the auto-retry budget is
    // already spent (unparseableRetryCount at MAX_UNPARSEABLE_REVIEW_RETRIES=2).
    // Now it must escalate to `failing` with failingReason="unparseable-verdict"
    // — the kick-recoverable reason (kick.ts REVIEW_SIDE_FAILING_REASONS) — and
    // clear the counter so a `garden kick` starts a clean cycle.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "pre456",
        unparseableRetryCount: 2, // at budget
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "something went wrong";
      return "{}";
    });
    // HEAD still at the pre-review SHA — reviewer did nothing.
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        failingReason: "unparseable-verdict",
        // Pin failingSha so handleFailing's debounce gate refuses to retry.
        failingSha: "pre456",
        // Counter cleared so a kick re-queue starts fresh.
        unparseableRetryCount: undefined,
      }),
    );
  });

  it("auto-retries (then fails) when the review result file is missing entirely", () => {
    // A missing result file means the reviewer process left no trace — it died
    // or was killed before writing any output. That is a reviewer flake, not a
    // code failure, so with retry budget remaining it re-queues on the backoff
    // (rather than dropping the worker straight into failing as it used to).
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123" }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        unparseableRetryCount: 1,
        reviewRetryAt: expect.any(Number),
        reviewWindowName: undefined,
      }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 15_000);
  });

  it("puts a reviewer that left no output within a minute of launch on the transient ladder", () => {
    // The 2026-11-29 burst: Codex reviews exited ~0.3s after launch. That is a
    // launch-time fault, not a reviewer that failed to verbalize, so it waits
    // out the 30s/2m/5m ladder instead of the 2x15s unparseable retry.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", reviewStartedAt: Date.now() - 2_000 }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        reviewRetryCount: 1,
        reviewRetryAt: expect.any(Number),
      }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
  });

  it("keeps a reviewer that ran for minutes and left no output on the unparseable retry", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", reviewStartedAt: Date.now() - 5 * 60_000 }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working", unparseableRetryCount: 1 }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 15_000);
  });

  it("keeps a codex reviewer that exited at launch with a non-transient stderr on the unparseable retry", () => {
    // Its sidecar says why it exited (a config error), so it left output: waiting
    // will not fix it, and the transient ladder is only for a silent launch death.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", reviewStartedAt: Date.now() - 2_000 }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).endsWith(".stderr"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).endsWith(".stderr")
        ? "Error: failed to load configuration: unknown field `foo`"
        : "{}",
    );

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working", unparseableRetryCount: 1 }),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ reviewRetryCount: 1 }),
    );
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 15_000);
  });

  it("names the reviewer harness when launch failures exhaust the transient ladder", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", reviewStartedAt: Date.now() - 1_000, reviewRetryCount: 3 }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failingReason: "transient-review" }),
    );
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      message: "Review for worker bold-ash failed 3 times on transient Codex reviewer errors "
        + "(backend errors, or the reviewer exiting at launch with no output). "
        + "Run `garden kick bold-ash` once it recovers.",
    }));
  });

  it("transitions to failing when the review result file is missing and the retry budget is spent", () => {
    // Budget-exhaustion companion to the missing-file retry above: once the
    // no-commit retries are used up, a persistently-absent result file escalates
    // to failing/unparseable-verdict (kick-recoverable).
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", unparseableRetryCount: 2 }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        failingReason: "unparseable-verdict",
        reviewWindowName: undefined,
      }),
    );
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      message: "Review failed for worker bold-ash: the Claude reviewer ended without a verdict. "
        + "It wrote no output at all.",
    }));
  });

  it("names the codex reviewer and quotes its stderr when it parks without a verdict", () => {
    // The 2026-11-29 burst: codex reviewers died at launch, the alert blamed
    // "Claude", and the stderr sidecar that held the reason was deleted unread.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { reviewer: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123", preReviewSha: "pre456", unparseableRetryCount: 2 }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    const deleted = new Set<string>();
    vi.mocked(fs.unlinkSync).mockImplementation((p: unknown) => { deleted.add(String(p)); });
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      !deleted.has(String(p)) && String(p).endsWith(".stderr"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (deleted.has(s)) return "";
      if (s.endsWith(".stderr")) return "Error: failed to load configuration: unknown field `foo`";
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("abc123");

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      message: "Review failed for worker bold-ash: the Codex reviewer ended without a verdict. "
        + "Its last output:\nError: failed to load configuration: unknown field `foo`",
    }));
  });

  it("aborts review when worker pushes new commits after reviewer exits", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "old-sha" }),
    ]);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("newer-sha");
    // Reviewer window has exited; SHA change with NO result file is therefore
    // a genuine worker push (the reviewer left no trace of completion).
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockReturnValue(false); // no review-result file
    vi.mocked(getCommitSummary).mockReturnValue("abc123 new work");

    poll("myproject");

    const call = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(call).toBeDefined();
    const fields = call![2] as Record<string, unknown>;
    expect(fields.reviewWindowName).toBeUndefined();
    // pendingReviewAt must be set so handleWorking launches a fresh review —
    // without this repair, the worker would stall in `working` with no poke.
    expect(fields.pendingReviewAt).toEqual(expect.any(Number));
    expect(fields.resolveAttempts).toBe(0);
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  it("does NOT reset to working when SHA changes but reviewer window is still alive", () => {
    // Race-fix regression: a mid-session reviewer push changes origin/<branch>
    // before the reviewer exits. We must attribute that to the reviewer, not
    // the worker — otherwise the reviewer's own progress wrongly kills review.
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "old-sha" }),
    ]);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("newer-sha");
    vi.mocked(windowExists).mockReturnValue(true); // reviewer still running

    poll("myproject");

    const resetCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(resetCall).toBeUndefined();
  });

  it("dispatches FIXED verdict when reviewer pushed its fix and exited (no false worker-pushed reset)", () => {
    // Regression for the stuck-loop seen on west-old-reef (2026-05-20):
    // reviewer pushed a FIXED commit, exited; handleReviewing saw window-gone
    // + remoteSha != lastSeenSha and reset to "working", silently dropping the
    // FIXED verdict and looping the review until the reviewer happened to
    // converge on no-op. The verdict file must be consulted FIRST so the
    // reviewer's own push is dispatched, not misattributed.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "pre-fix-sha",
      }),
    ]);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("reviewer-fix-sha"); // reviewer's own push
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Fixed SSR hydration.\nFIXED";
      return "{}";
    });

    poll("myproject");

    // FIXED → force-push + merge-pending. NOT the worker-pushed reset path.
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
    const resetCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(resetCall).toBeUndefined();
  });

  it("resets to working when a worker pushed new commits during a CLEAN review (stale verdict)", () => {
    // The reviewer found nothing to change (CLEAN) so it pushed nothing — yet
    // origin advanced past the reviewed SHA. That advance is the worker's own
    // mid-review push; force-pushing a CLEAN stamp onto it would merge
    // never-reviewed code. The verdict must be discarded and the new commits
    // re-reviewed. (Contrast west-old-reef above: a FIXED reviewer-push is
    // SHA-indistinguishable and must still dispatch, so the guard is CLEAN-only.)
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "reviewed-sha",
      }),
    ]);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("worker-pushed-sha");
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "Looks good.\nCLEAN" : "{}",
    );
    vi.mocked(getCommitSummary).mockReturnValue("worker-pushed-sha new work");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    const mergePendingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "merge-pending",
    );
    expect(mergePendingCall).toBeUndefined();
    const resetCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(resetCall).toBeDefined();
    expect((resetCall![2] as Record<string, unknown>).pendingReviewAt).toEqual(expect.any(Number));
  });

  it("dispatches CLEAN when the remote SHA is unreadable (fail-open, no false reset)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "reviewed-sha",
      }),
    ]);
    vi.mocked(getRemoteTrackingSha).mockReturnValue(null);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "Looks good.\nCLEAN" : "{}",
    );

    poll("myproject");

    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("omits pendingReviewAt on worker-push reset when no commits are ahead of base", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "old-sha" }),
    ]);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("newer-sha");
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(getCommitSummary).mockReturnValue(""); // no commits ahead of base

    poll("myproject");

    const call = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(call).toBeDefined();
    const fields = call![2] as Record<string, unknown>;
    // No commits means no work to review — don't set pendingReviewAt.
    expect(fields.pendingReviewAt).toBeUndefined();
  });
});

describe("poll — holistic final review (interposed whole-task review)", () => {
  // The interposed final review (poller-holistic-review.ts) reuses the
  // `reviewing` state with holisticFinalActive set. handleReviewing branches to
  // handleHolisticFinalReview, whose disposition differs from a per-phase verdict:
  // shadow surfaces findings and finalizes done, a fix rides the merge gate,
  // FAILED parks in failing, and any no-commit outcome finalizes done.
  function setHolistic(over: Partial<WorkerEntry>): void {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        reviewWindowName: "_myproject-review-bold-ash",
        holisticFinalActive: true,
        reviewStartedAt: Date.now(),
        mergeCount: 3,
        lastSeenSha: "abc123",
        ...over,
      }),
    ]);
    // Review window gone (reviewer finished its turn); everything else exists.
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
  }
  function reviewResult(body: string): void {
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? body : "{}");
  }

  it("stays in reviewing while the reviewer window is still alive", () => {
    setHolistic({ holisticReviewMode: "fix" });
    vi.mocked(windowExists).mockReturnValue(true); // review window still exists
    poll("myproject");
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(registryMock.findWorkerByName("myproject", "bold-ash")!.prState).toBe("reviewing");
  });

  it("cancels the holistic pass when the worker edited the worktree mid-review", () => {
    // The whole-task pass shares the worker's worktree, so a mid-review edit
    // cancels it the same way as a per-phase review — with the holistic
    // markers cleared so a later re-entry into reviewing routes to the
    // per-phase reviewer. The gate re-evaluates at the next terminal state.
    setHolistic({ holisticReviewMode: "fix", reviewInterruptedAt: Date.now() });
    vi.mocked(windowExists).mockReturnValue(true); // reviewer still live

    poll("myproject");

    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-review-bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        reviewInterruptedAt: undefined,
        holisticFinalActive: undefined,
        holisticReviewMode: undefined,
      }),
    );
    expect(forcePushBranch).not.toHaveBeenCalled();
  });

  it("shadow mode: surfaces findings as an alert and finalizes done (never merges)", () => {
    setHolistic({ holisticReviewMode: "shadow" });
    reviewResult("Phase 1 added X; phase 3 orphaned it.\nFAILED");
    poll("myproject");
    // Shadow is analysis-only: no push, no merge, and the FAILED verdict does
    // not fail the worker — it just reports.
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("Holistic review FINDINGS"),
    }));
    const after = registryMock.findWorkerByName("myproject", "bold-ash")!;
    expect(after.prState).toBe("done");
    expect(after.holisticFinalActive).toBeUndefined();
    expect(after.holisticReviewedThroughMergeCount).toBe(3);
  });

  it("fix mode CLEAN (no commit): finalizes done without merging", () => {
    // preReviewSha == the mocked head SHA ("abc123") → the reviewer committed
    // nothing, so a CLEAN verdict just finalizes the worker.
    setHolistic({ holisticReviewMode: "fix", preReviewSha: "abc123" });
    reviewResult("No cross-phase defects.\nCLEAN");
    poll("myproject");
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
    const after = registryMock.findWorkerByName("myproject", "bold-ash")!;
    expect(after.prState).toBe("done");
    expect(after.holisticFinalActive).toBeUndefined();
    expect(after.holisticReviewedThroughMergeCount).toBe(3);
  });

  it("fix mode, no verdict: alerts when the reviewer left uncommitted edits, and still finalizes done", () => {
    // The best-effort finalize is right for a task whose phases already merged,
    // but the half-applied cross-phase fix then sits in a `done` worker's tree
    // with nothing but a log line: the same leftover that stalled
    // vast-sure-jay's per-phase retry on 2026-12-08, minus the stall.
    setHolistic({ holisticReviewMode: "fix", preReviewSha: "abc123" });
    reviewResult("");
    vi.mocked(listUncommittedPaths).mockReturnValue(["src/a.ts", "test/a.test.ts"]);

    poll("myproject");

    expect(registryMock.findWorkerByName("myproject", "bold-ash")!.prState).toBe("done");
    expect(addAlert).toHaveBeenCalledTimes(1);
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn", worker: "bold-ash",
      dedupKey: "holistic-left-dirty:myproject:bold-ash",
      message: expect.stringContaining("src/a.ts, test/a.test.ts"),
    }));
    expect(vi.mocked(addAlert).mock.calls[0]![0].message).toContain("is done with them still there");
  });

  it("fix mode: raises no left-dirty alert for a clean tree or a reviewer that gave its verdict", () => {
    setHolistic({ holisticReviewMode: "fix", preReviewSha: "abc123" });
    reviewResult("");
    poll("myproject");
    expect(addAlert).not.toHaveBeenCalled();

    setHolistic({ holisticReviewMode: "fix", preReviewSha: "abc123" });
    reviewResult("No cross-phase defects.\nCLEAN");
    vi.mocked(listUncommittedPaths).mockReturnValue(["coverage.tmp"]);
    poll("myproject");
    expect(addAlert).not.toHaveBeenCalled();
  });

  it("fix mode: forwards the reviewer's non-blocking notes and still finalizes done", () => {
    setHolistic({ holisticReviewMode: "fix", preReviewSha: "abc123" });
    const body = "Coherent.\nNon-blocking notes:\n- phase 2 added an unneeded guard";
    reviewResult(`${body}\nCLEAN`);
    poll("myproject");
    expect(recordReviewNotes).toHaveBeenCalledWith({
      project: "myproject", worker: "bold-ash", branch: "bold-ash", verdict: "clean", body,
    });
    expect(registryMock.findWorkerByName("myproject", "bold-ash")!.prState).toBe("done");
  });

  it("fix mode FIXED with a commit: force-pushes, rides the merge gate, marker persists", () => {
    // preReviewSha differs from the mocked head SHA ("abc123") → a fix landed.
    setHolistic({ holisticReviewMode: "fix", preReviewSha: "pre0000" });
    reviewResult("Removed dead code a later phase orphaned.\nFIXED");
    poll("myproject");
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    const call = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "merge-pending",
    );
    expect(call).toBeDefined();
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
    // holisticFinalActive rides merge-pending so transitionToTerminal finalizes
    // the fix merge straight to done (guard bumped, no auto-continue).
    expect(registryMock.findWorkerByName("myproject", "bold-ash")!.holisticFinalActive).toBe(true);
  });

  it("FAILED verdict (fix mode): parks in failing on an unfixable cross-phase defect", () => {
    setHolistic({ holisticReviewMode: "fix", preReviewSha: "abc123" });
    reviewResult("Phase 2 broke a contract phase 4 relies on.\nFAILED");
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "error",
      message: expect.stringContaining("could not fix a cross-phase defect"),
    }));
    const after = registryMock.findWorkerByName("myproject", "bold-ash")!;
    expect(after.prState).toBe("failing");
    expect(after.failingReason).toBe("code");
    expect(after.holisticFinalActive).toBeUndefined();
    expect(after.holisticReviewedThroughMergeCount).toBe(3);
  });

  it("timeout: parks in failing and clears the holistic markers (no misroute on re-open)", () => {
    // Reviewer window still alive past the 120-min cap → handleReviewTimeout.
    // The shared timeout path must clear holisticFinalActive/holisticReviewMode
    // so a later failing → working → reviewing re-open is routed to the
    // per-phase reviewer, not misrouted back to handleHolisticFinalReview.
    setHolistic({
      holisticReviewMode: "fix",
      reviewStartedAt: Date.now() - 2 * 60 * 60 * 1000 - 60_000,
    });
    vi.mocked(windowExists).mockReturnValue(true); // window alive = timeout, not completion
    poll("myproject");
    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-review-bold-ash");
    const after = registryMock.findWorkerByName("myproject", "bold-ash")!;
    expect(after.prState).toBe("failing");
    expect(after.holisticFinalActive).toBeUndefined();
    expect(after.holisticReviewMode).toBeUndefined();
  });
});

describe("poll — merge-pending state", () => {
  it("merges when rebase is clean", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    // Onto the tip origin reported, not a tracking ref a worker can rewrite.
    expect(remoteTipSha).toHaveBeenCalledWith("/repo/myproject", "main");
    expect(rebaseBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "main", "base000");
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(mergeToBase).toHaveBeenCalledWith("/repo/myproject", "bold-ash", "main", { project: "myproject", worker: "bold-ash" });
    expect(deleteRemoteBranch).toHaveBeenCalledWith("/repo/myproject", "bold-ash", { project: "myproject", worker: "bold-ash" });
    expect(fastForwardBase).toHaveBeenCalledWith("/repo/myproject", "main", { project: "myproject", worker: "bold-ash" });
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "merged",
        mergedAt: expect.any(String),
        failCount: 0,
        mergePendingAt: undefined,
        // Both per-merge-cycle budgets reset on a successful merge so a
        // multi-phase worker's next cycle starts fresh (the ci-fix half was
        // previously leaking across the worker's lifetime).
        resolveAttempts: 0,
        ciFixAttempts: 0,
      }),
    );
  });

  // Merge-pending can last minutes (CI, the serial queue). A worker prompted in
  // that window commits work no reviewer saw, and it used to merge anyway.
  it("sends commits made after the verdict back to review instead of merging them", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        mergeReadySha: "reviewed1",
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("postverdict2");

    poll("myproject");

    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working", pendingReviewAt: expect.any(Number), mergePendingAt: undefined }),
    );
  });

  // The verdict poll reads the entry once, when it starts. An edit and commit the
  // worker makes while that poll is still dispatching (the Haiku fallback alone
  // can hold it for 45 s) is recorded by the hook, but after that read, and the
  // mergeReadySha the dispatch then stamps names the worker's new commit.
  it("does not merge a commit the worker made while the verdict was being dispatched", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        agentStatus: "idle",
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
        preReviewSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "Reviewed the diff; the suite is green." : "{}");
    vi.mocked(extractReviewVerdict).mockImplementation(() => {
      // Mid-call: the prompted worker's Edit is recorded and its commit lands.
      updateWorkerFields("myproject", "bold-ash", { reviewInterruptedAt: Date.now() });
      vi.mocked(getBranchHeadSha).mockReturnValue("worker789");
      return "CLEAN";
    });

    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "merge-pending", mergeReadySha: "worker789",
    });

    // The worker's turn is over; the next pass reaches the merge queue.
    poll("myproject");

    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), reviewInterruptedAt: undefined,
    });
  });

  // The hook marks an edit made while the verdict waits to merge. It moves no
  // HEAD when it is not committed, and cleanWorktree would discard it.
  it("sends a worker back when it edited after the verdict without committing", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "asking",
        mergePendingAt: new Date(Date.now() - 60_000).toISOString(),
        mergeReadySha: "abc123",
        reviewInterruptedAt: Date.now() - 5_000,
      }),
    ]);

    poll("myproject");

    expect(cleanWorktree).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), reviewInterruptedAt: undefined,
    });
  });

  it("refreshes the base through the bounded fetch before merging, and warns when it times out", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "merge-pending", mergePendingAt: new Date(Date.now() - 1000).toISOString() }),
    ]);
    vi.mocked(fetchBaseBranch).mockImplementation(() => {
      throw Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT", signal: "SIGTERM" });
    });
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(fetchBaseBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "main");
    expect(log.warn).toHaveBeenCalledWith("poller", "fetch before merge timed out", expect.anything());
    // A failed fetch is not fatal: the merge proceeds on the base it has.
    expect(mergeToBase).toHaveBeenCalled();
  });

  // Without a tip from origin that the fetch brought in, nothing local names
  // the base that a worker could not have written. The queue then does not
  // rebase at all, and mergeToBase's own fast-forward check against origin
  // decides whether the branch can land.
  it.each([
    ["origin does not answer", () => vi.mocked(remoteTipSha).mockImplementation(() => {
      throw new Error("fatal: unable to access origin");
    })],
    ["origin has no base branch", () => vi.mocked(remoteTipSha).mockReturnValue(null)],
    ["the fetch did not bring origin's tip in", () => vi.mocked(commitExists).mockReturnValue(false)],
  ])("skips the rebase, not the merge, when %s", (_label, arrange) => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "merge-pending", mergePendingAt: new Date(Date.now() - 1000).toISOString() }),
    ]);
    arrange();
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith("poller", "origin base tip unknown; rebase skipped", expect.anything());
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(mergeToBase).toHaveBeenCalled();
  });

  it("wakes another pass after a merge, so a sibling queued behind it merges next", () => {
    // Merges are serial: the pass that merged the older worker skipped the
    // newer one. Garden's own push no longer runs the worktree's pre-push poll
    // trigger, so the merge path has to wake that next pass itself.
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "calm-bay", worktreePath: "/tmp/wt/myproject/calm-bay", branchName: "calm-bay",
        prState: "merge-pending", mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
      makeWorker({ prState: "merge-pending", mergePendingAt: new Date(Date.now() - 5000).toISOString() }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalledTimes(1);
    expect(mergeToBase).toHaveBeenCalledWith("/repo/myproject", "bold-ash", "main", expect.anything());
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  // wolf, 2026-09-23: stark-dense-oath went merge-pending, was prompted, and
  // stayed mid-turn for 90 min. green-gaunt-bolt reached merge-pending behind it
  // and waited 43 min, though nothing stopped it merging: the older worker's own
  // deferral held the whole queue.
  it("merges a younger worker past an older one whose agent is mid-turn", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "stark-dense-oath", worktreePath: "/tmp/wt/myproject/stark-dense-oath", branchName: "stark-dense-oath",
        prState: "merge-pending", agentStatus: "working",
        mergePendingAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      }),
      makeWorker({
        name: "green-gaunt-bolt", worktreePath: "/tmp/wt/myproject/green-gaunt-bolt", branchName: "green-gaunt-bolt",
        prState: "merge-pending", agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalledTimes(1);
    expect(mergeToBase).toHaveBeenCalledWith("/repo/myproject", "green-gaunt-bolt", "main", expect.anything());
    // The busy worker keeps its place: it goes first once its turn ends.
    expect(findWorkerByName("myproject", "stark-dense-oath")).toMatchObject({
      prState: "merge-pending", mergePendingAt: expect.any(String),
    });
    // The configured log level drops debug, so a defer logged there left no trace.
    expect(log.info).toHaveBeenCalledWith("poller", "merge deferred: worker active in worktree", {
      worker: "stark-dense-oath",
      data: { project: "myproject" },
    });
  });

  // An older worker deferring at its CI gate still holds every younger merge,
  // and the held merges logged nothing, so a stalled queue showed only the
  // head's CI lines. Each hold is logged once, naming the head of the queue.
  describe("a merge held behind an older worker", () => {
    const HELD = "merge held behind an older worker";
    const holds = () => vi.mocked(log.info).mock.calls.filter(c => c[1] === HELD).map(c => c[2]);
    const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
    let contents: Map<string, string>;

    beforeEach(() => {
      // The hold record is read back by content, so carry it through the
      // atomic write's tmp-file-and-rename like a real file.
      contents = new Map<string, string>();
      vi.mocked(fs.writeFileSync).mockImplementation((p, data) => {
        fsMtimes.set(String(p), Date.now());
        contents.set(String(p), String(data));
      });
      vi.mocked(fs.renameSync).mockImplementation((from, to) => {
        fsMtimes.set(String(to), fsMtimes.get(String(from)) ?? Date.now());
        fsMtimes.delete(String(from));
        contents.set(String(to), contents.get(String(from)) ?? "");
        contents.delete(String(from));
      });
      vi.mocked(fs.readFileSync).mockImplementation(((p: string) => contents.get(String(p)) ?? "{}") as typeof fs.readFileSync);
      // The head defers at its CI gate.
      vi.mocked(getGitHubRepoSlug).mockReturnValue("owner/repo");
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["build"] });
      registryMock._setEntries("myproject", [
        makeWorker({
          name: "calm-bay", worktreePath: "/tmp/wt/myproject/calm-bay", branchName: "calm-bay",
          prState: "merge-pending", agentStatus: "idle", mergePendingAt: ago(30_000),
        }),
        makeWorker({ prState: "merge-pending", agentStatus: "idle", mergePendingAt: ago(1_000) }),
        makeWorker({
          name: "tall-fern", worktreePath: "/tmp/wt/myproject/tall-fern", branchName: "tall-fern",
          prState: "merge-pending", agentStatus: "idle", mergePendingAt: ago(60_000),
        }),
      ]);
    });

    it("names the head of the queue, once however many polls the hold spans", () => {
      poll("myproject");
      __simulatePollerRestartForTest();
      poll("myproject");

      expect(mergeToBase).not.toHaveBeenCalled();
      expect(holds()).toEqual([
        { worker: "calm-bay", data: { project: "myproject", behind: "tall-fern" } },
        { worker: "bold-ash", data: { project: "myproject", behind: "tall-fern" } },
      ]);
    });

    it("logs again behind a new head", () => {
      poll("myproject");
      // tall-fern went back through review and re-entered at the back.
      updateWorkerFields("myproject", "tall-fern", { mergePendingAt: ago(0) });
      __simulatePollerRestartForTest();
      poll("myproject");

      expect(holds().slice(2)).toEqual([
        { worker: "bold-ash", data: { project: "myproject", behind: "calm-bay" } },
        { worker: "tall-fern", data: { project: "myproject", behind: "calm-bay" } },
      ]);
      // The record keeps only the holds behind the current head.
      const headStay = `calm-bay@${findWorkerByName("myproject", "calm-bay")!.mergePendingAt}`;
      const lines = contents.get(path.join(CONTROL_DIR, "merge-held-myproject"))!.split("\n");
      expect(lines).toHaveLength(2);
      expect(lines.every(line => line.endsWith(` ${headStay}`))).toBe(true);
    });
  });

  it("merges when HEAD is the SHA cleared for merge, and clears the rebased tip", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        mergeReadySha: "abc123",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", { mergeReadySha: "abc123" });
  });

  // A decision, not an oversight (see handleMergePending's busy check): a
  // run_in_background dev server or watcher can outlive every turn, so waiting
  // on pending background tasks could hold the merge indefinitely.
  it("merges a worker whose turn left background tasks running", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending", agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        backgroundTasks: { transcriptPath: "/tmp/transcript.jsonl", offset: 1024, pending: ["bash_1"] },
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalledWith("/repo/myproject", "bold-ash", "main", expect.anything());
  });

  // In-flight entries from before the stamp existed must not all bounce back
  // to review the moment the new code deploys.
  it("merges an entry written before mergeReadySha existed", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("anything9");
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
  });

  it("merges without a resolver when the branch already contains the base tip", () => {
    // A branch that merged a sibling in (base tip as the merge commit's first
    // parent) needs no rebase at all — rebaseBranch reports up-to-date and the
    // queue must treat that like a clean rebase, not launch a resolver against
    // an unwinnable replay. See git.ts rebaseBranch.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "up-to-date" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(abortRebase).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    expect(mergeToBase).toHaveBeenCalledWith("/repo/myproject", "bold-ash", "main", { project: "myproject", worker: "bold-ash" });
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merged" }),
    );
  });

  it("clears merged to working when the worker becomes active during finalization (race)", () => {
    // The worker is idle when the merge guard runs (so finalization proceeds),
    // but the operator prompts it mid-finalize. Simulate the hook flipping
    // agentStatus to working while mergeToBase is in flight, so the guard passes
    // yet the post-merge race-clear still fires. (A statically-working worker now
    // hits the pre-merge guard and never reaches finalization.)
    const w = makeWorker({
      prState: "merge-pending",
      mergePendingAt: new Date(Date.now() - 1000).toISOString(),
    });
    registryMock._setEntries("myproject", [w]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(mergeToBase).mockImplementation(() => { w.agentStatus = "working"; });

    poll("myproject");

    // finalizeMerge should detect the race and clear "merged" immediately.
    const calls = vi.mocked(updateWorkerFields).mock.calls.filter(
      c => c[1] === "bold-ash",
    );
    // First call sets "merged", second clears it to "working".
    const mergedCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "merged");
    const workingCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "working");
    expect(mergedCall).toBeDefined();
    expect(workingCall).toBeDefined();
    expect((workingCall![2] as Record<string, unknown>).mergedAt).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(
      "poller", "worker active again, clearing merge state",
      expect.objectContaining({ worker: "bold-ash" }),
    );
  });

  // In production each poll reads the registry into its own objects, so the
  // entry a handler holds never sees the poll's own writes. The race clear runs
  // after the terminal write and decides on the read taken after it.
  it("clears the terminal state from the read taken after the terminal write", () => {
    vi.mocked(registryMock.getWorkers).mockImplementation((project: string) =>
      (registryMock.readRegistry().workers[project] ?? []).map(e => structuredClone(e)));
    registryMock._setEntries("myproject", [makeWorker({
      prState: "merge-pending",
      agentStatus: "idle",
      mergePendingAt: new Date(Date.now() - 1000).toISOString(),
    })]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(mergeToBase).mockImplementation(() => {
      updateWorkerFields("myproject", "bold-ash", { agentStatus: "working" });
    });

    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({ prState: "working", mergedAt: undefined });
    expect(log.warn).not.toHaveBeenCalledWith("poller", expect.stringContaining("state transition"), expect.anything());
  });

  it("clears done to working when the worker is asking at finalization (missed-question race)", () => {
    // Observed 2026-08-20 (omi-godot/dark-dull-bough): the worker wrote
    // .garden-done and pushed, was re-prompted mid-review, and called
    // AskUserQuestion — agentStatus "asking" — before the merge landed. An
    // asking worker passes the pre-merge guard (isWorkerClaudeWorking checks
    // "working" only), and the invariant-4 race-clear also accepted only
    // "working", so prState parked at done. When the operator answered, the
    // PostToolUse resume (asking → working) cannot clear a terminal prState —
    // only UserPromptSubmit can — leaving a phantom `done` row over a
    // genuinely mid-turn worker.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "asking",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(true);

    poll("myproject");

    const calls = vi.mocked(updateWorkerFields).mock.calls.filter(
      c => c[1] === "bold-ash",
    );
    // First the merge finalizes to "done" (sentinel present), then the race
    // check sees the mid-turn agent and clears the terminal state — the row
    // falls back to agentStatus "asking", the correct blocked-on-you signal.
    const doneCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "done");
    const workingCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "working");
    expect(doneCall).toBeDefined();
    expect(workingCall).toBeDefined();
    expect((workingCall![2] as Record<string, unknown>).mergedAt).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith(
      "poller", "worker active again, clearing merge state",
      expect.objectContaining({ worker: "bold-ash" }),
    );
  });

  it("dispatches auto-continue when worker is idle and no .garden-done sentinel", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(false);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).toHaveBeenCalledWith(
      expect.any(String), "myproject", "bold-ash",
    );
    expect(log.info).toHaveBeenCalledWith(
      "poller", "auto-continued worker after merge",
      expect.objectContaining({ worker: "bold-ash" }),
    );
  });

  it("dispatches the merge-time continue into a drafting pane, whose own re-arm waits", () => {
    // Only the sweep holds back for a draft. The one merge-time chain is what
    // delivers within seconds of a draft the operator abandons.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(false);
    vi.mocked(workerInputBlocker).mockReturnValue("operator draft");

    poll("myproject");

    expect(dispatchDelayedAutoContinue).toHaveBeenCalledWith(
      expect.any(String), "myproject", "bold-ash",
    );
  });

  it("sets prState=done (not merged) and skips auto-continue when .garden-done is set at merge time", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(true);

    poll("myproject");

    const calls = vi.mocked(updateWorkerFields).mock.calls.filter(c => c[1] === "bold-ash");
    const doneCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "done");
    const mergedCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "merged");
    expect(doneCall).toBeDefined();
    expect(mergedCall).toBeUndefined();

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(
      "poller", "auto-continue skipped",
      expect.objectContaining({
        worker: "bold-ash",
        data: expect.objectContaining({ reason: "done-sentinel" }),
      }),
    );
  });

  // The Stop hook leaves a merging worker's prState alone, so a turn that runs
  // while the merge finalizes and writes the sentinel must be read at the
  // terminal write, after postMerge.
  it("sets prState=done when .garden-done appears while the merge finalizes", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    let sentinel = false;
    vi.mocked(isDoneSet).mockImplementation(() => sentinel);
    vi.mocked(fastForwardBase).mockImplementation(() => {
      sentinel = true;
      return { ok: true, advanced: "worktree" };
    });

    poll("myproject");

    const calls = vi.mocked(updateWorkerFields).mock.calls.filter(c => c[1] === "bold-ash");
    expect(calls.find(c => (c[2] as Record<string, unknown>).prState === "done")).toBeDefined();
    expect(calls.find(c => (c[2] as Record<string, unknown>).prState === "merged")).toBeUndefined();
  });

  it("merges to `merged` (not done) but skips auto-continue when .garden-awaiting-input is set (human gate)", () => {
    // A mid-task worker paused at a human gate (designer / garden blocked) wrote
    // .garden-awaiting-input, not .garden-done: the merge still finalizes to the
    // transient `merged` beat, but the post-merge auto-continue is suppressed —
    // the operator's next prompt is the resume, not a garden paste.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(false);
    vi.mocked(isAwaitingInput).mockReturnValue(true);

    poll("myproject");

    const calls = vi.mocked(updateWorkerFields).mock.calls.filter(c => c[1] === "bold-ash");
    const mergedCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "merged");
    const doneCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "done");
    expect(mergedCall).toBeDefined();
    expect(doneCall).toBeUndefined();

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(
      "poller", "auto-continue skipped",
      expect.objectContaining({
        worker: "bold-ash",
        data: expect.objectContaining({ reason: "awaiting-input" }),
      }),
    );
  });

  it("holistic fix merge: finalizes straight to done, skips auto-continue, bumps the guard", () => {
    // The interposed whole-task review pushed a cross-phase fix (holisticFinalActive
    // rode merge-pending). transitionToTerminal must finalize it to `done` (not the
    // transient `merged` beat), clear the markers, advance the high-water guard past
    // this mergeCount so it never re-fires, and NOT auto-continue (the worker is done).
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        holisticFinalActive: true,
        holisticReviewMode: "fix",
        mergeCount: 3,
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(false); // no sentinel; the marker drives `done`

    poll("myproject");

    const doneCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "done",
    );
    expect(doneCall).toBeDefined();
    const fields = doneCall![2] as Record<string, unknown>;
    expect(fields.holisticFinalActive).toBeUndefined();
    expect(fields.holisticReviewMode).toBeUndefined();
    // mergeCount incremented 3 -> 4; the guard advances past it so it never re-fires.
    expect(fields.holisticReviewedThroughMergeCount).toBe(4);
    // A done holistic pass never continues and never re-dispatches.
    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "poller", "holistic review fix merged; worker done",
      expect.objectContaining({ worker: "bold-ash" }),
    );
  });

  it("skips auto-continue when the worker becomes active during finalization (race)", () => {
    // Idle at the pre-merge guard (so finalization proceeds), then the operator
    // prompts it mid-finalize. The finalize-time skip (agentStatus flips to
    // working before maybeAutoContinue) must suppress the post-merge prompt. A
    // statically-working worker now defers at the pre-merge guard and never
    // reaches this path, so flip the status mid-merge to exercise the skip.
    const w = makeWorker({
      prState: "merge-pending",
      mergePendingAt: new Date(Date.now() - 1000).toISOString(),
    });
    registryMock._setEntries("myproject", [w]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(mergeToBase).mockImplementation(() => { w.agentStatus = "working"; });

    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });

  it("skips auto-continue inside the idempotency window", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        lastAutoContinueAt: Date.now() - 1000, // 1s ago, well inside the 10s window
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(false);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(
      "poller", "auto-continue skipped",
      expect.objectContaining({
        data: expect.objectContaining({ reason: "idempotency-window" }),
      }),
    );
  });

  it("keeps merged when worker is idle (no race) and dispatches auto-continue", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    const calls = vi.mocked(updateWorkerFields).mock.calls.filter(
      c => c[1] === "bold-ash",
    );
    const mergedCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "merged");
    const workingCall = calls.find(c => (c[2] as Record<string, unknown>).prState === "working");
    const autoContinueCall = calls.find(
      c => (c[2] as Record<string, unknown>).lastAutoContinueAt !== undefined,
    );
    expect(mergedCall).toBeDefined();
    // No follow-up "working" clear — that path is the race-handler test.
    expect(workingCall).toBeUndefined();
    // Auto-continue fires on idle worker with no .garden-done sentinel.
    expect(autoContinueCall).toBeDefined();
  });

  it("syncs worktree to merged tip and persists reviewer-changed files", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        preReviewSha: "pre-review-sha",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(syncWorktreeToRemote).mockReturnValue({ ok: true });
    // Post-sync HEAD differs from preReviewSha so the diff path runs.
    vi.mocked(getBranchHeadSha).mockImplementation((p: string) =>
      p === "/tmp/wt/myproject/bold-ash" ? "post-sync-sha" : "abc123",
    );
    vi.mocked(getChangedFilesBetween).mockReturnValue(["src/foo.ts", "src/bar.ts"]);

    poll("myproject");

    expect(syncWorktreeToRemote).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(getChangedFilesBetween).toHaveBeenCalledWith(
      "/tmp/wt/myproject/bold-ash", "pre-review-sha", "post-sync-sha",
    );
    const mergedCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "merged",
    );
    expect(mergedCall).toBeDefined();
    expect(mergedCall![2]).toMatchObject({
      pendingContinueChangedFiles: ["src/foo.ts", "src/bar.ts"],
      preReviewSha: undefined,
    });
    expect((mergedCall![2] as Record<string, unknown>).pendingContinueSyncFailed).toBeUndefined();
  });

  it("skips diff payload when reviewer made no changes (HEAD unchanged)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        preReviewSha: "same-sha",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(syncWorktreeToRemote).mockReturnValue({ ok: true });
    vi.mocked(getBranchHeadSha).mockReturnValue("same-sha");

    poll("myproject");

    expect(getChangedFilesBetween).not.toHaveBeenCalled();
    const mergedCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "merged",
    );
    expect((mergedCall![2] as Record<string, unknown>).pendingContinueChangedFiles).toBeUndefined();
  });

  it("alerts and flags syncFailed when worktree is dirty", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        preReviewSha: "pre-review-sha",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(syncWorktreeToRemote).mockReturnValue({ ok: false, reason: "dirty" });

    poll("myproject");

    expect(getChangedFilesBetween).not.toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "poller",
        worker: "bold-ash",
        message: expect.stringMatching(/uncommitted changes/),
      }),
    );
    const mergedCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "merged",
    );
    expect(mergedCall![2]).toMatchObject({
      pendingContinueSyncFailed: true,
      preReviewSha: undefined,
    });
  });

  it("alerts at error level when sync fails with a non-dirty git error", () => {
    // The dirty path renders as a recoverable warn — operator can stash/commit.
    // A fetch-failed or reset-failed sync is a real git problem (network,
    // disk, ref state) and warrants the higher-severity error alert.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        preReviewSha: "pre-review-sha",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(syncWorktreeToRemote).mockReturnValue({
      ok: false, reason: "fetch-failed", error: "fatal: unable to reach origin",
    });

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "poller",
        worker: "bold-ash",
        message: expect.stringMatching(/fetch-failed/),
      }),
    );
    const mergedCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "merged",
    );
    expect(mergedCall![2]).toMatchObject({
      pendingContinueSyncFailed: true,
    });
  });

  it("skips worktree sync entirely when .garden-done sentinel is set", () => {
    // The .garden-done sentinel always shows as untracked in
    // `git status --porcelain`, so syncing a done worker would always trip
    // the dirty check and fire a misleading alert. Done workers don't need
    // syncing — auto-continue won't fire on them.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        preReviewSha: "pre-review-sha",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(isDoneSet).mockReturnValue(true);

    poll("myproject");

    expect(syncWorktreeToRemote).not.toHaveBeenCalled();
    expect(addAlert).not.toHaveBeenCalled();
    const doneCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "done",
    );
    expect(doneCall).toBeDefined();
    expect((doneCall![2] as Record<string, unknown>).pendingContinueSyncFailed).toBeUndefined();
  });

  it("syncs worktree before deleting the remote branch (refs are shared)", () => {
    // Worktrees share refs with the main repo, so deleteRemoteBranch wipes
    // origin/<branch> from the worktree's ref store too. Sync MUST run first
    // or `git fetch origin <branch>` and `git reset --hard origin/<branch>`
    // both fail, leaving every clean merge with syncFailed=true.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        preReviewSha: "pre-review-sha",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(syncWorktreeToRemote).mockReturnValue({ ok: true });

    poll("myproject");

    const syncOrder = vi.mocked(syncWorktreeToRemote).mock.invocationCallOrder[0];
    const deleteOrder = vi.mocked(deleteRemoteBranch).mock.invocationCallOrder[0];
    expect(syncOrder).toBeDefined();
    expect(deleteOrder).toBeDefined();
    expect(syncOrder).toBeLessThan(deleteOrder);
  });

  it("runs postMerge and logs checkout HEAD when fastForwardBase advances", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    // Simulate the checkout's actual HEAD after fast-forward — not origin/main.
    vi.mocked(getBranchHeadSha).mockImplementation((p: string) =>
      p === "/repo/myproject" ? "deadbeefcafebabe" : "abc123",
    );

    poll("myproject");

    expect(execSync).toHaveBeenCalledWith(
      "npm run build",
      expect.objectContaining({ cwd: "/repo/myproject" }),
    );
    // Commit field in the log must come from the checkout's HEAD (short SHA),
    // not origin/<base>. This is the regression guard for the silent stale-build bug.
    expect(log.info).toHaveBeenCalledWith(
      "poller", "postMerge completed",
      expect.objectContaining({ data: expect.objectContaining({ commit: "deadbee" }) }),
    );
    expect(addAlert).not.toHaveBeenCalled();
  });

  it("skips postMerge and warns (not errors) when the local checkout is dirty", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: false, reason: "dirty", currentBranch: "main", error: "dirty" });

    poll("myproject");

    // postMerge command must not execute against a stale checkout.
    expect(execSync).not.toHaveBeenCalledWith(
      "npm run build",
      expect.anything(),
    );
    // A dirty checkout is the operator's own working state, not a merge failure
    // — warn, and lead with the fact that the merge already landed on origin.
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "poller",
        project: "myproject",
        worker: "bold-ash",
        message: expect.stringMatching(/merged to origin\/main.*uncommitted changes.*postMerge was skipped/),
      }),
    );
    // Worker still reaches merged — the remote merge succeeded, only the
    // local rebuild was deferred.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merged" }),
    );
  });

  it("names the drift when a dirty checkout has fallen behind origin", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({
      ok: false, reason: "dirty", currentBranch: "main", error: "dirty", behind: 14,
    });

    poll("myproject");

    // "has uncommitted changes" alone reads as a one-merge blip; the count is
    // what distinguishes that from a checkout stalled for a dozen merges while
    // every merge still reported success.
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("14 commits behind origin/main"),
      }),
    );
    // With a postMerge configured, the stale binary is the consequence worth naming.
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining("anything built from it is that stale"),
      }),
    );
  });

  it("omits the drift clause when a dirty checkout is level with origin", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({
      ok: false, reason: "dirty", currentBranch: "main", error: "dirty", behind: 0,
    });

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.not.stringContaining("behind origin/main"),
      }),
    );
  });

  it("reverts postMerge churn against the pre-hook snapshot even when the hook fails", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    // The operator already had this file open and edited before the hook ran.
    vi.mocked(listModifiedTrackedFiles).mockReturnValue(["src/in-flight.ts"]);
    vi.mocked(execSync).mockImplementation(() => { throw new Error("build failed"); });

    poll("myproject");

    // A hook that dies partway dirties the tree just as readily as one that
    // succeeds, and that dirt is what wedges the NEXT merge — so the revert
    // runs on the failure path too, carrying the operator's in-flight edit.
    expect(revertChurn).toHaveBeenCalledWith(
      "/repo/myproject",
      new Set(["src/in-flight.ts"]),
      expect.stringMatching(/control\/reports\/discarded-myproject-.*\.patch$/),
    );
  });

  it("errors when the local checkout is wedged (stuck: fetch failed) even without postMerge", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    // A wedged/unfetchable checkout is infra trouble, not the operator's normal
    // working state — that one stays error-level regardless of postMerge.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined,
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: false, reason: "stuck", error: "fatal: unable to access origin" });

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "poller",
        project: "myproject",
        worker: "bold-ash",
        message: expect.stringContaining("could not be advanced"),
      }),
    );
  });

  it("alerts only on entry into the un-advanceable state, not every merge cycle", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: false, reason: "dirty", currentBranch: "main", error: "dirty" });

    // Each merge re-seeds a fresh merge-pending worker (updateWorkerFields
    // mutates the prior one to `merged` in place), so both polls genuinely run
    // the post-merge path with the same dirty checkout — only the first alerts.
    const seedMergePending = () => registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);

    seedMergePending();
    poll("myproject"); // entry into dirty -> alert
    seedMergePending();
    poll("myproject"); // still dirty -> suppressed

    expect(vi.mocked(addAlert).mock.calls.filter(
      c => /uncommitted changes/.test(String((c[0] as { message?: string }).message ?? "")),
    )).toHaveLength(1);
  });

  it("advances the off-base ref silently — no alert, no postMerge", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        baseBranch: "develop",
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    // Checkout parked on another branch; the ref simply trailed origin and was
    // advanced without touching the working tree — the deliberate many-base
    // workflow, not drift.
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "ref" });

    poll("myproject");

    // postMerge must not run — the working tree is on a different branch.
    expect(execSync).not.toHaveBeenCalledWith("npm run build", expect.anything());
    expect(addAlert).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merged" }),
    );
  });

  it("warns (not errors) when the local base ref has diverged from origin", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        baseBranch: "develop",
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined,
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({
      ok: false, reason: "diverged", currentBranch: "operator-manual", ahead: 3, behind: 2,
    });

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "poller",
        project: "myproject",
        worker: "bold-ash",
        message: expect.stringMatching(/merged to origin\/develop.*diverged from origin \(3 ahead, 2 behind\)/),
      }),
    );
  });

  // Each poll is a fresh process, so "entered the state" has to be read back
  // from disk: a checkout that stays diverged across merges alerts once.
  it("alerts once while the base checkout stays diverged across merges, and again after it recovers", () => {
    const mergeOne = (name: string) => {
      registryMock._setEntries("myproject", [
        makeWorker({
          name, branchName: name, prState: "merge-pending",
          mergePendingAt: new Date(Date.now() - 1000).toISOString(), baseBranch: "develop",
        }),
      ]);
      poll("myproject");
      __simulatePollerRestartForTest();
    };
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined,
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    const diverged = { ok: false as const, reason: "diverged" as const, currentBranch: "develop", ahead: 1, behind: 1 };
    const divergedAlerts = () => vi.mocked(addAlert).mock.calls
      .filter(([a]) => /diverged from origin/.test(a.message)).length;

    vi.mocked(fastForwardBase).mockReturnValue(diverged);
    mergeOne("bold-ash");
    mergeOne("calm-elm");
    expect(divergedAlerts()).toBe(1);

    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "ref" });
    mergeOne("dry-fern");
    vi.mocked(fastForwardBase).mockReturnValue(diverged);
    mergeOne("wet-moss");
    expect(divergedAlerts()).toBe(2);
  });

  it("warns (not errors) and names the worktree when the base is checked out elsewhere", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        baseBranch: "develop",
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", checks: undefined,
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({
      ok: false, reason: "checked-out-elsewhere", currentBranch: "operator-manual", checkedOutAt: "/some/wt",
    });

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "poller",
        project: "myproject",
        worker: "bold-ash",
        message: expect.stringMatching(/merged to origin\/develop.*checked out in another worktree \(\/some\/wt\)/),
      }),
    );
  });

  it("spawns detached _post-rebuild-refresh after garden self-rebuild", () => {
    registryMock._setEntries("garden", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        worktreePath: "/tmp/wt/garden/bold-ash",
      }),
    ]);
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/garden", checks: undefined, postMerge: "npm run build",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("garden");

    expect(execSync).toHaveBeenCalledWith(
      "npm run build",
      expect.objectContaining({ cwd: "/repo/garden" }),
    );
    const refreshCall = vi.mocked(spawn).mock.calls.find(
      c => String(c[1]?.[1] ?? "").includes("_post-rebuild-refresh"),
    );
    expect(refreshCall).toBeDefined();
    expect(refreshCall![0]).toBe("sh");
    expect(refreshCall![2]).toEqual(expect.objectContaining({ detached: true, stdio: "ignore" }));
  });

  it("launches resolver when rebase has conflicts and Claude is idle", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        lastReviewBody: "Code looks good.",
        task: "fix the bug",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre-resolve-sha");

    poll("myproject");

    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      "-c", "/tmp/wt/myproject/bold-ash", "bash", "-c", expect.any(String),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "resolving",
        reviewWindowName: "_myproject-review-bold-ash",
        preResolveSha: "pre-resolve-sha",
        resolveAttempts: 1,
      }),
    );
  });

  it("stops the resolver when the worker moved before it could start", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });
    moveWorkerOnLaunch("_myproject-review-bold-ash", makeWorker({ prState: "working", agentStatus: "idle" }));

    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({ prState: "working" });
    expect(findWorkerByName("myproject", "bold-ash")?.resolveAttempts).toBeUndefined();
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "resolving" }));
    expect(killedAfterLaunch("_myproject-review-bold-ash")).toBe(true);
  });

  it("escalates to failing when resolver budget is exhausted", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        resolveAttempts: 2, // budget already consumed
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });
    vi.mocked(getUnmergedFiles).mockReturnValue(["src/foo.ts", "src/bar.ts"]);

    poll("myproject");

    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    // No new resolver window launched
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      "_myproject-review-bold-ash",
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        mergePendingAt: undefined,
      }),
    );
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "poller",
        project: "myproject",
        worker: "bold-ash",
        message: expect.stringContaining("src/foo.ts"),
      }),
    );
  });

  it("defers the whole merge (no worktree mutation) when the worker's Claude is active", () => {
    // The operator prompted this merge-pending worker; it may be editing tracked
    // files that are not yet committed. handleMergePending must defer BEFORE
    // cleanWorktree/rebase so those edits are never wiped.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "working",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });

    poll("myproject");

    expect(cleanWorktree).not.toHaveBeenCalled();
    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
  });

  it("resumes an already-pushed merge even while the worker's Claude is active", () => {
    // The mid-turn guard sits deliberately AFTER the resume check: a prior
    // finalization already fast-forward-pushed HEAD onto origin/<base> (poller
    // torn down mid-finalize by a rebuild), so finishing the idempotent tail is
    // safe and must not be blocked just because the worker resumed working. If
    // the guard were moved above the resume check this would defer indefinitely.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "working",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(isAncestor).mockReturnValue(true); // HEAD already contained in origin/<base>
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(log.info).toHaveBeenCalledWith(
      "poller", "merge already on base, resuming interrupted finalization",
      expect.objectContaining({ worker: "bold-ash" }),
    );
    // Resumed the idempotent tail, did not re-merge or touch the worktree.
    expect(cleanWorktree).not.toHaveBeenCalled();
    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
  });

  it("clears leftover rebase state before attempting rebase", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);

    poll("myproject");

    expect(ensureNoRebaseInProgress).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
  });

  it("alerts operator and transitions to failing on non-conflict rebase error", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "error", error: "fatal: boom" });

    poll("myproject");

    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "poller",
        project: "myproject",
        worker: "bold-ash",
        message: expect.stringContaining("fatal: boom"),
      }),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        mergePendingAt: undefined,
      }),
    );
  });

  it("includes previous review body and worker task in resolver prompt", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        lastReviewBody: "Code is well structured.",
        task: "add retry logic",
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    expect(promptCall).toBeDefined();
    const promptContent = String(promptCall![1]);
    expect(promptContent).toContain("resolving a rebase conflict");
    expect(promptContent).toContain("Code is well structured.");
    expect(promptContent).toContain("add retry logic");
    expect(promptContent).toContain("Do **not** push");
  });

  it("merges earliest merge-pending first", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "calm-bay",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 2000).toISOString(),
        sessionId: "s1",
        task: "t1",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
      }),
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        sessionId: "s2",
        task: "t2",
      }),
    ]);

    poll("myproject");

    const mergeCalls = vi.mocked(mergeToBase).mock.calls;
    expect(mergeCalls[0]).toEqual(["/repo/myproject", "calm-bay", "main", { project: "myproject", worker: "calm-bay" }]);
  });

  it("re-arms and alerts (does not silently strand) when force-push fails in merge queue", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        // A resolver-verified branch reaches this force-push with the budget
        // spent; the re-arm must reset it so the re-reviewed cycle is fresh.
        resolveAttempts: 2,
      }),
    ]);
    vi.mocked(forcePushBranch).mockImplementation(() => { throw new Error("push failed"); });

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    // Re-arm rather than strand: pendingReviewAt set so handleWorking re-reviews
    // (retrying the push), merge-queue timestamp cleared, and the resolver budget
    // reset so the fresh cycle does not inherit an exhausted count.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        mergePendingAt: undefined,
        resolveAttempts: 0,
      }),
    );
    // A delayed poke guarantees the retry even with no other event, and the
    // operator is alerted (deduped) so a persistent failure is visible.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: "push-failed:myproject:bold-ash" }),
    );
  });

  it("re-arms for re-review on the first merge failure (bounded retry)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        resolveAttempts: 2, // budget-exhausted from a prior resolved conflict
      }),
    ]);
    vi.mocked(mergeToBase).mockImplementation(() => { throw new Error("merge conflict"); });

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "poller",
        project: "myproject",
        message: expect.stringContaining("Merge failed"),
        dedupKey: "merge-retry:myproject:bold-ash",
      }),
    );
    // Re-arms a fresh review cycle and resets the resolver budget so the next
    // genuine conflict isn't spuriously escalated by a carried-over count.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        failCount: 1,
        mergePendingAt: undefined,
        resolveAttempts: 0,
      }),
    );
    // Must schedule a delayed poke so the poller picks up the re-review
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", expect.any(Number));
  });

  it("parks in failing after MAX_MERGE_RETRIES consecutive merge failures", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        failCount: 2, // one more failure reaches the budget of 3
      }),
    ]);
    vi.mocked(mergeToBase).mockImplementation(() => { throw new Error("branch protection"); });

    poll("myproject");

    // Escalates instead of re-reviewing again — visible, kick-recoverable.
    // failingSha is pinned so handleFailing keeps it parked rather than
    // debouncing back to `working` on its 30s timer.
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failingReason: "transient-review",
        failCount: 3,
        failingSha: "abc123",
      }),
    );
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        dedupKey: "merge-failed:myproject:bold-ash",
      }),
    );
  });

  // ─── grow workflow: budget exhaustion → done at the auto-continue site ──
  // Locked decision 2 in declarative-singing-graham.md: grow's
  // terminal-on-budget is `done` (not `failing`), and the
  // check fires post-merge in maybeAutoContinue (not at preflight). Reaching
  // the cap means "we did the work we said we'd do."

  it("grow: writes .garden-done and transitions merged → done when iter == max", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        workflow: "grow",
        grow: { seed: "harden auth", iteration: 5, maxIterations: 5 },
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(setDoneSentinel).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    const doneCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "done",
    );
    expect(doneCall).toBeDefined();
    // The auto-continue dispatch must NOT fire — the loop is over.
    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    const lastAcCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).lastAutoContinueAt !== undefined,
    );
    expect(lastAcCall).toBeUndefined();
  });

  it("grow: dispatches the cold respawn when iter < max (budget not yet hit)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        workflow: "grow",
        grow: { seed: "harden auth", iteration: 2, maxIterations: 5 },
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    // Sentinel must NOT be written for a mid-loop merge.
    expect(setDoneSentinel).not.toHaveBeenCalled();
    // The cold-respawn dispatch fires via spawn (the sleep-then-call helper).
    expect(spawn).toHaveBeenCalledWith(
      "sh",
      ["-c", expect.stringContaining("_grow-continue-after-merge")],
      expect.objectContaining({ detached: true }),
    );
    // The default-workflow auto-continue must NOT fire.
    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });
});

describe("poll — merge-pending CI gate", () => {
  beforeEach(() => {
    // Default project config has requireCiSuccess unset → gate runs.
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject" } as ReturnType<typeof tryGetProject>);
    vi.mocked(getGitHubRepoSlug).mockReturnValue("owner/repo");
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "success" });
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "ok" });
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });
    vi.mocked(getBranchHeadSha).mockReturnValue("deadbeefcafe");
  });

  function pending(): WorkerEntry {
    return makeWorker({
      prState: "merge-pending",
      mergePendingAt: new Date(Date.now() - 1000).toISOString(),
    });
  }

  it("passes through when ci status is success — merges as normal", () => {
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(checkCiStatus).toHaveBeenCalledWith("owner/repo", "deadbeefcafe");
    expect(mergeToBase).toHaveBeenCalled();
  });

  it("defers the merge when ci is pending — schedules a recheck and does NOT merge", () => {
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "pending",
      pending: ["test"],
    });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 60_000);
    // Worker stays in merge-pending — no state mutation other than (possibly)
    // the unchanged update from upstream handlers.
    const fields = vi.mocked(updateWorkerFields).mock.calls.filter(c => c[1] === "bold-ash");
    expect(fields.find(c => (c[2] as Record<string, unknown>).prState !== undefined)).toBeUndefined();
  });

  it("holds the merge without a ci-fix agent when GitHub never started the jobs", () => {
    // wolf2, 2026-11-19: billing lapsed, every job failed with zero steps, and
    // ci-fix spent three attempts per worker confirming no commit could fix it.
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "not-started",
      reason: "The job was not started because recent account payments have failed.",
    });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    expect(newDashboardWindow).not.toHaveBeenCalled();
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 60_000);
    const fields = vi.mocked(updateWorkerFields).mock.calls.filter(c => c[1] === "bold-ash");
    expect(fields.find(c => (c[2] as Record<string, unknown>).prState !== undefined)).toBeUndefined();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "error",
      dedupKey: "ci-not-started:myproject",
      message: expect.stringContaining(
        "GitHub did not start its jobs: \"The job was not started because recent account payments have failed.\".",
      ),
    }));
    // Check-runs exist, so the project is known to have CI.
    expect(fs.renameSync).toHaveBeenCalledWith(
      expect.any(String), path.join(CONTROL_DIR, "ci-seen-myproject"),
    );
  });

  it("stops the fix agent when the worker moved before it could start", () => {
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "failed",
      failed: [{ name: "lint-and-test", conclusion: "failure" }],
    });
    registryMock._setEntries("myproject", [pending()]);
    moveWorkerOnLaunch("_myproject-ci-fix-bold-ash", { ...pending(), prState: "working" });

    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("working");
    expect(findWorkerByName("myproject", "bold-ash")?.ciFixAttempts).toBeUndefined();
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "ci-fixing" }));
    expect(killedAfterLaunch("_myproject-ci-fix-bold-ash")).toBe(true);
  });

  it("dispatches the ci-fix agent when ci is red — does NOT park in failing on first attempt", () => {
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "failed",
      failed: [
        { name: "lint-and-test", conclusion: "failure", htmlUrl: "https://gh/runs/1" },
        { name: "schema-compat", conclusion: "failure" },
      ],
    });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    // Worker transitions to ci-fixing, not failing.
    const ciFixingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "ci-fixing",
    );
    expect(ciFixingCall).toBeDefined();
    const fields = ciFixingCall![2] as Record<string, unknown>;
    expect(fields.ciFixAttempts).toBe(1);
    expect(fields.reviewWindowName).toBe("_myproject-ci-fix-bold-ash");
    expect(fields.mergePendingAt).toBeUndefined();

    // Launch is a routine lifecycle beat — logged, but NOT raised as an
    // operator alert (the badge is reserved for ci-fix budget exhaustion).
    const launchAlert = vi.mocked(addAlert).mock.calls.find(
      c => String((c[0] as { message?: string }).message ?? "").includes("CI fix-agent launched"),
    );
    expect(launchAlert).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith("poller", "launched ci-fix", expect.anything());

    // No worker should be parked in failing on this first attempt.
    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeUndefined();

    // The ci-fix prompt file was written, and a hidden ci-fix window
    // was launched.
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      expect.stringContaining("myproject-bold-ash-ci-fix-prompt.txt"),
      expect.any(String),
    );
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_myproject-ci-fix-bold-ash",
      "-c", "/tmp/wt/myproject/bold-ash", "bash", "-c", expect.any(String),
    );
  });

  it("launches a degraded ci-fix rather than parking on an oversized branch diff", () => {
    // Same fallback as the review path: the agent reads the failing checks and
    // pages the diff itself in the worktree, so an oversized delta is still
    // fixable.
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "failed",
      failed: [{ name: "lint-and-test", conclusion: "failure" }],
    });
    vi.mocked(getDiffAgainstBase).mockReturnValue("x".repeat(MAX_REVIEW_PROMPT_BYTES + 1));
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    const ciFixingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "ci-fixing",
    );
    expect(ciFixingCall).toBeDefined();
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing" }),
    );
  });

  it("parks without spending the ci-fix budget when even the summarized prompt is oversized", () => {
    // Non-diff context over the ceiling — for the ci-fix prompt that is the
    // commit summary, since it carries no rules/docs/tests sections. Nothing
    // can be summarized away, the agent CLI rejects the request before the fix
    // agent starts, and all three attempts would fail identically. Park on the
    // file's existing "self-healing cannot help" terminal instead of burning
    // the budget.
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "failed",
      failed: [{ name: "lint-and-test", conclusion: "failure" }],
    });
    vi.mocked(getCommitSummary).mockReturnValue("c".repeat(MAX_REVIEW_PROMPT_BYTES + 1));
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    const fields = failingCall![2] as Record<string, unknown>;
    expect(fields.failingReason).toBe("ci");
    // Budget reset, never incremented — nothing ran.
    expect(fields.ciFixAttempts).toBe(0);
    // No fix-agent window, and no ci-fixing transition to time out against.
    expect(newDashboardWindow).not.toHaveBeenCalledWith(
      "_myproject-ci-fix-bold-ash",
      expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(),
    );
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "ci-fixing" }),
    );

    const alert = vi.mocked(addAlert).mock.calls.find(
      ([a]) => a.worker === "bold-ash" && String(a.message).includes("fix agent cannot be launched"),
    )?.[0];
    expect(alert).toBeDefined();
    expect(alert!.level).toBe("error");
    expect(alert!.message).toMatch(/by hand/i);
  });

  it("escalates to failing with reason 'ci' once the ci-fix budget is exhausted", () => {
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "failed",
      failed: [
        { name: "lint-and-test", conclusion: "failure", htmlUrl: "https://gh/runs/1" },
      ],
    });
    // Worker arrives in merge-pending with budget already exhausted (3/3
    // prior attempts on this merge cycle). The next launchCiFix call
    // short-circuits into escalateCiFixBudget.
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        ciFixAttempts: 3,
      }),
    ]);

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    const fields = failingCall![2] as Record<string, unknown>;
    expect(fields.failingReason).toBe("ci");
    expect(fields.mergePendingAt).toBeUndefined();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "error",
      message: expect.stringContaining("exhausted"),
    }));
  });

  it("passes through when origin is not a github remote", () => {
    vi.mocked(getGitHubRepoSlug).mockReturnValue(null);
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(checkCiStatus).not.toHaveBeenCalled();
    expect(mergeToBase).toHaveBeenCalled();
  });

  it("never merges a missing GitHub commit, even after the no-runs grace expires", () => {
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "missing-commit" });
    registryMock._setEntries("myproject", [{
      ...pending(), ciNoRuns: { sha: "deadbeefcafe", since: Date.now() - 600_000 },
    }]);
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 60_000);
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      message: expect.stringContaining("missing on GitHub"),
    }));

    vi.mocked(checkCiStatus).mockReturnValue({ kind: "success" });
    poll("myproject");
    expect(mergeToBase).toHaveBeenCalledOnce();
  });

  it("passes through (with an alert) when gh is unavailable", () => {
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "unavailable",
      reason: "gh-not-installed",
    });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn",
      message: expect.stringContaining("gh-not-installed"),
    }));
  });

  // A gh timeout, 5xx or rate limit leaves the SHA's CI result unknown, the
  // same as runs not having appeared yet. On a project with CI it passed at
  // once, so any GitHub API hiccup merged a red or unfinished SHA.
  it("defers a transient gh failure on a CI project, passing only after its window", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      vi.mocked(projectDefinesCi).mockReturnValue(true);
      vi.mocked(checkCiStatus).mockReturnValue({
        kind: "unavailable", reason: "gh-exit-1: gh: Server Error (HTTP 502)", transient: true,
      });
      registryMock._setEntries("myproject", [pending()]);

      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).not.toHaveBeenCalled();
      expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 60_000);

      nowSpy.mockReturnValue(t0 + 9 * 60_000);
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).not.toHaveBeenCalled();

      nowSpy.mockReturnValue(t0 + 10 * 60_000 + 1);
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).toHaveBeenCalledOnce();
      expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining("Merging without GitHub Actions verification"),
      }));
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("passes a transient gh failure through at once on a project without CI", () => {
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "unavailable", reason: "gh-spawn-error: Error: spawnSync gh ETIMEDOUT", transient: true,
    });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
  });

  it("passes through when the commit has no check-runs (no CI configured)", () => {
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
  });

  it("defers a no-ci SHA on a project already known to have CI (fresh force-push grace)", () => {
    registryMock._setEntries("myproject", [pending()]);
    // A prior poll observes pending check-runs — the gate learns this project
    // has CI.
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["build"] });
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();

    // Now the SHA shows zero check-runs — a freshly force-pushed reviewer-fix /
    // ci-fix commit whose runs have not materialized yet. The gate must NOT read
    // this as "no CI" and merge un-gated; it defers within the grace window.
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();
  });

  // A project whose CI has no workflow file in the repo (a GitHub App such as
  // Vercel) is known to have CI only from an observed check-run. Each poll is a
  // fresh process, so that observation has to be on disk: held in memory it was
  // gone before the next poll, and a reviewer-fix SHA queried seconds after its
  // force-push merged before CI ran on it.
  it("remembers across poller restarts that a workflow-less project has CI", () => {
    registryMock._setEntries("myproject", [pending()]);
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["Vercel"] });
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();

    vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
    __simulatePollerRestartForTest();
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      "poller", "ci gate: no check-runs yet, deferring", expect.anything(),
    );
    // In the control tree: a worker could delete it from SESSIONS_DIR.
    expect(fs.renameSync).toHaveBeenCalledWith(
      expect.any(String), path.join(CONTROL_DIR, "ci-seen-myproject"),
    );
  });

  it("defers a transient gh failure on a workflow-less project seen running CI", () => {
    registryMock._setEntries("myproject", [pending()]);
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["Vercel"] });
    poll("myproject");

    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "unavailable", reason: "gh-exit-1: gh: Server Error (HTTP 502)", transient: true,
    });
    __simulatePollerRestartForTest();
    poll("myproject");
    expect(mergeToBase).not.toHaveBeenCalled();
  });

  it("stops treating a project as having CI a week after its last check-run", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      registryMock._setEntries("myproject", [pending()]);
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["Vercel"] });
      poll("myproject");

      // A removed GitHub App must not cost every later merge the grace window.
      nowSpy.mockReturnValue(t0 + 7 * 24 * 60 * 60_000 + 1);
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).toHaveBeenCalledOnce();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("defers a no-ci SHA on a project with workflow files, having observed no check-run", () => {
    // The post-poller-restart case. No check-run is on record (beforeEach clears
    // the stamp), and none can be: the poller queries within seconds of the
    // reviewer's force-push, so every query returns zero check-runs, and only a
    // non-zero observation sets the flag. Gating the grace window on that flag
    // alone made the gate pass everything through silently after a restart —
    // how a red main merged on 2026-07-20. Workflow files on disk answer it
    // without needing an observation that the race hides.
    vi.mocked(projectDefinesCi).mockReturnValue(true);
    vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    // Whether a workflow gates the SHA depends on the branch it was pushed to.
    expect(projectDefinesCi).toHaveBeenCalledWith("/repo/myproject", "bold-ash");
  });

  it("passes a persistently no-ci SHA through once the grace window elapses", () => {
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      registryMock._setEntries("myproject", [pending()]);
      // Learn the project has CI, then observe zero check-runs on the same SHA:
      // the first no-ci poll stamps the grace start and defers.
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["build"] });
      poll("myproject");
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
      poll("myproject");
      expect(mergeToBase).not.toHaveBeenCalled();

      // Past the 3-minute grace ceiling the gate concludes the SHA genuinely
      // has no check-runs (path-filtered commit, deleted workflow) and lets the
      // merge proceed rather than deferring forever.
      nowSpy.mockReturnValue(t0 + 3 * 60_000 + 1);
      poll("myproject");
      expect(mergeToBase).toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("expires the grace window across poller restarts, not just within one process", () => {
    // Regression: the poller loop is `while true; do garden dashboard _poll; read; done`
    // — a FRESH process per poll. The grace stamp lived in a module-level Map,
    // so every poll re-created it as "now", the elapsed check measured ~0ms, and
    // the merge deferred forever. Two wolf workers sat in merge-pending for 5.5h
    // on 2026-07-21 logging "check-runs not yet materialized" on a loop.
    //
    // Every poll here crosses the process boundary, which is what production
    // does. Only durable state (the registry) may carry the window.
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      vi.mocked(projectDefinesCi).mockReturnValue(true);
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
      registryMock._setEntries("myproject", [pending()]);

      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).not.toHaveBeenCalled();
      // The stamp must be on the durable entry, not in module memory.
      expect(findWorkerByName("myproject", "bold-ash")?.ciNoRuns)
        .toEqual({ sha: "deadbeefcafe", since: t0 });

      // A poll partway through the window still defers.
      nowSpy.mockReturnValue(t0 + 60_000);
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).not.toHaveBeenCalled();

      // Past the ceiling it passes through, measuring from the ORIGINAL stamp.
      nowSpy.mockReturnValue(t0 + 3 * 60_000 + 1);
      __simulatePollerRestartForTest();
      poll("myproject");
      expect(mergeToBase).toHaveBeenCalled();
      expect(findWorkerByName("myproject", "bold-ash")?.ciNoRuns).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("restarts the grace window on a new SHA rather than inheriting the old one", () => {
    // A reviewer-fix / ci-fix force-push replaces the tip. That new commit is
    // the one CI most needs to vet, so it gets a full fresh window instead of
    // inheriting a stamp that has already aged out.
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      vi.mocked(projectDefinesCi).mockReturnValue(true);
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "no-ci" });
      registryMock._setEntries("myproject", [pending()]);

      poll("myproject");
      expect(findWorkerByName("myproject", "bold-ash")?.ciNoRuns?.sha).toBe("deadbeefcafe");

      // Force-push lands a new tip just as the old window would have expired.
      nowSpy.mockReturnValue(t0 + 3 * 60_000 + 1);
      vi.mocked(getBranchHeadSha).mockReturnValue("feedface");
      __simulatePollerRestartForTest();
      poll("myproject");

      expect(mergeToBase).not.toHaveBeenCalled();
      expect(findWorkerByName("myproject", "bold-ash")?.ciNoRuns)
        .toEqual({ sha: "feedface", since: t0 + 3 * 60_000 + 1 });
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("arms only one CI recheck poke across repeated defers in the same window", () => {
    // Freeze the clock so the armed window (now + 60s) stays in the future for
    // all three polls, exercising armCiRecheck's dedup guard deterministically.
    const t0 = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(t0);
    try {
      vi.mocked(checkCiStatus).mockReturnValue({ kind: "pending", pending: ["build"] });
      registryMock._setEntries("myproject", [pending()]);

      // Three defers inside one 60s window, each in its own poller process (as
      // production runs them): the first arms a recheck poke, the next two must
      // find one already scheduled and NOT stack another sleeper. The dedup
      // lived in a module Map, so it never fired across the process boundary —
      // every external poke during a stall spawned another self-perpetuating
      // sleeper, leaving 43 orphaned `sleep` processes poking wolf's poller.
      poll("myproject");
      __simulatePollerRestartForTest();
      poll("myproject");
      __simulatePollerRestartForTest();
      poll("myproject");

      const recheckPokes = vi.mocked(scheduleDelayedPoke).mock.calls.filter(c => c[1] === 60_000);
      expect(recheckPokes).toHaveLength(1);
      expect(mergeToBase).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("skips the gate entirely when requireCiSuccess is false", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      requireCiSuccess: false,
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [pending()]);

    poll("myproject");

    expect(checkCiStatus).not.toHaveBeenCalled();
    expect(getGitHubRepoSlug).not.toHaveBeenCalled();
    expect(mergeToBase).toHaveBeenCalled();
  });
});

describe("poll — resolving state", () => {
  function setupResolver(
    overrides: Partial<import("../src/dashboard/registry.js").WorkerEntry> = {},
  ): void {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "resolving",
        reviewWindowName: "_myproject-review-bold-ash",
        preResolveSha: "pre-sha",
        resolveAttempts: 1,
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        lastSeenSha: "origin-baseline",
        ...overrides,
      }),
    ]);
    // Default: resolver has exited (its window is gone).
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Rebased cleanly.\nDONE";
      return "{}";
    });
    // Align origin tracking ref with the baseline so the worker-push branch
    // does not fire by accident; tests that want to simulate a worker push
    // override this explicitly.
    vi.mocked(getRemoteTrackingSha).mockReturnValue("origin-baseline");
  }

  it("returns false while resolver window is still running", () => {
    setupResolver();
    vi.mocked(windowExists).mockReturnValue(true); // resolver still in-flight

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).not.toHaveBeenCalled();
  });

  it("transitions to merge-pending when DONE and verification passes", () => {
    setupResolver();
    vi.mocked(getBranchHeadSha).mockReturnValue("post-rebase-sha"); // differs from preResolveSha
    vi.mocked(isAncestor).mockReturnValue(true);
    vi.mocked(hasRebaseInProgress).mockReturnValue(false);

    poll("myproject");

    // Verified against origin's base by its full name: the real isAncestor
    // refuses an abbreviated origin/main, which would fail every resolve.
    expect(isAncestor).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "refs/remotes/origin/main", "post-rebase-sha");
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "merge-pending",
        reviewWindowName: undefined,
      }),
    );
    // Queues the next merge-queue attempt
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  // The resolver rebases the worker's own worktree. An edit the prompted
  // worker makes meanwhile (marked by the hook) must not ride the verified
  // result into the merge: the resolver finishes, and the merge queue sends
  // the worker back through review instead of merging.
  it("sends a worker that edited during resolution back to review after the resolver finishes", () => {
    setupResolver({ reviewInterruptedAt: Date.now() });
    vi.mocked(getBranchHeadSha).mockReturnValue("post-rebase-sha");
    vi.mocked(isAncestor).mockImplementation((_wt, _ancestor, descendant) =>
      descendant === "post-rebase-sha");
    vi.mocked(hasRebaseInProgress).mockReturnValue(false);

    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("merge-pending");

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), reviewInterruptedAt: undefined,
    });
  });

  it("re-arms and alerts (does not silently strand) when force-push fails after resolve", () => {
    setupResolver();
    vi.mocked(getBranchHeadSha).mockReturnValue("post-rebase-sha"); // differs from preResolveSha
    vi.mocked(isAncestor).mockReturnValue(true);
    vi.mocked(hasRebaseInProgress).mockReturnValue(false);
    vi.mocked(forcePushBranch).mockImplementation(() => { throw new Error("push failed"); });

    poll("myproject");

    // Verification passed and the push was attempted, but it threw — re-arm for
    // a fresh review rather than stranding the worker in an unwatched `working`
    // state. pendingReviewAt set, review/merge-queue fields cleared, and the
    // resolver budget (seeded to 1 by setupResolver) reset so the fresh cycle
    // does not inherit an exhausted count.
    expect(forcePushBranch).toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "working",
        pendingReviewAt: expect.any(Number),
        reviewWindowName: undefined,
        mergePendingAt: undefined,
        resolveAttempts: 0,
      }),
    );
    // A delayed poke guarantees the retry even with no other event, and the
    // operator is alerted (deduped) so a persistent failure is visible.
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30_000);
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({ dedupKey: "push-failed:myproject:bold-ash" }),
    );
  });

  it("retries when resolver says DONE but rebase is still in progress", () => {
    setupResolver();
    vi.mocked(getBranchHeadSha).mockReturnValue("post-rebase-sha");
    vi.mocked(hasRebaseInProgress).mockReturnValue(true); // lying — rebase not finished

    poll("myproject");

    // Must abort leftover rebase and bounce back to merge-pending (budget has
    // one attempt left, so no escalation yet).
    expect(abortRebase).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "merge-pending",
        reviewWindowName: undefined,
      }),
    );
  });

  it("retries when resolver says DONE but base is not an ancestor of HEAD", () => {
    setupResolver();
    vi.mocked(getBranchHeadSha).mockReturnValue("post-rebase-sha");
    vi.mocked(isAncestor).mockReturnValue(false); // rebase never happened

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("retries when resolver says DONE but HEAD did not change from preResolveSha", () => {
    setupResolver();
    vi.mocked(getBranchHeadSha).mockReturnValue("pre-sha"); // same as preResolveSha

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("retries when resolver verdict is FAILED", () => {
    setupResolver();
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Conflict is contradictory.\nFAILED";
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("post-sha");

    poll("myproject");

    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merge-pending" }),
    );
  });

  it("escalates to failing with conflict files in alert when budget is exhausted", () => {
    setupResolver({ resolveAttempts: 2 }); // at budget
    vi.mocked(isAncestor).mockReturnValue(false); // verification fails
    vi.mocked(getUnmergedFiles).mockReturnValue(["src/auth.ts"]);
    vi.mocked(getBranchHeadSha).mockReturnValue("post-sha");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({
        prState: "failing",
        failCount: 1,
        mergePendingAt: undefined,
      }),
    );
    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        source: "poller",
        worker: "bold-ash",
        message: expect.stringContaining("src/auth.ts"),
      }),
    );
  });

  it("escalates with the kick-recoverable transient-review reason when the resolver hit a transient API error", () => {
    setupResolver({ resolveAttempts: 2 }); // at budget
    vi.mocked(isAncestor).mockReturnValue(false); // verification fails
    vi.mocked(getBranchHeadSha).mockReturnValue("post-sha");
    // The resolver's Claude couldn't reach the API — an outage, not a failed
    // resolve. Must escalate recoverably (kick), not with the `code` reason.
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? "API Error: 529 overloaded_error" : "{}",
    );

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    expect((failingCall![2] as Record<string, unknown>).failingReason).toBe("transient-review");
    // The exhausted resolve budget must clear on entry to `failing`: a
    // transient-review failure is kick-recoverable, and kick re-queues a review
    // without resetting resolveAttempts, so a stale budget at exhaustion would
    // make the next genuine conflict re-escalate without launching a resolver.
    expect((failingCall![2] as Record<string, unknown>).resolveAttempts).toBe(0);
  });

  it("escalates recoverably (transient-review) when a Codex resolver hits its usage/quota limit", () => {
    // Cross-phase guard: the crew phase made the resolver foreign-capable, but a
    // Codex subscription usage-limit line carries no 429/5xx — isTransientError
    // misses it; only quotaLimitResetHint catches it (the same split the
    // reviewer's quota fallback keys off). Without checking both, a foreign
    // resolver's quota block mis-escalates to the kick-refused `code` reason. It
    // must park in kick-recoverable transient-review, matching the reviewer.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { resolver: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    setupResolver({ resolveAttempts: 2 }); // at budget
    vi.mocked(isAncestor).mockReturnValue(false); // verification fails
    vi.mocked(getBranchHeadSha).mockReturnValue("post-sha");
    // Codex sends the verdict to stdout (empty — it errored out) and the
    // usage-limit to the stderr sidecar. Real captured Codex stderr.
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (s.endsWith(".stderr")) {
        return "ERROR: You've hit your usage limit. Upgrade to Plus to continue using Codex "
          + "(https://chatgpt.com/explore/plus), or try again at Jul 31st, 2026 11:43 AM.";
      }
      if (s.includes("review-result")) return "";
      return "{}";
    });

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    expect((failingCall![2] as Record<string, unknown>).failingReason).toBe("transient-review");
  });

  // The role resolves from live config (project roles, and the worker's crew,
  // which the ⌥i reviewer row rewrites). Re-resolved when the output is read, a
  // change made while the resolver ran picked the other harness's stream rule
  // and error shapes, so a Codex quota cutoff counted as a real failure.
  it("classifies a resolver's output by the harness it was launched on", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { resolver: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        resolveAttempts: 1,
      }),
    ]);
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });
    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("resolving");

    // The resolver role moves back to Claude while the Codex resolver runs.
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject" } as ReturnType<typeof tryGetProject>);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (s.endsWith(".stderr")) {
        return "ERROR: You've hit your usage limit. Upgrade to Plus to continue using Codex "
          + "(https://chatgpt.com/explore/plus), or try again at Jul 31st, 2026 11:43 AM.";
      }
      if (s.includes("review-result")) return "";
      return "{}";
    });
    vi.mocked(isAncestor).mockReturnValue(false); // verification fails
    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "failing", failingReason: "transient-review",
    });
  });

  it("stores resolver body when it parses even if verification fails", () => {
    setupResolver();
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Tried to rebase.\nFAILED";
      return "{}";
    });

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ lastResolveBody: "Tried to rebase." }),
    );
  });

  it("worker push during resolving resets to working and clears budget", () => {
    setupResolver({ lastSeenSha: "origin-baseline" });
    vi.mocked(getRemoteTrackingSha).mockReturnValue("worker-pushed-sha");
    vi.mocked(getCommitSummary).mockReturnValue("abc123 new worker commit");

    poll("myproject");

    const resetCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(resetCall).toBeDefined();
    const fields = resetCall![2] as Record<string, unknown>;
    expect(fields.resolveAttempts).toBe(0);
    expect(fields.preResolveSha).toBeUndefined();
    expect(fields.pendingReviewAt).toEqual(expect.any(Number));
    expect(forcePushBranch).not.toHaveBeenCalled();
  });

  it("does not process resolver output while the window is still alive", () => {
    setupResolver();
    vi.mocked(windowExists).mockReturnValue(true); // still alive
    vi.mocked(getRemoteTrackingSha).mockReturnValue("mid-rebase-push"); // reviewer pushed mid-session

    poll("myproject");

    // Neither reset-to-working nor verify-and-merge should fire.
    expect(updateWorkerFields).not.toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
  });
});

describe("poll — ci-fixing state", () => {
  function setupCiFix(
    overrides: Partial<import("../src/dashboard/registry.js").WorkerEntry> = {},
  ): void {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "ci-fixing",
        reviewWindowName: "_myproject-ci-fix-bold-ash",
        preCiFixSha: "pre-fix-sha",
        ciFixAttempts: 1,
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        lastSeenSha: "origin-baseline",
        failingSha: "pre-fix-sha",
        ...overrides,
      }),
    ]);
    // Default: ci-fix agent has exited (window gone).
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-ci-fix-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("ci-fix-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("ci-fix-result")) return "Patched lint config.\nFIXED";
      return "{}";
    });
    vi.mocked(getRemoteTrackingSha).mockReturnValue("origin-baseline");
  }

  it("returns false while the ci-fix window is still alive", () => {
    setupCiFix();
    vi.mocked(windowExists).mockReturnValue(true);

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalled();
  });

  it("transitions to merge-pending when FIXED and the agent pushed a new SHA", () => {
    setupCiFix();
    // Agent committed locally and pushed; both local HEAD and remote
    // tracking ref advanced to the new SHA — a single ref read returns
    // the same value across the handler's reads, so we use a single
    // mockReturnValue rather than a per-call sequence.
    vi.mocked(getBranchHeadSha).mockReturnValue("post-fix-sha");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("post-fix-sha");

    poll("myproject");

    const mpCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "merge-pending",
    );
    expect(mpCall).toBeDefined();
    // Success is log-only now — no operator alert for the routine push.
    const successAlert = vi.mocked(addAlert).mock.calls.find(
      c => String((c[0] as { message?: string }).message ?? "").includes("CI fix-agent pushed fix"),
    );
    expect(successAlert).toBeUndefined();
    expect(log.info).toHaveBeenCalledWith("poller", "ci-fix pushed", expect.anything());
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  // The ci-fix agent pushes the worktree's HEAD. A worker edit made while it
  // ran (marked by the hook) must not merge on the strength of the agent's
  // verified push: the merge queue sends the worker back through review.
  it("sends a worker that edited during the ci-fix run back to review instead of merging", () => {
    setupCiFix({ reviewInterruptedAt: Date.now() });
    vi.mocked(getBranchHeadSha).mockReturnValue("post-fix-sha");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("post-fix-sha");

    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("merge-pending");

    poll("myproject");

    expect(mergeToBase).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "working", pendingReviewAt: expect.any(Number), reviewInterruptedAt: undefined,
    });
  });

  it("retries when FIXED but no push happened (HEAD did not advance)", () => {
    setupCiFix();
    // Verdict says FIXED but the agent didn't push — preCiFixSha unchanged.
    vi.mocked(getBranchHeadSha).mockReturnValue("pre-fix-sha");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "ci-fixing", ciFixAttempts: 2, preCiFixSha: "pre-fix-sha",
    }));
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "merge-pending",
    }));
    expect(newDashboardWindow).toHaveBeenCalled();
  });

  it.each(["FAILED", "FIXED"])("keeps an unpushed repair out of merging after %s and accepts a later verified push", verdict => {
    setupCiFix({ failingCheckSummary: "test (failure): original job" });
    vi.mocked(getBranchHeadSha).mockReturnValue("local-repair-sha");
    vi.mocked(fs.readFileSync).mockImplementation(p =>
      String(p).includes("ci-fix-result") ? `Local repair, push blocked.\n${verdict}` : "{}",
    );
    poll("myproject");
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "merge-pending",
    }));
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "ci-fixing", ciFixAttempts: 2, preCiFixSha: "pre-fix-sha",
    }));
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      failingCheckSummary: "test (failure): original job",
    }));
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(newDashboardWindow).toHaveBeenCalledOnce();

    vi.mocked(fs.readFileSync).mockImplementation(p =>
      String(p).includes("ci-fix-result") ? "Published existing repair.\nFIXED" : "{}",
    );
    vi.mocked(getRemoteTrackingSha).mockReturnValue("local-repair-sha");
    poll("myproject");
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "merge-pending", lastSeenSha: "local-repair-sha",
    }));
  });

  it("exhausts the retry budget without merging or discarding an unpublished repair", () => {
    setupCiFix();
    vi.mocked(getBranchHeadSha).mockReturnValue("local-repair-sha");
    for (let attempt = 1; attempt <= 3; attempt++) poll("myproject");
    expect(newDashboardWindow).toHaveBeenCalledTimes(2);
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "failing", failingReason: "ci", ciFixAttempts: 0,
    }));
    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "merge-pending",
    }));
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
  });

  it("escalates to failing when verdict FAILED and budget is exhausted", () => {
    setupCiFix({ ciFixAttempts: 3 });
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("ci-fix-result")) return "Logs unreadable.\nFAILED";
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre-fix-sha");

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    const fields = failingCall![2] as Record<string, unknown>;
    expect(fields.failingReason).toBe("ci");
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "error",
      message: expect.stringContaining("exhausted"),
    }));
    // A genuine failure (remote ref did not advance) IS ledgered.
    expect(recordCiFixOutcome).toHaveBeenCalled();
  });

  it("escalates with the kick-recoverable transient-review reason when the ci-fix agent hit a transient API error", () => {
    setupCiFix({ ciFixAttempts: 3 });
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("ci-fix-result") ? "API Error: 503 Service Unavailable" : "{}",
    );
    vi.mocked(getBranchHeadSha).mockReturnValue("pre-fix-sha");

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    expect((failingCall![2] as Record<string, unknown>).failingReason).toBe("transient-review");
  });

  it("escalates recoverably (transient-review) when a Codex ci-fix agent hits its usage/quota limit", () => {
    // Same cross-phase guard as the resolver: a foreign ci-fix agent's Codex
    // usage-limit surfaces only through quotaLimitResetHint, not isTransientError,
    // so it must NOT mis-escalate to the kick-refused `ci` reason.
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { ciFix: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    setupCiFix({ ciFixAttempts: 3 });
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (s.endsWith(".stderr")) {
        return "ERROR: You've hit your usage limit. Upgrade to Plus to continue using Codex "
          + "(https://chatgpt.com/explore/plus), or try again at Jul 31st, 2026 11:43 AM.";
      }
      if (s.includes("ci-fix-result")) return "";
      return "{}";
    });
    vi.mocked(getBranchHeadSha).mockReturnValue("pre-fix-sha");

    poll("myproject");

    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    expect((failingCall![2] as Record<string, unknown>).failingReason).toBe("transient-review");
  });

  it("classifies a ci-fix agent's output by the harness it was launched on", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      roles: { ciFix: { harness: "codex" } },
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(getGitHubRepoSlug).mockReturnValue("owner/repo");
    vi.mocked(checkCiStatus).mockReturnValue({
      kind: "failed", failed: [{ name: "test", conclusion: "failure" }],
    });
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        agentStatus: "idle",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        ciFixAttempts: 2,
      }),
    ]);
    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("ci-fixing");

    // The ci-fix role moves back to Claude while the Codex agent runs.
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject" } as ReturnType<typeof tryGetProject>);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-ci-fix-"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      const s = String(p);
      if (s.endsWith(".stderr")) {
        return "ERROR: You've hit your usage limit. Upgrade to Plus to continue using Codex "
          + "(https://chatgpt.com/explore/plus), or try again at Jul 31st, 2026 11:43 AM.";
      }
      if (s.includes("ci-fix-result")) return "";
      return "{}";
    });
    poll("myproject");

    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({
      prState: "failing", failingReason: "transient-review",
    });
  });

  it("times out to failing and resets the ci-fix budget", () => {
    const REVIEW_TIMEOUT_MS = 2 * 60 * 60 * 1000;
    setupCiFix({
      ciFixAttempts: 2,
      reviewStartedAt: Date.now() - REVIEW_TIMEOUT_MS - 60 * 1000,
    });
    // Agent window still alive past the cap — a hung ci-fix agent.
    vi.mocked(windowExists).mockReturnValue(true);
    vi.mocked(getBranchHeadSha).mockReturnValue("hung-head-sha");

    poll("myproject");

    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-ci-fix-bold-ash");
    const failingCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => (c[2] as Record<string, unknown>).prState === "failing",
    );
    expect(failingCall).toBeDefined();
    const fields = failingCall![2] as Record<string, unknown>;
    expect(fields.failingReason).toBe("ci");
    // The timeout park resets the budget so a worker that recovers from one
    // timeout doesn't carry a reduced budget into later merge cycles.
    expect(fields.ciFixAttempts).toBe(0);
    expect(fields.preCiFixSha).toBeUndefined();
  });

  it("resets to working on a worker-authored push during ci-fix", () => {
    setupCiFix({ lastSeenSha: "origin-baseline" });
    vi.mocked(getRemoteTrackingSha).mockReturnValue("worker-pushed-sha");
    vi.mocked(getCommitSummary).mockReturnValue("abc123 worker pushed fix");

    poll("myproject");

    const resetCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "working",
    );
    expect(resetCall).toBeDefined();
    const fields = resetCall![2] as Record<string, unknown>;
    expect(fields.ciFixAttempts).toBe(0);
    expect(fields.preCiFixSha).toBeUndefined();
    expect(fields.pendingReviewAt).toEqual(expect.any(Number));
    // A worker-push interruption is NOT a ci-fix outcome — it must not be
    // ledgered as a failure (mirrors the resolver, which omits it too).
    expect(recordCiFixOutcome).not.toHaveBeenCalled();
  });

  it("still resets when the worker's hooks fired after the attempt launched", () => {
    setupCiFix({ reviewStartedAt: Date.now() - 60_000, lastEventAt: Date.now() - 1_000 });
    vi.mocked(fs.readFileSync).mockImplementation(p =>
      String(p).includes("ci-fix-result") ? "Could not fix.\nFAILED" : "{}");
    vi.mocked(getBranchHeadSha).mockReturnValue("worker-pushed-sha");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("worker-pushed-sha");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining({
      prState: "working", ciFixAttempts: 0, pendingReviewAt: expect.any(Number),
    }));
    expect(recordCiFixOutcome).not.toHaveBeenCalled();
  });

  // The agent pushes too. Read as a worker push, an agent that pushed and then
  // ended without FIXED reset the budget and re-armed a review, so a failure it
  // could not fix cycled review -> CI red -> ci-fix with no bound.
  it.each([
    [1, "Pushed a guess; this looks CI-specific.\nFAILED", "ci-fixing"],
    [1, "Pushed a tweak, see the commit.", "ci-fixing"],
    [3, "Pushed a guess; this looks CI-specific.\nFAILED", "failing"],
  ])("counts attempt %i against the budget when the agent pushes then ends with %j", (attempts, output, next) => {
    // The worker has been idle since before the agent launched.
    setupCiFix({ ciFixAttempts: attempts, reviewStartedAt: Date.now() - 60_000, lastEventAt: Date.now() - 120_000 });
    vi.mocked(fs.readFileSync).mockImplementation(p => String(p).includes("ci-fix-result") ? output : "{}");
    vi.mocked(getBranchHeadSha).mockReturnValue("agent-pushed-sha");
    vi.mocked(getRemoteTrackingSha).mockReturnValue("agent-pushed-sha");

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working" }));
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", expect.objectContaining(
      next === "failing" ? { prState: "failing", failingReason: "ci" } : { prState: "ci-fixing", ciFixAttempts: 2 },
    ));
    expect(recordCiFixOutcome).toHaveBeenCalledWith("myproject", "bold-ash", undefined, "default",
      expect.objectContaining({ verificationPassed: false }));
  });
});

describe("poll — reviewer prompt", () => {
  function setupForReview() {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", pendingReviewAt: Date.now() }),
    ]);
  }

  it("rebases onto origin, not the local base ref", () => {
    setupForReview();

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    expect(promptCall).toBeDefined();
    expect(String(promptCall![1])).toContain("git rebase refs/remotes/origin/main");
    expect(String(promptCall![1])).not.toMatch(/git rebase main\b/);
  });

  it("includes checks command when configured", () => {
    setupForReview();
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      checks: "npm test",
    } as ReturnType<typeof tryGetProject>);

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    const content = String(promptCall![1]);
    expect(content).toContain("npm test");
    expect(content).toContain("Run checks");
  });

  it("omits checks step when not configured", () => {
    setupForReview();
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject",
      checks: undefined,
    } as ReturnType<typeof tryGetProject>);

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    expect(String(promptCall![1])).not.toContain("Run checks");
  });

  it("includes worker task in prompt", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle",
        pendingReviewAt: Date.now(), task: "refactor the dashboard" }),
    ]);

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    expect(String(promptCall![1])).toContain("refactor the dashboard");
  });

  it("injects the spec warning when the diff modifies a spec file", () => {
    setupForReview();
    vi.mocked(getChangedFiles).mockReturnValue(["docs/STATUS.md"]);
    vi.mocked(readCommittedFiles).mockImplementation((_wt, paths) => new Map(paths
      .filter(p => p.endsWith("STATUS.md"))
      .map(p => [p, "# Spec\n\nIf the code disagrees with this document, the code is wrong."])));

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    const content = String(promptCall![1]);
    expect(content).toContain("Specification files in this diff");
    expect(content).toContain("docs/STATUS.md");
    expect(content).toContain("Do not revert spec changes to match the current implementation");
  });

  it("omits the spec warning when no spec files are in the diff", () => {
    setupForReview();
    vi.mocked(getChangedFiles).mockReturnValue(["src/foo.ts", "test/foo.test.ts"]);

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    expect(String(promptCall![1])).not.toContain("Specification files in this diff");
  });

  it("does not treat a markdown file without the marker as a spec", () => {
    setupForReview();
    vi.mocked(getChangedFiles).mockReturnValue(["README.md"]);
    vi.mocked(readCommittedFiles).mockImplementation((_wt, paths) => new Map(paths
      .filter(p => p === "README.md")
      .map(p => [p, "# Project Readme\n\nThis is a normal readme without spec markers."])));

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    expect(String(promptCall![1])).not.toContain("Specification files in this diff");
  });

  it("scopes the doc-accuracy bullet to descriptive docs only", () => {
    setupForReview();

    poll("myproject");

    const writeFileCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const promptCall = writeFileCalls.find(c =>
      String(c[0]).includes("review-prompt"),
    );
    const content = String(promptCall![1]);
    expect(content).toContain("descriptive documents, not to specification files");
    expect(content).toContain("specs drive the code; do not edit them to match it");
  });

  // launchReview resolves the reviewer before building its prompt: Claude Code
  // loads the AGENTS.md a CLAUDE.md pointer names, so a claude-code reviewer
  // given it inline held it twice. A Codex headless run reads only 32 KiB of it.
  describe("agent docs the reviewer's harness already loads", () => {
    const servePairedDocs = () => vi.mocked(readCommittedFiles).mockImplementation((_wt, paths) => new Map(
      paths.flatMap(p => p === "CLAUDE.md" ? [[p, "@AGENTS.md\n"] as [string, string]]
        : p === "AGENTS.md" ? [[p, "# Agents\n\nAGENTS-BODY"] as [string, string]] : []),
    ));
    const promptWritten = () => String(vi.mocked(fs.writeFileSync).mock.calls.find(c =>
      String(c[0]).includes("review-prompt") && !String(c[0]).includes("settings"))![1]);

    it("names rather than inlines it for a claude-code reviewer", () => {
      setupForReview();
      servePairedDocs();

      poll("myproject");

      expect(promptWritten()).not.toContain("AGENTS-BODY");
      expect(promptWritten()).toContain("AGENTS.md is already in your context");
    });

    it("inlines it for a Codex reviewer", () => {
      vi.mocked(tryGetProject).mockReturnValue({
        path: "/repo/myproject", roles: { reviewer: { harness: "codex" } },
      } as ReturnType<typeof tryGetProject>);
      setupForReview();
      servePairedDocs();

      poll("myproject");

      expect(promptWritten()).toContain("AGENTS-BODY");
    });
  });
});

describe("poll — failing state", () => {
  it("resets debounce when SHA changes", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        failingSha: "old-sha",
        lastSeenSha: "old-sha",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("new-sha");

    poll("myproject");

    expect(getNewCommitSummary).toHaveBeenCalledWith(
      "/tmp/wt/myproject/bold-ash", "old-sha",
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", {
      lastSeenSha: "new-sha",
      lastShaChangeAt: expect.any(String),
    });
  });

  it("schedules a delayed FIFO poke when SHA changes", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        failingSha: "old-sha",
        lastSeenSha: "old-sha",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("new-sha");

    poll("myproject");

    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 30000);
  });

  it("stays in failing after debounce when failingSha matches (requires new commits)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        failingSha: "abc123",
        lastSeenSha: "abc123",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("abc123");

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalled();
  });

  it("transitions back to working after debounce for transient failures", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        lastSeenSha: "abc123",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("abc123");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", {
      prState: "working",
      failingSha: undefined,
      lastSeenSha: undefined,
      lastStateChangeAt: expect.any(Number),
      prStateChangedAt: expect.any(Number),
    });
    // The transition emits no event of its own; without an immediate re-poke
    // the review launch waits for the watchdog's stale re-poke (minutes).
    expect(scheduleDelayedPoke).toHaveBeenCalledWith("myproject", 0);
  });

  it("stays in failing if debounce not elapsed", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        lastSeenSha: "abc123",
        lastShaChangeAt: new Date().toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("abc123");

    poll("myproject");

    expect(updateWorkerFields).not.toHaveBeenCalled();
  });
});

describe("poll — prState this build does not know", () => {
  // The registry guard checks only that prState is a string. "constructor" is
  // an Object.prototype key, which a plain lookup would find on any handler table.
  it.each(["holding", "constructor"])("skips a worker in %s and still polls its siblings", (state) => {
    registryMock._setEntries("myproject", [
      makeWorker({ name: "odd-elm", prState: state as WorkerEntry["prState"] }),
      makeWorker({
        prState: "failing",
        failingSha: "old-sha",
        lastSeenSha: "old-sha",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("new-sha");

    poll("myproject");

    expect(log.error).not.toHaveBeenCalledWith("poller", "error polling worker", expect.anything());
    expect(log.warn).toHaveBeenCalledWith("poller", "unknown prState, skipping worker", {
      worker: "odd-elm",
      data: { project: "myproject", workflow: "default", prState: state },
    });
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", {
      lastSeenSha: "new-sha",
      lastShaChangeAt: expect.any(String),
    });
  });
});

describe("poll — worker with no worktree on record", () => {
  // validate.ts clears worktreePath once the worktree directory is gone, and
  // every lifecycle handler then ran its git in the project checkout instead:
  // the operator's own working directory, where the merge queue runs
  // `git checkout -- .`, rebases, and force-pushes.
  it("keeps the merge queue out of the project checkout", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending", worktreePath: undefined,
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(fastForwardBase).mockReturnValue({ ok: true, advanced: "worktree" });

    poll("myproject");

    expect(cleanWorktree).not.toHaveBeenCalled();
    expect(rebaseBranch).not.toHaveBeenCalled();
    expect(forcePushBranch).not.toHaveBeenCalled();
    expect(mergeToBase).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("merge-pending");
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "warn", worker: "bold-ash", dedupKey: "worktree-missing:myproject:bold-ash",
    }));
  });

  // The resume check read the project checkout's HEAD, which fastForwardBase
  // keeps at origin/<base>, so it looked like a merge that had already landed:
  // the worker's unmerged branch was deleted from origin and recorded merged.
  it("does not finalize a merge-pending worker as merged from the project checkout's HEAD", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending", worktreePath: undefined,
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      }),
    ]);
    vi.mocked(isAncestor).mockReturnValue(true);

    poll("myproject");

    expect(deleteRemoteBranch).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({ prState: "merge-pending" });
    expect(findWorkerByName("myproject", "bold-ash")?.mergeCount).toBeUndefined();
  });

  it("does not launch a reviewer in the project checkout", () => {
    registryMock._setEntries("myproject", [
      makeWorker({ prState: "working", agentStatus: "idle", worktreePath: undefined, pendingReviewAt: Date.now() }),
    ]);

    poll("myproject");

    expect(newDashboardWindow).not.toHaveBeenCalled();
    expect(findWorkerByName("myproject", "bold-ash")?.prState).toBe("working");
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      dedupKey: "worktree-missing:myproject:bold-ash",
    }));
  });

  it("stays quiet for a finished worker with no worktree, which has nothing waiting", () => {
    registryMock._setEntries("myproject", [makeWorker({ prState: "done", worktreePath: undefined })]);

    poll("myproject");

    expect(addAlert).not.toHaveBeenCalled();
  });
});

describe("poll — merged state", () => {
  // The merged handler is two-legged: resume-on-new-commits recovery, then
  // the gate-reopen sweep (replay of the post-merge auto-continue decision
  // for workers stranded in `merged`).
  beforeEach(() => {
    vi.mocked(getCommitSummary).mockReturnValue("");
    vi.mocked(getAutoContinueConfig).mockReturnValue({
      enabled: true, usageThreshold: 95, resumeAfterReset: false,
    });
  });

  function strandedWorker(overrides: Partial<WorkerEntry> = {}) {
    return makeWorker({
      prState: "merged",
      agentStatus: "idle",
      mergedAt: new Date().toISOString(),
      ...overrides,
    });
  }

  it("transitions to working when new commits appear after merge", () => {
    registryMock._setEntries("myproject", [strandedWorker()]);
    vi.mocked(getCommitSummary).mockReturnValue("def456 add new feature");

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "working" }),
    );
    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });

  it("sweep re-dispatches the continue prompt for a stranded worker when the gate is open", () => {
    registryMock._setEntries("myproject", [strandedWorker()]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).toHaveBeenCalledWith(
      "node /usr/local/bin/garden", "myproject", "bold-ash",
    );
    const lastAcCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).lastAutoContinueAt !== undefined,
    );
    expect(lastAcCall).toBeDefined();
  });

  it("surfaces a gate-closed sweep at info, throttled to once per worker", () => {
    vi.mocked(getAutoContinueConfig).mockReturnValue({
      enabled: false, usageThreshold: 95, resumeAfterReset: false,
      pausedUntil: "2099-01-01T00:00:00Z", pausedReason: "5h at 100%",
    });
    registryMock._setEntries("myproject", [strandedWorker()]);

    poll("myproject");
    poll("myproject"); // immediate re-poke — should be throttled, not re-logged

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    const infoBlocks = vi.mocked(log.info).mock.calls.filter(
      c => c[1] === "auto-continue blocked by global gate",
    );
    expect(infoBlocks).toHaveLength(1);
    expect(infoBlocks[0][2]).toMatchObject({ data: { reason: "usage-paused" } });
  });

  // Each poll is a fresh process, so the throttle has to come back from disk:
  // these stamps were written by an earlier poll, not by this process.
  it("throttles the gate-closed line from the record earlier polls left on disk", () => {
    vi.mocked(getAutoContinueConfig).mockReturnValue({
      enabled: false, usageThreshold: 95, resumeAfterReset: false,
      pausedUntil: "2099-01-01T00:00:00Z", pausedReason: "5h at 100%",
    });
    registryMock._setEntries("myproject", [
      strandedWorker(),
      strandedWorker({ name: "calm-bay", worktreePath: "/tmp/wt/myproject/calm-bay", branchName: "calm-bay" }),
    ]);
    const record = path.join(CONTROL_DIR, "gate-blocked-myproject");
    const minutesAgo = (m: number) => Date.now() - m * 60_000;
    fsContents.set(record, `bold-ash ${minutesAgo(30)}\ncalm-bay ${minutesAgo(61)}`);

    poll("myproject");

    const logged = vi.mocked(log.info).mock.calls
      .filter(c => c[1] === "auto-continue blocked by global gate")
      .map(c => c[2]?.worker);
    expect(logged).toEqual(["calm-bay"]);
    const stamps = new Map(fsContents.get(record)!.split("\n").map(line => {
      const [worker, at] = line.split(" ");
      return [worker, Number(at)] as const;
    }));
    expect(stamps.get("bold-ash")).toBeLessThan(minutesAgo(29));
    expect(stamps.get("calm-bay")).toBeGreaterThan(minutesAgo(1));
  });

  it("sweep auto-continues a Codex worker through a usage pause", () => {
    // The pause describes Anthropic quota; a Codex worker spends none, and the
    // gate can only tell from the worker's own harness.
    vi.mocked(getAutoContinueConfig).mockReturnValue({
      enabled: false, usageThreshold: 95, resumeAfterReset: false,
      pausedUntil: "2099-01-01T00:00:00Z", pausedReason: "week at 97%",
    });
    vi.mocked(workerUsageGateExempt).mockImplementation((_project, worker) => worker.harness === "codex");
    registryMock._setEntries("myproject", [strandedWorker({ harness: "codex" })]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).toHaveBeenCalledWith(
      "node /usr/local/bin/garden", "myproject", "bold-ash",
    );
  });

  it("re-logs immediately when a worker re-strands after the gate reopens", () => {
    const gateClosed = {
      enabled: false, usageThreshold: 95, resumeAfterReset: false,
      pausedUntil: "2099-01-01T00:00:00Z", pausedReason: "5h at 100%",
    };
    const gateOpen = { enabled: true, usageThreshold: 95, resumeAfterReset: false };
    const countInfoBlocks = () =>
      vi.mocked(log.info).mock.calls.filter(
        c => c[1] === "auto-continue blocked by global gate",
      ).length;

    // First strand while the gate is closed: logs once, stamping the throttle.
    vi.mocked(getAutoContinueConfig).mockReturnValue(gateClosed);
    registryMock._setEntries("myproject", [strandedWorker()]);
    poll("myproject");
    expect(countInfoBlocks()).toBe(1);

    // Gate reopens: the sweep dispatches and drops the throttle record. A fresh
    // stranded entry (no lastAutoContinueAt) keeps the per-worker idempotency
    // skip from masking the gate-block log on the re-strand below.
    vi.mocked(getAutoContinueConfig).mockReturnValue(gateOpen);
    registryMock._setEntries("myproject", [strandedWorker()]);
    poll("myproject");

    // Gate closes again within the hour: because the record was cleared on
    // reopen, this re-strand logs immediately rather than being suppressed by
    // the stale timestamp from the first closure.
    vi.mocked(getAutoContinueConfig).mockReturnValue(gateClosed);
    registryMock._setEntries("myproject", [strandedWorker()]);
    poll("myproject");
    expect(countInfoBlocks()).toBe(2);
  });

  it("sweep does not double-dispatch inside the stranded window of a prior dispatch", () => {
    registryMock._setEntries("myproject", [
      strandedWorker({ lastAutoContinueAt: Date.now() - 30_000 }),
    ]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });

  it("sweep re-dispatches once the stranded window has passed", () => {
    registryMock._setEntries("myproject", [
      strandedWorker({ lastAutoContinueAt: Date.now() - 61_000 }),
    ]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).toHaveBeenCalled();
  });

  it("sweep does not dispatch while the operator has a draft in the box", () => {
    // Every dispatch's paste found the draft and started its own 15-step
    // re-arm chain (12s apart), so each poke past the stranded window added
    // another chain of detached CLI starts for a worker driven by hand.
    vi.mocked(workerInputBlocker).mockReturnValue("operator draft");
    registryMock._setEntries("myproject", [
      strandedWorker({ lastAutoContinueAt: Date.now() - 61_000 }),
    ]);

    poll("myproject");
    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
    // The worker's entry is passed so garden's own stuck paste, which the
    // continue path submits rather than waits on, does not count as a draft.
    expect(workerInputBlocker).toHaveBeenCalledWith(
      "myproject", "bold-ash", expect.objectContaining({ name: "bold-ash" }),
    );
    const stamped = vi.mocked(updateWorkerFields).mock.calls.some(
      c => (c[2] as Record<string, unknown>).lastAutoContinueAt !== undefined,
    );
    expect(stamped).toBe(false);
  });

  it("sweep skips done-sentinel workers", () => {
    vi.mocked(isDoneSet).mockReturnValue(true);
    registryMock._setEntries("myproject", [strandedWorker()]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });

  it("sweep skips exited workers", () => {
    registryMock._setEntries("myproject", [
      strandedWorker({ agentStatus: "exited" }),
    ]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });

  it("sweep skips mid-turn workers", () => {
    registryMock._setEntries("myproject", [
      strandedWorker({ agentStatus: "working" }),
    ]);

    poll("myproject");

    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });

  it("sweep finishes a stranded grow worker at budget instead of continuing", () => {
    registryMock._setEntries("myproject", [
      strandedWorker({
        workflow: "grow",
        grow: { seed: "harden auth", iteration: 5, maxIterations: 5 },
      }),
    ]);

    poll("myproject");

    expect(setDoneSentinel).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash");
    const doneCall = vi.mocked(updateWorkerFields).mock.calls.find(
      c => c[1] === "bold-ash" && (c[2] as Record<string, unknown>).prState === "done",
    );
    expect(doneCall).toBeDefined();
    expect(dispatchDelayedAutoContinue).not.toHaveBeenCalled();
  });
});

describe("postPush", () => {
  it("is a simple trigger", () => {
    expect(() => postPush()).not.toThrow();
  });
});

describe("poll — ghost sweep wiring", () => {
  // poll() runs sweepGhostEntries on every cycle and refreshes the dashboard
  // when something was dropped — this is what keeps the plot strip's working
  // spinner from staying lit after a fan-out handoff with partial bootstrap
  // failures. Without these assertions a regression that no-ops the call
  // (or stops calling refreshDashboard) would pass silently.
  it("calls refreshDashboard when sweepGhostEntries returns true", () => {
    vi.mocked(sweepGhostEntries).mockReturnValue(true);
    poll("myproject");
    expect(refreshDashboard).toHaveBeenCalled();
  });

  it("does not call refreshDashboard when sweepGhostEntries returns false", () => {
    vi.mocked(sweepGhostEntries).mockReturnValue(false);
    poll("myproject");
    expect(refreshDashboard).not.toHaveBeenCalled();
  });

  it("logs and continues pollProject when sweepGhostEntries throws", () => {
    vi.mocked(sweepGhostEntries).mockImplementation(() => {
      throw new Error("registry read failed");
    });
    expect(() => poll("myproject")).not.toThrow();
    expect(log.error).toHaveBeenCalledWith(
      "poller", "sweepGhostEntries failed",
      expect.objectContaining({
        data: expect.objectContaining({ error: expect.stringContaining("registry read failed") }),
      }),
    );
  });
});

describe("poll — sibling merge notification", () => {
  it("notifies sibling worker when files overlap after merge", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        sessionId: "s1",
        task: "t1",
        worktreePath: "/tmp/wt/myproject/bold-ash",
        branchName: "bold-ash",
      }),
      makeWorker({
        name: "calm-bay",
        prState: "working",
        agentStatus: "idle", // alive
        sessionId: "s2",
        task: "t2",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
      }),
    ]);

    vi.mocked(getChangedFiles)
      .mockReturnValueOnce(["src/foo.ts", "src/bar.ts"])  // merged worker
      .mockReturnValueOnce(["src/foo.ts", "src/baz.ts"]); // sibling

    poll("myproject");

    expect(pasteAndSubmit).toHaveBeenCalledWith(
      "%5",
      expect.stringContaining("src/foo.ts"),
    );
  });

  function overlappingSibling(sibling: Partial<WorkerEntry>): void {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        worktreePath: "/tmp/wt/myproject/bold-ash",
        branchName: "bold-ash",
      }),
      makeWorker({
        name: "calm-bay",
        prState: "working",
        agentStatus: "idle",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
        ...sibling,
      }),
    ]);
    vi.mocked(getChangedFiles)
      .mockReturnValueOnce(["src/foo.ts"])
      .mockReturnValueOnce(["src/foo.ts"]);
  }

  it("names the newest merged commit in the notice", () => {
    overlappingSibling({});
    vi.mocked(getHeadSubject).mockReturnValue("abc1234 fix the parser");

    poll("myproject");

    expect(pasteAndSubmit).toHaveBeenCalledWith("%5",
      expect.stringContaining("just merged into main: abc1234 fix the parser"));
  });

  // getHeadSubject answers "" when git cannot read the worktree, and a `??`
  // fallback keeps that empty string: the notice read "just merged into main: ".
  it("falls back to the worker name when the merged commit is unreadable", () => {
    overlappingSibling({});
    vi.mocked(getHeadSubject).mockReturnValue("");

    poll("myproject");

    expect(pasteAndSubmit).toHaveBeenCalledWith("%5",
      expect.stringContaining("just merged into main: worker bold-ash\n"));
  });

  // The notice is pasted with Enter. In a waiting pane that picks a menu
  // option, resumes a hold, clears a `garden blocked` question as if
  // answered (seen 2026-10-07), or submits the operator's half-typed draft.
  it.each([
    ["asking", { agentStatus: "asking" as const }, () => {}],
    ["held", { agentStatus: "paused" as const }, () => {}],
    ["blocked on the operator", {}, () => vi.mocked(isAwaitingInput).mockReturnValue(true)],
    ["holding a draft", {}, () => vi.mocked(workerInputBlocker).mockReturnValue("operator draft")],
  ])("does not paste into a sibling that is %s", (_label, sibling, arrange) => {
    overlappingSibling(sibling);
    arrange();

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(pasteAndSubmit).not.toHaveBeenCalled();
  });

  // A clean agent exit `exec $SHELL`s the launch wrapper without firing
  // pane-died, so agentStatus still reads idle while the pane is the
  // operator's own shell. Pasted there with Enter, the notice runs as
  // commands, and it quotes a commit subject and file names workers wrote.
  it("does not paste into a sibling whose agent exited to a bare shell", () => {
    overlappingSibling({});
    vi.mocked(paneRunningOnlyShell).mockReturnValue(true);

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(pasteAndSubmit).not.toHaveBeenCalled();
    expect(paneRunningOnlyShell).toHaveBeenCalledWith("%5");
  });

  // For a sibling on another base, that base's whole divergence reads as
  // overlap, and "rebase onto main" would carry main into its branch.
  it("does not notify a sibling merging into a different base", () => {
    overlappingSibling({ baseBranch: "feat/multi-asset" });

    poll("myproject");

    expect(pasteAndSubmit).not.toHaveBeenCalled();
  });

  it("does not notify sibling when no file overlap", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        sessionId: "s1",
        task: "t1",
        worktreePath: "/tmp/wt/myproject/bold-ash",
        branchName: "bold-ash",
      }),
      makeWorker({
        name: "calm-bay",
        prState: "working",
        agentStatus: "idle",
        sessionId: "s2",
        task: "t2",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
      }),
    ]);

    vi.mocked(getChangedFiles)
      .mockReturnValueOnce(["src/foo.ts"])
      .mockReturnValueOnce(["src/bar.ts"]);

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(pasteAndSubmit).not.toHaveBeenCalled();
  });

  it("skips dead sibling (agentStatus=exited)", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        sessionId: "s1",
        task: "t1",
        worktreePath: "/tmp/wt/myproject/bold-ash",
        branchName: "bold-ash",
      }),
      makeWorker({
        name: "calm-bay",
        prState: "working",
        agentStatus: "exited",
        sessionId: "s2",
        task: "t2",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
      }),
    ]);

    vi.mocked(getChangedFiles)
      .mockReturnValueOnce(["src/foo.ts"])
      .mockReturnValueOnce(["src/foo.ts"]);

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(pasteAndSubmit).not.toHaveBeenCalled();
  });

  it("skips sibling whose .garden-done sentinel is set", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        sessionId: "s1",
        task: "t1",
        worktreePath: "/tmp/wt/myproject/bold-ash",
        branchName: "bold-ash",
      }),
      makeWorker({
        name: "calm-bay",
        prState: "working",
        agentStatus: "idle", // alive — only the sentinel should suppress
        sessionId: "s2",
        task: "t2",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
      }),
    ]);

    vi.mocked(getChangedFiles)
      .mockReturnValueOnce(["src/foo.ts"])
      .mockReturnValueOnce(["src/foo.ts"]);
    vi.mocked(isDoneSet).mockImplementation(
      (wt: string | undefined) => wt === "/tmp/wt/myproject/calm-bay",
    );

    poll("myproject");

    expect(mergeToBase).toHaveBeenCalled();
    expect(pasteAndSubmit).not.toHaveBeenCalled();
  });

  it("skips notification for workers in merged state", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        name: "bold-ash",
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        sessionId: "s1",
        task: "t1",
        worktreePath: "/tmp/wt/myproject/bold-ash",
        branchName: "bold-ash",
      }),
      makeWorker({
        name: "calm-bay",
        prState: "merged",
        sessionId: "s2",
        task: "t2",
        worktreePath: "/tmp/wt/myproject/calm-bay",
        branchName: "calm-bay",
      }),
    ]);

    vi.mocked(getChangedFiles).mockReturnValue(["src/foo.ts"]);
    vi.mocked(getCommitSummary).mockImplementation((wtPath: string) => {
      if (wtPath.includes("calm-bay")) return "";
      return "abc123 fix something";
    });

    poll("myproject");

    const changedFilesCalls = vi.mocked(getChangedFiles).mock.calls;
    const calmBayCalls = changedFilesCalls.filter(c => c[0] === "/tmp/wt/myproject/calm-bay");
    expect(calmBayCalls).toHaveLength(0);
  });
});

describe("poll — alerts", () => {
  it("adds alert after 3 repeated failures", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        failCount: 3,
        lastSeenSha: "abc123",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("abc123");

    poll("myproject");

    expect(addAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "error",
        message: expect.stringContaining("failed 3 times"),
      }),
    );
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", {
      prState: "working",
      failingSha: undefined,
      lastSeenSha: undefined,
      lastStateChangeAt: expect.any(Number),
      prStateChangedAt: expect.any(Number),
    });
  });

  it("does not add repeated-failure alert below threshold", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "failing",
        failCount: 2,
        lastSeenSha: "abc123",
        lastShaChangeAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    ]);
    vi.mocked(getBranchHeadSha).mockReturnValue("abc123");

    poll("myproject");

    expect(addAlert).not.toHaveBeenCalled();
  });

  it("resets failCount on successful merge", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "merge-pending",
        mergePendingAt: new Date(Date.now() - 1000).toISOString(),
        failCount: 2,
      }),
    ]);

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "merged", failCount: 0 }),
    );
  });

  it("increments failCount when reviewer cannot fix issues", () => {
    registryMock._setEntries("myproject", [
      makeWorker({
        prState: "reviewing",
        agentStatus: "idle",
        failCount: 1,
        reviewWindowName: "_myproject-review-bold-ash",
        lastSeenSha: "abc123",
      }),
    ]);
    vi.mocked(windowExists).mockImplementation((name: string) =>
      !name.includes("-review-"),
    );
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result"),
    );
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) => {
      if (String(p).includes("review-result")) return "Fundamental issue.\nFAILED";
      return "{}";
    });

    poll("myproject");

    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash",
      expect.objectContaining({ prState: "failing", failCount: 2 }),
    );
  });
});

describe("poll — watchdog self-heal", () => {
  // The watchdog respawns dead pollers; the pollers must return the favor or
  // a dead watchdog stays dead until the next attach (observed 2026-08-28:
  // review timeout fired 40 min late, a worker unprocessed for hours).
  it("respawns the watchdog when its window is missing", () => {
    vi.mocked(windowIndices).mockImplementation((name: string) => (name === "_garden-watchdog" ? [] : [1]));

    poll("myproject");

    const windowNames = vi.mocked(newDashboardWindow).mock.calls.map(c => c[0] as string);
    expect(windowNames).toContain("_garden-watchdog");
  });

  it("leaves a live watchdog alone", () => {
    vi.mocked(windowIndices).mockReturnValue([1]);

    poll("myproject");

    const windowNames = vi.mocked(newDashboardWindow).mock.calls.map(c => c[0] as string);
    expect(windowNames).not.toContain("_garden-watchdog");
  });
});

describe("restartLongLivedPollers", () => {
  const RUNNER = "node /usr/local/bin/garden";

  beforeEach(() => {
    // start*Poller early-returns when the window already exists. In the real
    // flow, stop*Poller has already killed it; here the mock doesn't know
    // about that linkage, so we pretend the windows are gone so the spawn
    // side of restart runs. startProjectPoller now gates on windowIndices
    // (counting by index to survive duplicates), so clear that too.
    vi.mocked(windowExists).mockReturnValue(false);
    vi.mocked(windowIndices).mockReturnValue([]);
    vi.mocked(newDashboardWindowPaned).mockReturnValue("%9");
    vi.mocked(paneRunningOnlyShell).mockReturnValue(true);
  });

  // The loop stamp a poller started by this build carries, read back from a spawn.
  function stampFromSpawn(project: string, runner = RUNNER): string {
    startProjectPoller(project, runner);
    const stamp = vi.mocked(setPaneVar).mock.calls.find(c => c[1] === "garden_poller_loop")![2];
    vi.mocked(setPaneVar).mockClear();
    vi.mocked(newDashboardWindowPaned).mockClear();
    return stamp;
  }

  // Live poller panes as list-panes reports them: [window, pane id, stamp].
  function livePollers(rows: Array<[string, string, string]>): void {
    vi.mocked(tmuxOutput).mockReturnValue(rows.map(r => r.join("\t")).join("\n"));
  }

  const respawnedWindows = () => [
    ...vi.mocked(newDashboardWindow).mock.calls.map(c => c[0] as string),
    ...vi.mocked(newDashboardWindowPaned).mock.calls.map(c => c[0] as string),
  ];

  it("stops and respawns the usage poller and the watchdog", () => {
    restartLongLivedPollers(RUNNER);

    expect(killWindowSafe).toHaveBeenCalledWith("_garden-usage-poller");
    expect(respawnedWindows()).toContain("_garden-usage-poller");
    expect(respawnedWindows()).toContain("_garden-watchdog");
  });

  // Each pass of a project poller's loop execs a fresh `dashboard _poll`, so a
  // rebuild reaches it without a restart — and a restart mid-poll cuts a merge short.
  it("leaves running a project poller whose loop command is current", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    livePollers([["_alpha-poller", "%3", stampFromSpawn("alpha")]]);

    restartLongLivedPollers(RUNNER);

    expect(killWindowsByName).not.toHaveBeenCalledWith("_alpha-poller");
    expect(respawnedWindows()).not.toContain("_alpha-poller");
  });

  it("restarts an idle poller started with a different runner path", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    livePollers([["_alpha-poller", "%3", stampFromSpawn("alpha", "node /gone/worktree/dist/cli.js")]]);

    restartLongLivedPollers(RUNNER);

    expect(killWindowsByName).toHaveBeenCalledWith("_alpha-poller");
    expect(respawnedWindows()).toContain("_alpha-poller");
  });

  it("restarts an idle poller from a build that predates the stamp", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    livePollers([["_alpha-poller", "%3", ""]]);

    restartLongLivedPollers(RUNNER);

    expect(killWindowsByName).toHaveBeenCalledWith("_alpha-poller");
    expect(respawnedWindows()).toContain("_alpha-poller");
  });

  it("leaves a drifted poller alone while it is mid-poll", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    livePollers([["_alpha-poller", "%3", ""]]);
    vi.mocked(paneRunningOnlyShell).mockReturnValue(false);

    restartLongLivedPollers(RUNNER);

    expect(paneRunningOnlyShell).toHaveBeenCalledWith("%3");
    expect(killWindowsByName).not.toHaveBeenCalledWith("_alpha-poller");
  });

  it("restarts no project poller when tmux does not answer", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    vi.mocked(tmuxOutput).mockImplementation(() => { throw new Error("no server running"); });

    restartLongLivedPollers(RUNNER);

    expect(killWindowsByName).not.toHaveBeenCalledWith("_alpha-poller");
    expect(respawnedWindows()).toContain("_garden-watchdog");
  });

  it("restarts drifted project pollers before the watchdog", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    livePollers([["_alpha-poller", "%3", ""]]);

    restartLongLivedPollers(RUNNER);

    const pollerKill = vi.mocked(killWindowsByName).mock.calls.findIndex(c => c[0] === "_alpha-poller");
    const watchdogSpawn = vi.mocked(newDashboardWindow).mock.calls.findIndex(c => c[0] === "_garden-watchdog");
    expect(vi.mocked(killWindowsByName).mock.invocationCallOrder[pollerKill])
      .toBeLessThan(vi.mocked(newDashboardWindow).mock.invocationCallOrder[watchdogSpawn]);
  });

  it("skips projects that have no live workers", () => {
    registryMock._setEntries("alpha", []);
    livePollers([["_alpha-poller", "%3", ""]]);

    restartLongLivedPollers(RUNNER);

    expect(killWindowsByName).not.toHaveBeenCalledWith("_alpha-poller");
  });

  it("keeps going when an individual poller restart throws", () => {
    registryMock._setEntries("alpha", [makeWorker({ name: "bold-ash" })]);
    registryMock._setEntries("beta",  [makeWorker({ name: "hot-moss" })]);
    livePollers([["_alpha-poller", "%3", ""], ["_beta-poller", "%4", ""]]);
    // throw on alpha's teardown so beta still gets restarted.
    vi.mocked(killWindowsByName).mockImplementation((name: string) => {
      if (name === "_alpha-poller") throw new Error("tmux gone");
      return 0;
    });

    expect(() => restartLongLivedPollers(RUNNER)).not.toThrow();
    expect(killWindowsByName).toHaveBeenCalledWith("_beta-poller");
  });
});

describe("startProjectPoller — window convergence", () => {
  beforeEach(() => {
    vi.mocked(tryGetProject).mockReturnValue(
      { path: "/repo/solo" } as ReturnType<typeof tryGetProject>);
  });

  const newWindowNames = () =>
    vi.mocked(newDashboardWindowPaned).mock.calls.map(c => c[0]);

  it("spawns a poller window when none exists", () => {
    vi.mocked(windowIndices).mockReturnValue([]);
    startProjectPoller("solo", "node /usr/local/bin/garden");
    expect(newWindowNames()).toContain("_solo-poller");
    expect(dedupeWindows).not.toHaveBeenCalled();
  });

  it("stamps the new pane with a hash of its loop command", () => {
    vi.mocked(windowIndices).mockReturnValue([]);
    vi.mocked(newDashboardWindowPaned).mockReturnValue("%9");
    startProjectPoller("solo", "node /usr/local/bin/garden");
    expect(setPaneVar).toHaveBeenCalledWith("%9", "garden_poller_loop", expect.stringMatching(/^[0-9a-f]{16}$/));
  });

  it("no-ops when exactly one poller window is live", () => {
    vi.mocked(windowIndices).mockReturnValue([7]);
    startProjectPoller("solo", "node /usr/local/bin/garden");
    expect(newWindowNames()).toHaveLength(0);
    expect(dedupeWindows).not.toHaveBeenCalled();
  });

  it("collapses duplicates instead of spawning another (the runaway-loop fix)", () => {
    vi.mocked(windowIndices).mockReturnValue([7, 12, 19]);
    startProjectPoller("solo", "node /usr/local/bin/garden");
    expect(dedupeWindows).toHaveBeenCalledWith("_solo-poller");
    expect(newWindowNames()).toHaveLength(0);
  });

  // The duplicate-window race: two independent processes (watchdog heal,
  // post-rebuild restart, validate-on-attach, worker create) each run the
  // windowIndices check-then-spawn. windowIndices is a snapshot, not a claim,
  // so both can see zero windows and both spawn. The mkfifo election doesn't
  // serialize them — the FIFO file persists after an unclean poller death, so
  // the respawn case skips the election entirely. The fix wraps the whole
  // check-and-spawn in a per-project file lock; the second caller acquires it
  // only after the first's new-window registered, sees one window, and no-ops.
  // A true cross-process interleave isn't reproducible in single-process
  // vitest, so this pins the mechanism: the spawn happens inside the lock.
  it("runs the check-and-spawn inside the per-project spawn lock", () => {
    vi.mocked(windowIndices).mockReturnValue([]);
    let lockOwner = "";
    vi.mocked(fs.writeSync).mockImplementationOnce((_fd, data) => {
      lockOwner = String(data);
      return Buffer.byteLength(lockOwner);
    });
    vi.mocked(fs.readFileSync).mockImplementation((filePath) =>
      String(filePath).includes("solo-poller.spawn.lock") ? lockOwner : "{}",
    );

    startProjectPoller("solo", "node /usr/local/bin/garden");

    const lockOpenIdx = vi.mocked(fs.openSync).mock.calls.findIndex(
      c => String(c[0]).includes("solo-poller.spawn.lock"),
    );
    expect(lockOpenIdx).toBeGreaterThanOrEqual(0);

    // new-window must fall between the lock's acquire (openSync) and release
    // (unlinkSync of the lock file) — proving the spawn is serialized.
    const lockUnlinkIdx = vi.mocked(fs.unlinkSync).mock.calls.findIndex(
      c => String(c[0]).includes("solo-poller.spawn.lock"),
    );
    const spawnIdx = vi.mocked(newDashboardWindowPaned).mock.calls.findIndex(c => String(c[0]).includes("poller"));
    expect(spawnIdx).toBeGreaterThanOrEqual(0);

    const acquireOrder = vi.mocked(fs.openSync).mock.invocationCallOrder[lockOpenIdx];
    const spawnOrder = vi.mocked(newDashboardWindowPaned).mock.invocationCallOrder[spawnIdx];
    const releaseOrder = vi.mocked(fs.unlinkSync).mock.invocationCallOrder[lockUnlinkIdx];
    expect(acquireOrder).toBeLessThan(spawnOrder);
    expect(spawnOrder).toBeLessThan(releaseOrder);
  });
});

// The poll FIFO is a live poller's only wake source, and the poller holds its
// inode open: unlinked under a poller that survived, no poke reaches it again
// and nothing recreates the path while its window exists.
describe("stopProjectPoller — the poll FIFO", () => {
  const FIFO = "/tmp/fake-sessions/solo-poll-signal";
  const fifoUnlinked = () => vi.mocked(fs.unlinkSync).mock.calls.some(c => c[0] === FIFO);

  // What has-session prints when it fails; every other tmux call is mocked.
  function hasSessionFails(stderr: string): void {
    vi.mocked(execFileSync).mockImplementation(((cmd: string, args?: readonly string[]) => {
      if (cmd === "tmux" && args?.[0] === "has-session") {
        throw Object.assign(new Error("Command failed: tmux has-session"), {
          status: 1, stderr: Buffer.from(`${stderr}\n`),
        });
      }
      return "";
    }) as typeof execFileSync);
  }

  // A garden run inside an agent sandbox: the socket is denied, so the kill
  // below it does nothing and the window list reads empty.
  it("keeps the FIFO when tmux does not answer", () => {
    hasSessionFails("error connecting to /private/tmp/tmux-501/default (Operation not permitted)");
    vi.mocked(windowIndices).mockReturnValue([]);

    stopProjectPoller("solo");

    expect(fifoUnlinked()).toBe(false);
  });

  it("keeps the FIFO when the poller window survives the kill", () => {
    vi.mocked(windowIndices).mockReturnValue([4]);

    stopProjectPoller("solo");

    expect(killWindowsByName).toHaveBeenCalledWith("_solo-poller");
    expect(fifoUnlinked()).toBe(false);
  });

  it("unlinks the FIFO once tmux answers that no poller window is left", () => {
    vi.mocked(windowIndices).mockReturnValue([]);

    stopProjectPoller("solo");

    expect(killWindowsByName).toHaveBeenCalledWith("_solo-poller");
    expect(fifoUnlinked()).toBe(true);
  });

  it("unlinks the FIFO when tmux answers that no dashboard is running", () => {
    hasSessionFails("can't find session: garden-dashboard");
    vi.mocked(windowIndices).mockReturnValue([]);

    stopProjectPoller("solo");

    expect(fifoUnlinked()).toBe(true);
  });
});

// `garden poke` ensures a poller before it pokes, and is meant to work from a
// worker pane. There the tmux socket is denied, so the window probe reads
// "missing", and the spawn lock sits in the control tree the sandbox cannot
// write: trying the spawn threw before the poke went out.
describe("ensureProjectPoller", () => {
  const spawnLockOpened = () =>
    vi.mocked(fs.openSync).mock.calls.some(c => String(c[0]).includes("solo-poller.spawn.lock"));

  beforeEach(() => {
    vi.mocked(tryGetProject).mockReturnValue(
      { path: "/repo/solo" } as ReturnType<typeof tryGetProject>);
    vi.mocked(windowExists).mockReturnValue(false);
    vi.mocked(windowIndices).mockReturnValue([]);
  });

  it("leaves the poller alone when tmux does not answer", () => {
    vi.mocked(execFileSync).mockImplementation(((cmd: string, args?: readonly string[]) => {
      if (cmd === "tmux" && args?.[0] === "has-session") {
        throw Object.assign(new Error("Command failed: tmux has-session"), {
          status: 1,
          stderr: Buffer.from("error connecting to /private/tmp/tmux-501/default (Operation not permitted)\n"),
        });
      }
      return "";
    }) as typeof execFileSync);

    ensureProjectPoller("solo", "node /usr/local/bin/garden");

    expect(spawnLockOpened()).toBe(false);
    expect(newDashboardWindowPaned).not.toHaveBeenCalled();
  });

  it("spawns a missing poller when tmux answers", () => {
    ensureProjectPoller("solo", "node /usr/local/bin/garden");

    expect(spawnLockOpened()).toBe(true);
    expect(vi.mocked(newDashboardWindowPaned).mock.calls.map(c => c[0])).toContain("_solo-poller");
  });
});

describe("claude-code adapter isTransientError", () => {
  // Pure detector — no fs/tmux/registry interaction. Moved onto the harness
  // adapter (the error shapes are Anthropic's); tests live here rather
  // than a dedicated file so the module's existing mocks don't need to be
  // duplicated. See poller-review.ts handleTransientReviewFailure.
  it("matches a 500 Internal server error tail", async () => {
    const { claudeCodeAdapter } = await import("../src/dashboard/harness/claude-code.js");
    const isTransientReviewFailureTail = claudeCodeAdapter.isTransientError;
    const output = [
      "Looking at the diff...",
      "Everything looks reasonable here.",
      "API Error: 500 Internal server error. This is a server-side issue, usually temporary — try again in a moment.",
    ].join("\n");
    expect(isTransientReviewFailureTail(output)).toBe(true);
  });

  it("matches a 529 overloaded_error JSON tail", async () => {
    const { claudeCodeAdapter } = await import("../src/dashboard/harness/claude-code.js");
    const isTransientReviewFailureTail = claudeCodeAdapter.isTransientError;
    const output = `Some reviewer body text.\nAPI Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`;
    expect(isTransientReviewFailureTail(output)).toBe(true);
  });

  it("matches a 429 rate_limit_error tail", async () => {
    const { claudeCodeAdapter } = await import("../src/dashboard/harness/claude-code.js");
    const isTransientReviewFailureTail = claudeCodeAdapter.isTransientError;
    const output = `API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"..."}}`;
    expect(isTransientReviewFailureTail(output)).toBe(true);
  });

  it("does not match a reviewer that merely mentions API errors in body text", async () => {
    const { claudeCodeAdapter } = await import("../src/dashboard/harness/claude-code.js");
    const isTransientReviewFailureTail = claudeCodeAdapter.isTransientError;
    // The line is in the middle, not the tail. The verdict line at the bottom
    // would have been parsed in the normal path; only unparsed output reaches
    // this detector, and we don't want body-text false positives.
    const output = [
      "The error handling for API Error: 500 looks fine to me.",
      "Tests pass.",
      "Body continues for many lines after this.",
      "Line 4",
      "Line 5",
      "Line 6",
      "Some closing thought without a verdict token.",
    ].join("\n");
    expect(isTransientReviewFailureTail(output)).toBe(false);
  });

  it("does not match a 4xx that isn't rate-limit (e.g. 400 bad request)", async () => {
    const { claudeCodeAdapter } = await import("../src/dashboard/harness/claude-code.js");
    const isTransientReviewFailureTail = claudeCodeAdapter.isTransientError;
    // 400/401/403/404 indicate operator-action failures (auth, malformed
    // request) — auto-retry would just burn the budget. The detector is
    // scoped to 5xx and 429.
    const output = `API Error: 400 Bad Request`;
    expect(isTransientReviewFailureTail(output)).toBe(false);
  });

  it("does not match empty or whitespace-only output", async () => {
    const { claudeCodeAdapter } = await import("../src/dashboard/harness/claude-code.js");
    const isTransientReviewFailureTail = claudeCodeAdapter.isTransientError;
    expect(isTransientReviewFailureTail("")).toBe(false);
    expect(isTransientReviewFailureTail("   \n  \n")).toBe(false);
  });
});

// Every transition that ends or restarts a review cycle clears the whole retry
// set. The one-shot unparseable marker was cleared by only three of the eleven
// sites that cleared the retry counters, so a cycle ended by a worker push, an
// edit, a timeout or a failing park left it set, and the next cycle's first
// unparseable verdict went straight to `failing` instead of getting its retry.
describe("poll — review-cycle resets clear every retry field", () => {
  const RETRY_FIELDS = [
    "reviewRetryCount", "unparseableRetryCount", "quotaRetryCount",
    "reviewFallbackHarness", "reviewRetryAt", "unparseableReviewAt",
  ] as const;
  const PAST_CAP_AGO = Date.now() - 2 * 60 * 60 * 1000 - 60 * 1000;
  const current = () => findWorkerByName("myproject", "bold-ash")!;
  const leftOver = () => RETRY_FIELDS.filter((f) => current()[f] !== undefined);
  // Every field mid-cycle, as a review that already retried leaves it; cases
  // override the ones their path keys on.
  const seeded = (overrides: Partial<WorkerEntry> = {}): WorkerEntry => makeWorker({
    prState: "reviewing",
    reviewWindowName: "_myproject-review-bold-ash",
    lastSeenSha: "abc123",
    preReviewSha: "pre456",
    reviewRetryCount: 1,
    unparseableRetryCount: 1,
    quotaRetryCount: 1,
    reviewFallbackHarness: "claude-code",
    reviewRetryAt: Date.now() - 1000,
    unparseableReviewAt: Date.now() - 1000,
    ...overrides,
  });
  const reviewerExitedWith = (output: string) => {
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockImplementation((p: unknown) => String(p).includes("review-result"));
    vi.mocked(fs.readFileSync).mockImplementation((p: unknown) =>
      String(p).includes("review-result") ? output : "{}");
  };

  it("when transient retries run out", () => {
    registryMock._setEntries("myproject", [seeded({ reviewRetryCount: 3 })]);
    reviewerExitedWith(`API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`);
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");
    poll("myproject");
    expect(current().failingReason).toBe("transient-review");
    expect(leftOver()).toEqual([]);
  });

  it("when quota retries run out", () => {
    registryMock._setEntries("myproject", [seeded({ quotaRetryCount: 24 })]);
    reviewerExitedWith("You've hit your session limit · resets 3:40pm");
    vi.mocked(getBranchHeadSha).mockReturnValue("pre456");
    poll("myproject");
    expect(current().failingReason).toBe("quota");
    expect(leftOver()).toEqual([]);
  });

  it("when pushing an unparseable verdict's commits fails", () => {
    registryMock._setEntries("myproject", [seeded({ unparseableReviewAt: undefined })]);
    reviewerExitedWith("ran the suite; no verdict line");
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");
    vi.mocked(forcePushBranch).mockImplementation(() => { throw new Error("rejected"); });
    poll("myproject");
    expect(current().failingReason).toBe("code");
    expect(leftOver()).toEqual([]);
  });

  it("when an unparseable verdict has used its retry", () => {
    registryMock._setEntries("myproject", [seeded()]);
    reviewerExitedWith("still no verdict line");
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");
    poll("myproject");
    expect(current().failingReason).toBe("unparseable-verdict");
    expect(leftOver()).toEqual([]);
  });

  it("on a CLEAN verdict", () => {
    registryMock._setEntries("myproject", [seeded()]);
    reviewerExitedWith("Looks good.\nCLEAN");
    poll("myproject");
    expect(current().prState).toBe("merge-pending");
    expect(leftOver()).toEqual([]);
  });

  it("on a FAILED verdict", () => {
    registryMock._setEntries("myproject", [seeded()]);
    reviewerExitedWith("Could not fix the race.\nFAILED");
    poll("myproject");
    expect(current().failingReason).toBe("code");
    expect(leftOver()).toEqual([]);
  });

  it("when the worker pushes during the review", () => {
    registryMock._setEntries("myproject", [seeded()]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("def456");
    poll("myproject");
    expect(current().prState).toBe("working");
    expect(leftOver()).toEqual([]);
  });

  it("when the worker edits the worktree during the review", () => {
    registryMock._setEntries("myproject", [seeded({ reviewInterruptedAt: Date.now() })]);
    poll("myproject");
    expect(current().prState).toBe("working");
    expect(leftOver()).toEqual([]);
  });

  it("when the review times out", () => {
    registryMock._setEntries("myproject", [seeded({ reviewStartedAt: PAST_CAP_AGO })]);
    poll("myproject");
    expect(current().failingReason).toBe("review-timeout");
    expect(leftOver()).toEqual([]);
  });

  it("except the one-shot marker its own re-queue sets", () => {
    registryMock._setEntries("myproject", [seeded({ unparseableReviewAt: undefined })]);
    reviewerExitedWith("ran the suite; no verdict line");
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");
    poll("myproject");
    expect(current().prState).toBe("working");
    expect(leftOver()).toEqual(["unparseableReviewAt"]);
  });

  it("so the cycle after a worker push gets its own unparseable retry", () => {
    registryMock._setEntries("myproject", [seeded()]);
    vi.mocked(windowExists).mockImplementation((name: string) => !name.includes("-review-"));
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(getRemoteTrackingSha).mockReturnValue("def456");
    poll("myproject");
    // The next review of the pushed commits: its reviewer commits work but
    // emits no verdict.
    Object.assign(current(), {
      prState: "reviewing", reviewWindowName: "_myproject-review-bold-ash",
      lastSeenSha: "def456", preReviewSha: "def456",
    });
    reviewerExitedWith("ran the suite; no verdict line");
    vi.mocked(getBranchHeadSha).mockReturnValue("post789");
    poll("myproject");
    expect(current().prState).toBe("working");
    expect(current().unparseableReviewAt).toEqual(expect.any(Number));
    expect(forcePushBranch).toHaveBeenCalledWith("/tmp/wt/myproject/bold-ash", "bold-ash");
  });
});

// A timed-out resolver parks in the kick-recoverable `review-timeout`. The
// attempt that timed out was counted at its launch, so a budget carried through
// the recovery escalates the next conflict without launching a resolver — the
// reason escalateResolveBudget resets it on its own park.
describe("poll — resolver timeout", () => {
  const PAST_CAP_AGO = Date.now() - 2 * 60 * 60 * 1000 - 60 * 1000;

  it("resets the resolve budget, so the next conflict still gets a resolver", () => {
    registryMock._setEntries("myproject", [makeWorker({
      prState: "resolving",
      reviewWindowName: "_myproject-review-bold-ash",
      reviewStartedAt: PAST_CAP_AGO,
      lastSeenSha: "abc123",
      resolveAttempts: 2,
      preResolveSha: "pre456",
      lastResolveBody: "conflict in src/foo.ts",
    })]);
    poll("myproject");
    const entry = findWorkerByName("myproject", "bold-ash")!;
    expect(entry.failingReason).toBe("review-timeout");
    expect(entry.resolveAttempts).toBe(0);
    expect(entry.preResolveSha).toBeUndefined();
    expect(entry.lastResolveBody).toBeUndefined();

    // Recovered (kicked and re-reviewed) back to the merge queue, which hits
    // a conflict again.
    Object.assign(entry, {
      prState: "merge-pending", agentStatus: "idle",
      mergePendingAt: new Date(Date.now() - 1000).toISOString(),
      failingReason: undefined, failingSha: undefined,
    });
    vi.mocked(rebaseBranch).mockReturnValue({ kind: "conflict" });
    poll("myproject");
    expect(findWorkerByName("myproject", "bold-ash")).toMatchObject({ prState: "resolving", resolveAttempts: 1 });
  });
});
