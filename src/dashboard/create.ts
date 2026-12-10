// Dashboard creation: initial setup, pane layout, worker resumption.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  dashboardExists,
  DASHBOARD_SESSION,
} from "../session.js";
import { atomicWriteFile } from "./atomic-write.js";
import { loadConfig, tryGetProject, getFocusedProjectNames, firstFocusedPlotName, plotNames, resolveBeadsDir, getRightColumnPercent, getLeftColumnPercent, SESSIONS_DIR, type ProjectConfig } from "../config.js";
import { buildRulesContext, buildWorktreeRules } from "../rules.js";
import { type DashboardState, readDashState, writeDashState, withStateLock, STATE_FILE } from "./state.js";
import { restoreFromHidden } from "./layout.js";
import { setupKeybindings } from "./hotkeys.js";
import { refreshDashboard, setupStatusBar, buildStatusCommand, buildUsageCommand, buildHistoryCommand, buildAlertsCommand, updateHeaderVar, installInputGuard, setPaneProjectColor, statusRenderedHeight, usageRenderedHeight } from "./header.js";
import { renderQuickStatus } from "../commands/status.js";
import { formatLogsPaneLabel } from "../commands/logs.js";
import {
  tmux, tmuxOutput, tmuxSplit, setPaneTitle, setPaneLabel, setPaneVar,
  getFirstPaneId, shellEscape, tmuxDoubleQuote, newDashboardWindow,
  getPaneSize, resizeWindow, listSessionPanes, disablePaneInput, enablePaneInput, lockPaneMouse,
  killWindowSafe, isTmuxForkFailure, windowNameSuppressionArgs,
} from "./tmux.js";
import {
  readRegistry, updateWorkerFields, updateWorkerFieldsIf, resolveResumeAgentStatus,
  type ResumeAgentStatus, type ResumeRetry, type WorkerEntry,
} from "./registry.js";
import { addAlert } from "./alerts.js";
import { log, truncateLog } from "./log.js";
import { validateAndHeal } from "./validate.js";
import { startProjectPoller, restartLongLivedPollers } from "./poller-window.js";
import { fifoPokeShell, signalFifoPath } from "./poller-fifo.js";
import { startUsagePoller } from "./usage-poller.js";
import { startWatchdog } from "./watchdog.js";
import { installPollTriggerHook, worktreeExists as wtExists, getWorkerBaseBranch, getRemoteHost, getGitCommonDir, getWorktreeAdminDir, worktreePath } from "./git.js";
import { dispatchDelayedContinue } from "./continue.js";
import { resolveGardenRunner, resolveHookRunner } from "./runner.js";
import { capturePtyFailure, respawnProbingForkFailure } from "./pty-failure-capture.js";
import { buildSandboxConfig, sandboxEgressDomains } from "./sandbox.js";
import {
  DONE_SKILL_CONTENT, DONE_SKILL_DIRNAME, DONE_SKILL_FILENAME,
  BLOCKED_SKILL_CONTENT, BLOCKED_SKILL_DIRNAME, BLOCKED_SKILL_FILENAME,
  HANDOFF_SKILL_CONTENT, HANDOFF_SKILL_DIRNAME, HANDOFF_SKILL_FILENAME,
  GROW_SKILL_CONTENT, GROW_SKILL_DIRNAME, GROW_SKILL_FILENAME,
  DESIGNER_SKILL_CONTENT, DESIGNER_SKILL_DIRNAME, DESIGNER_SKILL_FILENAME,
  PLANNER_SKILL_CONTENT, PLANNER_SKILL_DIRNAME, PLANNER_SKILL_FILENAME,
} from "./skills.js";
import {
  providerSessionSanitizerArgs,
  syncAllProviderTokenVaults, tmuxWorkerCommand,
} from "./claude-env.js";
import { getHarness } from "./harness/index.js";
import { resolveWorkerLaunchPlan } from "./launch-plan.js";
import type { WorkerLaunchPlan } from "./harness/types.js";
import { buildSettingsJson, installStatusLineScript, statusLineCommand } from "./harness/claude-code.js";
import { retireUnanchoredCodexExcludes } from "./harness/codex.js";
import { claudeSettingsPath, contextFilePath, editsUnwatchedMarkerPath } from "./headless-paths.js";
import { CONTROL_CONTEXTS_DIR, CONTROL_SCRIPTS_DIR } from "../paths.js";
import { gardenWindowName, shellWindowName as shellWin, workerWindowName as workerWin, isGardenWindow } from "./window-names.js";

const DASHBOARD_COLS = 250;
const DASHBOARD_ROWS = 60;

// Usage pane height: 3 meter lines + 1 leading blank + 1 pane-border-status top row.
export const USAGE_PANE_HEIGHT = 5;

export function resizeTerminal(): void {
  try {
    process.stdout.write(`\x1b[8;${DASHBOARD_ROWS};${DASHBOARD_COLS}t`);
  } catch { /* non-resizable terminal */ }
}

export function ensureDashboard(): void {
  if (dashboardExists()) {
    // Reconcile dashboard state against tmux reality under the state lock, so
    // the whole read-modify-write is atomic against a concurrent hotkey
    // navigation (which also writes under withStateLock). The unlocked version
    // could revert such a write and leave activeWindowName pointing at a hidden
    // window the next park would killWindowSafe — destroying a live worker pane.
    // validateAndHeal's slow side tasks (registry mutation, prunes, poller
    // restarts) never acquire the state lock, so holding it across them cannot
    // deadlock; the hold is bounded and this runs only at attach.
    const healed = withStateLock(() => {
      const state = readDashState();
      const h = validateAndHeal(state);
      if (h.activePaneId) {
        const leftPercent = getLeftColumnPercent();
        try {
          tmux("resize-pane", "-t", h.activePaneId, "-x", `${100 - leftPercent}%`);
          h.appliedLeftPercent = leftPercent;
        } catch { /* pane may be gone */ }
      }
      writeDashState(h);
      return h;
    });

    // Refresh provider API keys in hidden tmux state on every attach. The
    // running server retains them for scoped worker bounce/resume without
    // putting them in the environment inherited by ordinary panes.
    try { syncAllProviderTokenVaults(loadConfig()); } catch { /* config unavailable */ }

    // Heal sessions from older builds that left history-limit at tmux's 2000-line default.
    try { tmux("set-option", "-t", DASHBOARD_SESSION, "history-limit", "1000000"); } catch { /* ignore */ }

    respawnStatusPane(healed);
    respawnUsagePane(healed);

    // Re-bake pane content + re-pin heights on terminal resize (the baked files
    // are width-shaped). Copy-mode-safe: the handler repaints via SIGUSR1 only,
    // never refresh-client, which broke copy-mode scrolling (a10642c).
    try {
      const gardenRunner = resolveGardenRunner();
      const inner = `${gardenRunner} dashboard _client-resized 2>/dev/null`;
      tmux("set-hook", "-t", DASHBOARD_SESSION, "client-resized",
        `run-shell -b ${tmuxDoubleQuote(inner)}`);
    } catch { /* hooks may not be supported on very old tmux */ }

    // Pre-size all hidden windows to match their target visible slots so
    // that swap-pane never triggers a SIGWINCH reflow. Without this, hidden
    // windows sit at full session width and the first swap causes jitter.
    presizeHiddenWindows(healed);

    // Re-install on reattach so dashboards from older builds pick up the guard.
    installInputGuard(healed);
    // Same for the title hook: a session created by an older build keeps its
    // unfiltered hook (and that build's runner path) until it is replaced.
    installTitleChangedHook(resolveGardenRunner());

    // Re-bind hotkeys with the current gardenRunner. tmux key bindings are
    // server-global and persist for the life of the tmux server — they bake in
    // the absolute path of whichever cli.js was running when the dashboard was
    // first created. If that cli.js's worktree later disappears (e.g., a worker
    // worktree was cleaned up after creating the dashboard), every hotkey
    // exits 1 with "no such file or directory". Rebinding on reattach pins
    // the keys to whatever cli.js the operator just ran (typically the
    // npm-link'd global), self-healing across worktree churn.
    try { setupKeybindings(resolveGardenRunner()); } catch { /* best effort */ }

    // Re-install per-worker hooks (garden's Claude settings file + the pre-push
    // poll-trigger hook) for the same reason: they bake the gardenRunner path
    // at worker create time. If that path lived in a worktree that has since
    // been cleaned up, every Stop / UserPromptSubmit / PreToolUse hook exits
    // MODULE_NOT_FOUND and the worker stops reporting state to the dashboard.
    // Rewriting on reattach pins each worker's hooks to the current cli.js so
    // worktree churn no longer silently breaks live workers.
    try {
      const reg = readRegistry();
      for (const [pname, entries] of Object.entries(reg.workers)) {
        const proj = tryGetProject(pname);
        if (!proj) continue;
        for (const entry of entries) {
          if (!entry.worktreePath || !wtExists(entry.worktreePath)) continue;
          installPollTriggerHook(entry.worktreePath, resolveGardenRunner(), pname);
          try {
            const runtimeRulesOpts: WorktreeCommandOptions = {};
            if (entry.workflow === "grow" && entry.grow) {
              runtimeRulesOpts.grow = {
                iteration: entry.grow.iteration ?? 0,
                maxIterations: entry.grow.maxIterations ?? 5,
              };
            }
            if (entry.workflow === "designer") runtimeRulesOpts.designer = true;
            if (entry.workflow === "planner") runtimeRulesOpts.planner = true;
            const launchPlan = resolveWorkerLaunchPlan({
              project: proj,
              provider: entry.provider,
              harness: entry.harness,
              workflow: entry.workflow ?? "default",
              resume: true,
              model: entry.model,
              ultracode: entry.ultracode,
              effort: entry.effort,
            });
            runtimeRulesOpts.launchPlan = launchPlan;
            getHarness(launchPlan.harness).installRuntimeConfig(
              entry.worktreePath,
              launchPlan.runtimeProject,
              {
                rulesText: buildWorktreeContextText(
                  pname,
                  proj.path,
                  entry.branchName ?? entry.name,
                  getWorkerBaseBranch(entry, proj.path),
                  runtimeRulesOpts,
                ),
                ultracode: launchPlan.ultracode,
              },
            );
          } catch (err) {
            // One stale/invalid worker identity must not prevent every later
            // worker from refreshing its hooks and rules on attach.
            log.warn("workers", "runtime refresh skipped", {
              worker: entry.name,
              data: { project: pname, error: String(err) },
            });
          }
        }
      }
    } catch { /* best effort — initial-create path will catch up next restart */ }

    // Make every poller window run the current gardenRunner. tmux's
    // pane_start_command is captured once at window creation and never
    // re-read; if the dashboard was first launched out of a worker worktree,
    // every poller's loop runs
    // `node <ephemeral-worktree>/dist/cli.js dashboard _poll <project>`
    // forever. Once that worktree is cleaned up, every iteration hits
    // MODULE_NOT_FOUND, stderr is swallowed by `2>/dev/null`, and the FIFO
    // read still blocks — so the loop looks alive (pane not dead) but does
    // zero useful work. The whole review/merge pipeline silently stalls
    // across every project. restartLongLivedPollers restarts the usage poller
    // and watchdog, and each project poller whose loop command (runner path
    // included) differs from the current one, between polls. The brief gap
    // drops in-flight FIFO pokes; the hook that triggered them re-pokes on
    // the next event, so nothing is lost.
    try { restartLongLivedPollers(resolveGardenRunner()); } catch { /* best effort */ }

    // Heal logs panes from older builds that pre-date the creation-time disable.
    try {
      const logsPaneId = getFirstPaneId(`${DASHBOARD_SESSION}:_garden-logs`);
      if (logsPaneId) disablePaneInput(logsPaneId);
    } catch { /* window doesn't exist */ }

    return;
  }

  truncateLog();
  log.info("dashboard", "creating new dashboard");
  // Preserve the previous activePlot across dashboard recreation so a user
  // who ran `garden plot imp` before launching the dashboard lands on imp.
  const priorActivePlot = readDashState().activePlot;
  try { fs.unlinkSync(STATE_FILE); } catch { /* ignore */ }

  const gardenRunner = resolveGardenRunner();
  const cwd = process.cwd();
  const statusCmd = buildStatusCommand(gardenRunner);

  const config = loadConfig();
  const initialActivePlot =
    (priorActivePlot && plotNames(config).includes(priorActivePlot) ? priorActivePlot : null) ??
    firstFocusedPlotName(config);
  const focusedNames = getFocusedProjectNames(config, initialActivePlot);
  const projectCount = focusedNames.length;
  const statusHeight = Math.max(4, projectCount * 2 + 2);

  const firstProject = focusedNames.length > 0 ? focusedNames[0] : null;
  const firstPath = firstProject ? config.projects[firstProject].path : cwd;

  const cols = String(process.stdout.columns || 200);
  const rows = String(process.stdout.rows || 50);

  tmux(
    "new-session", "-d", "-s", DASHBOARD_SESSION, "-n", "main", "-c", cwd,
    ...providerSessionSanitizerArgs(config),
    "-x", cols, "-y", rows
  );

  // Move provider keys out of the fresh server's inheritable environment and
  // into hidden tmux state retained for scoped worker launches.
  syncAllProviderTokenVaults(config);

  tmux("set-option", "-t", DASHBOARD_SESSION, "set-titles", "on");
  tmux("set-option", "-t", DASHBOARD_SESSION, "set-titles-string", "garden");
  // Large scrollback for every pane; default 2000 is tiny for worker Claude output.
  tmux("set-option", "-t", DASHBOARD_SESSION, "history-limit", "1000000");

  const gardenShellId = tmuxOutput(
    "display-message", "-t", `${DASHBOARD_SESSION}:main.0`, "-p", "#{pane_id}");

  const rightPaneId = tmuxSplit("-h", "-t", `${DASHBOARD_SESSION}:main.0`, "-c", firstPath,
    "-l", `${getRightColumnPercent(config)}%`);

  const statusId = tmuxSplit("-v", "-b", "-t", gardenShellId, "-l", String(statusHeight),
    "sh", "-c", statusCmd);

  try { tmux("resize-pane", "-t", statusId, "-y", String(statusHeight)); } catch { /* ignore */ }
  try { tmux("clear-history", "-t", statusId); } catch { /* ignore */ }

  const usageCmd = buildUsageCommand(gardenRunner);
  const usageId = tmuxSplit("-v", "-b", "-t", statusId, "-l", String(USAGE_PANE_HEIGHT),
    "sh", "-c", usageCmd);
  try { tmux("resize-pane", "-t", usageId, "-y", String(USAGE_PANE_HEIGHT)); } catch { /* ignore */ }
  try { tmux("clear-history", "-t", usageId); } catch { /* ignore */ }
  // Splitting shrinks status pane — flush the ghost rows pushed into scrollback by the resize.
  try { tmux("clear-history", "-t", statusId); } catch { /* ignore */ }

  setPaneTitle(usageId, "garden");
  setPaneLabel(usageId, "#[fg=green,bold]garden#[default] 🌱");
  setPaneTitle(statusId, "status");
  // @garden_name is overwritten by updateHeaderVar() with the plot strip; leave it unset here.
  setPaneTitle(gardenShellId, "growhouse");
  setPaneLabel(gardenShellId, "growhouse");
  disablePaneInput(usageId);
  disablePaneInput(statusId);
  lockPaneMouse(usageId);
  lockPaneMouse(statusId);
  if (firstProject) {
    setPaneLabel(rightPaneId, `shell-${firstProject}`);
    setPaneTitle(rightPaneId, firstProject);
  }

  // Clear scrollback created by resize events during split setup
  try { tmux("clear-history", "-t", statusId); } catch { /* ignore */ }

  const growhouseInit = writeGrowhouseInitScript(gardenRunner);
  tmux("send-keys", "-t", gardenShellId, `source ${shellEscape(growhouseInit)} && clear`, "Enter");

  setupStatusBar(gardenRunner);

  // tmux pane-died hook: writes agentStatus="exited" for a worker pane whose
  // program exited. tmux runs it only while remain-on-exit keeps such a pane
  // open, which garden never sets, so it is inert unless the operator does.
  // A worker's agent exiting is recorded by its launch wrapper instead
  // (agentExitedCommand): the wrapper `exec $SHELL`s afterwards, so the pane
  // lives on when the agent dies.
  // gardenRunner is already pre-escaped per token by resolveGardenRunner();
  // wrap the inner shell command with tmuxDoubleQuote so $, `, and \ in the
  // runner path don't get re-interpreted by tmux's command parser.
  // `#{window_name}` stays unescaped so tmux still expands the format ref.
  try {
    const inner = `${gardenRunner} dashboard _pane-died '#{window_name}' 2>/dev/null`;
    tmux("set-hook", "-t", DASHBOARD_SESSION, "pane-died",
      `run-shell ${tmuxDoubleQuote(inner)}`);
  } catch { /* hooks may not be supported on very old tmux */ }

  installTitleChangedHook(gardenRunner);

  // Re-bake pane content + re-pin heights on terminal resize (see reattach path for rationale).
  try {
    const inner = `${gardenRunner} dashboard _client-resized 2>/dev/null`;
    tmux("set-hook", "-t", DASHBOARD_SESSION, "client-resized",
      `run-shell -b ${tmuxDoubleQuote(inner)}`);
  } catch { /* hooks may not be supported on very old tmux */ }

  const state: DashboardState = {
    orphanWorktreeSignature: null,
    // Creation splits at the configured ratio, so the panes already show it.
    appliedLeftPercent: getLeftColumnPercent(config),
    activeProject: firstProject,
    activePlot: initialActivePlot,
    statusPaneId: statusId,
    usagePaneId: usageId,
    gardenShellPaneId: gardenShellId,
    gardenPaneType: "growhouse",
    gardenWindowName: gardenWindowName("growhouse"),
    alertsSeenMark: null,
    activePaneId: rightPaneId,
    activePaneType: firstProject ? "shell" : null,
    activeWindowName: firstProject ? shellWin(firstProject) : null,
    lastActiveWorker: {},
    lastActiveProjectByPlot: {},
    // Computed by the watchdog's first staleness tick.
    buildBehind: null,
  };

  writeDashState(state);
  updateHeaderVar();
  installInputGuard(state);

  if (!firstProject) {
    tmux("send-keys", "-t", rightPaneId,
      `echo "No projects added. Run: garden add [path]"`, "Enter");
  }

  // Resume workers from previous session
  const registry = readRegistry();
  let firstResumedWindow: string | null = null;
  const rightSize = getPaneSize(rightPaneId);

  for (const [projectName, entries] of Object.entries(registry.workers)) {
    const projectConfig = tryGetProject(projectName);
    if (!projectConfig) continue;

    for (const entry of entries) {
      if (!entry.sessionId) continue;
      // Capture mid-turn interruption before we overwrite agentStatus below.
      // The launch wrapper's exit record sets interruptedWhileWorking when
      // agentStatus was "working" at exit; if it never ran (tmux server crash,
      // dashboard kill), agentStatus itself will still be "working".
      // SessionStart DOES fire on --resume (source="resume"), but the hook now
      // preserves whatever we write here rather than resetting it (see
      // hooks/default.ts) — so this write is the authoritative post-resume
      // status. resolveResumeAgentStatus parks an interrupted worker at the
      // "ready" cold-start sentinel the continue-retry watches, keeps an
      // operator hold / pending question across the rebuild, and returns
      // everything else to "idle" at the prompt (never the one-time "ready").
      // prState is preserved as-is from the previous session.
      // A worker whose last relaunch failed to fork is already `exited`, so its
      // resumeRetry carries the status that relaunch was resuming into.
      const resumeStatus = entry.resumeRetry?.status ?? resolveResumeAgentStatus(entry);
      const { window: workerWindowName } = resumeWorker(
        projectName, projectConfig, entry, rightSize, resumeStatus, gardenRunner,
      );
      if (!workerWindowName) continue;

      if (projectName === state.activeProject && !firstResumedWindow) {
        firstResumedWindow = workerWindowName;
      }
    }
  }

  if (firstResumedWindow) {
    restoreFromHidden(firstResumedWindow, state);
    state.activePaneType = "worker";
    state.activeWindowName = firstResumedWindow;
  }

  writeDashState(state);

  // Resize status pane to exact content height now that all workers are
  // resumed and their windows exist — worker rows are now visible to
  // renderQuickStatus, giving an accurate line count.
  // +1 accounts for the pane-border-status top row (set by setupStatusBar above).
  const exactStatusHeight = Math.max(4, renderQuickStatus(state).split("\n").length) + 1;
  try { tmux("resize-pane", "-t", statusId, "-y", String(exactStatusHeight)); } catch { /* ignore */ }
  try { tmux("clear-history", "-t", statusId); } catch { /* ignore */ }

  setupKeybindings(gardenRunner);

  // Start per-project pollers for projects that have workers
  for (const [pn, entries] of Object.entries(registry.workers)) {
    if (entries.length > 0) {
      startProjectPoller(pn, gardenRunner);
    }
  }

  startUsagePoller(gardenRunner);
  startWatchdog(gardenRunner);

  if (firstResumedWindow && state.activePaneId) {
    tmux("select-pane", "-t", state.activePaneId);
  } else {
    tmux("select-pane", "-t", gardenShellId);
  }
}

// tmux pane-title-changed hook: Claude Code sets the pane title via escape
// sequences as it works. This hook captures those changes live so task
// summaries in the status pane and pane border stay current without polling.
// As a session hook, tmux runs it only for panes in the session's current
// window, `main` (tmux 3.7c; a parked worker's title change never reaches
// it), and each run cold-starts the CLI. Of main's panes only the right slot
// holds a worker or the project shell, so tmux drops the left column's title
// churn (the root shell's prompt, the logs view, the diary editor) before it
// reaches node. A title change that never fires is picked up by the next
// refreshDashboard's batched refreshWorkerTasks.
export function installTitleChangedHook(gardenRunner: string): void {
  try {
    const inner = `${gardenRunner} dashboard _title-changed '#{window_name}' '#{pane_id}' 2>/dev/null`;
    const actionable = "#{&&:#{==:#{window_name},main},#{pane_at_right}}";
    tmux("set-hook", "-t", DASHBOARD_SESSION, "pane-title-changed",
      `if-shell -F ${tmuxDoubleQuote(actionable)} ${tmuxDoubleQuote(`run-shell -b ${tmuxDoubleQuote(inner)}`)}`);
  } catch { /* hooks may not be supported on very old tmux */ }
}

export function createLogsWindow(): void {
  const windowName = gardenWindowName("logs");
  const scriptFile = writeLogsScript();

  newDashboardWindow(windowName, "sh", "-c", `sh ${shellEscape(scriptFile)}`);

  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, formatLogsPaneLabel());
    setPaneTitle(paneId, "logs");
    disablePaneInput(paneId);
  }
}

function writeLogsScript(): string {
  const scriptFile = path.join(CONTROL_SCRIPTS_DIR, "logs-view.sh");

  // Use garden logs --follow for live-tailing with pretty formatting.
  // GARDEN_PRETTY=1 forces TTY-style color output inside the tmux pane.
  // --count 5000 overrides the CLI default of 40 — for the dashboard pane we
  // want the initial dump to fill scrollback (history-limit is 1,000,000
  // lines), so the operator can scroll back through hours of activity. The
  // CLI default stays at 40 to keep one-shot `garden logs` terse.
  const script = `#!/bin/sh
export GARDEN_PRETTY=1
exec garden logs --follow --count 5000
`;

  // Atomic so a tmux respawn-pane reading this file mid-write doesn't see a
  // truncated script — a partial #!/bin/sh + missing exec line just hangs.
  atomicWriteFile(scriptFile, script, { mode: 0o755 });
  return scriptFile;
}

export function createGardenGrowhouseWindow(gardenRunner: string): void {
  const growhouseInit = writeGrowhouseInitScript(gardenRunner);
  const windowName = gardenWindowName("growhouse");
  newDashboardWindow(windowName);
  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, "growhouse");
    setPaneTitle(paneId, "growhouse");
    tmux("send-keys", "-t", paneId, `source ${shellEscape(growhouseInit)} && clear`, "Enter");
  }
}

export function createGardenRootWindow(): void {
  const windowName = gardenWindowName("root");
  newDashboardWindow(windowName);
  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, "root");
    setPaneTitle(paneId, "root");
  }
}

// History view (⌥h): the history viewer (history-view.ts), which reloads
// history.rendered on SIGWINCH. writeHistoryRendered fills that file with the
// focused worker's prompt history (parsed from its conversation transcript).
// Unlike the other passive panes it keeps its input: the viewer scrolls on keys
// and on the wheel tmux forwards to it.
export function createGardenHistoryWindow(gardenRunner: string): void {
  const windowName = gardenWindowName("history");
  const cmd = buildHistoryCommand(gardenRunner);
  newDashboardWindow(windowName, "sh", "-c", cmd);
  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, "history");
    setPaneTitle(paneId, "history");
  }
}

// Alerts view (⌥a): a passive SIGUSR1 repaint pane, same shape as the usage
// pane. writeAlertsRendered fills alerts.rendered with the unread/read alert
// list. Focusing this view is also what marks alerts read (see focusAlerts).
export function createGardenAlertsWindow(gardenRunner: string): void {
  const windowName = gardenWindowName("alerts");
  newDashboardWindow(windowName, "sh", "-c", buildAlertsCommand(gardenRunner));
  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, "alerts");
    setPaneTitle(paneId, "alerts");
    disablePaneInput(paneId);
  }
}

// Diary view (⌥d): the focused project's diary open in $EDITOR. The
// wrapper loop re-resolves the focused project each time the editor exits,
// so quitting the editor after a project switch reopens on the new diary.
export function createGardenDiaryWindow(gardenRunner: string): void {
  const scriptFile = writeDiaryViewScript(gardenRunner);
  const windowName = gardenWindowName("diary");
  newDashboardWindow(windowName, "sh", "-c", `sh ${shellEscape(scriptFile)}`);
  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, "diary");
    setPaneTitle(paneId, "diary");
  }
}

function writeDiaryViewScript(gardenRunner: string): string {
  // gardenRunner is pre-escaped per token by resolveGardenRunner(), so it
  // interpolates raw (see writeGrowhouseInitScript). $EDITOR stays unquoted
  // so multi-word values ("code -w") split into command + args. The fallback
  // is nano (ships with macOS, self-documenting save/exit hints) rather than
  // vi, so an unset $EDITOR gives a friendly modeless editor out of the box.
  // nano/pico get -b to enable word wrap so long diary lines wrap to the pane
  // width instead of scrolling off the right edge.
  const script = `#!/bin/sh
# Garden diary view — edits the focused project's diary in $EDITOR.
while :; do
  f="$(${gardenRunner} dashboard _diary-path 2>/dev/null)"
  if [ -z "$f" ]; then
    clear
    echo "No focused project. Select one (Alt-1..9) and the diary reopens."
    sleep 2
    continue
  fi
  ed="\${EDITOR:-nano}"
  bin="\${ed%% *}"
  bin="\${bin##*/}"
  wrap=""
  case "$bin" in
    nano|pico) wrap="-b" ;;
  esac
  $ed $wrap "$f" || sleep 1
done
`;
  const scriptFile = path.join(CONTROL_SCRIPTS_DIR, "diary-view.sh");
  atomicWriteFile(scriptFile, script, { mode: 0o755 });
  return scriptFile;
}

export function createShellWindow(projectName: string, projectPath: string): void {
  const windowName = shellWin(projectName);
  newDashboardWindow(windowName, "-c", projectPath);
  const paneId = getFirstPaneId(`${DASHBOARD_SESSION}:${windowName}`);
  if (paneId) {
    setPaneLabel(paneId, `shell-${projectName}`);
    setPaneTitle(paneId, projectName);
    // The right-pane shell shows the same wall clock as worker panes.
    setPaneVar(paneId, "garden_clock", "1");
    setPaneProjectColor(paneId, projectName);
  }
}

export function buildWorkerCommand(projectName: string, projectPath: string, sessionId: string): string {
  const project = resolveProjectForHooks(projectName, projectPath);
  const gardenRunner = resolveGardenRunner();
  const contextFile = writeContextFile(projectName, projectPath);
  const launchPlan = resolveWorkerLaunchPlan({
    project, workflow: "default", resume: false,
  });
  const harness = getHarness(launchPlan.harness);
  // No rulesText: targetDir here is the PROJECT CHECKOUT, not a worktree, and
  // a harness whose rules channel is a repo file (Codex's AGENTS.override.md)
  // would put garden's worker rules in place of the operator's own AGENTS.md
  // for every Codex session run in that checkout. Rules delivery belongs to the
  // worktree paths.
  harness.installRuntimeConfig(projectPath, launchPlan.runtimeProject, {
    ultracode: launchPlan.ultracode, beforeLaunch: true,
  });
  const agentCmd = harness.buildAgentCommand({
    sessionId, resume: false, contextFile, settingsFile: claudeSettingsPath(projectPath), launchPlan,
  });
  const exitHook = `${gardenRunner} dashboard _claude-hook stop 2>/dev/null || true`;
  return `${agentCmd}; ${exitHook}; clear; echo "Worker exited. ⌥x to close, ⌥n for new, ⌥s for shell."; exec $SHELL`;
}

export function buildResumeCommand(
  projectName: string,
  projectPath: string,
  sessionId: string,
  launchPlanOverride?: WorkerLaunchPlan,
): string {
  const project = resolveProjectForHooks(projectName, projectPath);
  const gardenRunner = resolveGardenRunner();
  const contextFile = writeContextFile(projectName, projectPath);
  const launchPlan = launchPlanOverride ?? resolveWorkerLaunchPlan({
    project, workflow: "default", resume: true,
  });
  const harness = getHarness(launchPlan.harness);
  // No rulesText — same reason as buildWorkerCommand: this installs into the
  // project checkout, where a repo-file rules channel would shadow the
  // operator's own AGENTS.md.
  harness.installRuntimeConfig(projectPath, launchPlan.runtimeProject, {
    ultracode: launchPlan.ultracode, beforeLaunch: true,
  });
  const agentCmd = harness.buildAgentCommand({
    sessionId, resume: true, contextFile, settingsFile: claudeSettingsPath(projectPath), launchPlan,
    egressDomains: codexEgressDomains(launchPlan),
  });
  const exitHook = `${gardenRunner} dashboard _claude-hook stop 2>/dev/null || true`;
  return `${agentCmd}; ${exitHook}; clear; echo "Worker exited. ⌥x to close, ⌥n for new, ⌥s for shell."; exec $SHELL`;
}

// The selectable reasoning-effort rungs below the ultracode preset live in a
// leaf module so validators outside this closure can read them; re-exported
// here because every existing caller reaches them through create.ts.
export {
  WORKER_EFFORT_LEVELS, isWorkerEffort, type WorkerEffort,
} from "./worker-effort.js";

export interface WorktreeCommandOptions {
  /** The worker's worktree, when the caller already holds it (the entry's
   *  recorded path). The launch command loads garden's settings from the
   *  file keyed on this directory, so it must name the directory
   *  installRuntimeConfig was run against. Absent = the canonical
   *  worktreePath(project, worker). */
  worktreePath?: string;
  /** Pre-resolved launch identity. Production launch boundaries pass this so
   *  command rendering, runtime install, and tmux credential injection consume
   *  the same validated tuple. Direct builder callers may omit it. */
  launchPlan?: WorkerLaunchPlan;
  /** When set, buildWorktreeRules appends the three grow paragraphs
   *  (Concept / Bias / Termination) referencing the iteration count.
   *  Mutually exclusive with `designer` / `planner` — a worker is one
   *  workflow at a time. */
  grow?: {
    iteration: number;
    maxIterations: number;
  };
  /** Model to pass to claude via `--model` in the bootstrap/respawn/resume
   *  invocation. When set, the launched claude process is pinned to that
   *  model. When unset, claude uses the account default and no `--model`
   *  flag is passed. Opaque string: an Anthropic alias or any concrete
   *  model id the backend accepts. Workers thread the persisted
   *  `entry.model`. */
  model?: string;
  /** Ultracode preset (`WorkerEntry.ultracode`). When set, the launched
   *  claude gets `--effort max` plus the session-scoped `ultracode`
   *  setting, which starts it with dynamic workflows on.
   *  Threaded from the entry through spawn/resume/bounce so the mode
   *  survives the worker's lifetime. The paired Opus pin travels via
   *  `model`. */
  ultracode?: boolean;
  /** Per-worker reasoning effort (`WorkerEntry.effort`), in the target
   *  harness's own vocabulary — claude-code takes WORKER_EFFORT_LEVELS and
   *  renders `--effort <level>`; codex takes CODEX_EFFORT_LEVELS and renders
   *  `-c model_reasoning_effort=<level>`. The two ladders overlap on
   *  low/medium/high/xhigh but are not the same list, so the composer offers
   *  the chosen harness's own rungs. Independent of `model`: "extra-high
   *  sonnet" is `model: sonnet` + `effort: xhigh`. On claude-code the top rung
   *  (max effort + dynamic workflows) is the `ultracode` preset, not an effort
   *  value, so effort and ultracode never co-occur; buildAgentCommand lets
   *  ultracode win if both are somehow set. Codex has no ultracode analog and
   *  ignores that flag — but its own "ultra" reasoning level is a plain effort
   *  value that passes straight through. */
  effort?: string;
  /** Per-worker provider backend (`WorkerEntry.provider`) — the axis-1 half
   *  of the build member, overriding the project's `provider` key for this
   *  worker's launch env. Absent = the project key applies, so the common case
   *  threads nothing; the empty string means explicitly first-party (see
   *  `workerProject` in launch-plan.ts). Threaded by resume/bounce/loop callers
   *  from the entry so the backend survives the worker's lifetime. */
  provider?: string;
  /** Harness adapter name (`WorkerEntry.harness`). Absent = the default
   *  claude-code adapter. Threaded by resume/bounce/loop callers from the
   *  entry; spawn-time selection arrives with the second adapter. */
  harness?: string;
  /** When set, buildWorktreeRules inverts the worktree posture for a designer
   *  (design) worker and suppresses the checks paragraph. Threaded from the
   *  spawn (workflow === "designer") and re-derived on resume/bounce from
   *  `entry.workflow` so the inversion survives the worker's lifetime.
   *  Mutually exclusive with `grow`. */
  designer?: boolean;
  /** When set, buildWorktreeRules inverts the worktree posture for a planner
   *  (decomposition) worker — the deliverable is a bead DAG in the bd store,
   *  not code — and suppresses the checks paragraph. Threaded from the spawn
   *  (workflow === "planner") and re-derived on resume/bounce from
   *  `entry.workflow`. Mutually exclusive with the other workflow options. */
  planner?: boolean;
}

export function buildWorktreeWorkerCommand(
  projectName: string,
  projectPath: string,
  workerName: string,
  branchName: string,
  sessionId: string,
  baseBranch?: string,
  opts?: WorktreeCommandOptions,
): string {
  const wtPath = opts?.worktreePath ?? worktreePath(projectName, workerName);
  const contextFile = writeWorktreeContextFile(
    projectName, projectPath, wtPath, branchName, baseBranch,
    { grow: opts?.grow, designer: opts?.designer, planner: opts?.planner },
  );
  const project = resolveProjectForHooks(projectName, projectPath);
  const launchPlan = commandLaunchPlan(project, opts, false);
  const agentCmd = getHarness(launchPlan.harness).buildAgentCommand({
    sessionId, resume: false, contextFile, launchPlan,
    settingsFile: claudeSettingsPath(wtPath),
    worktreeGitDirs: codexWorktreeGitDirs(launchPlan.harness, projectPath, wtPath),
    egressDomains: codexEgressDomains(launchPlan),
  });
  const exitRecord = agentExitedCommand(resolveGardenRunner(), projectName, workerName);
  return `${agentCmd}; ${exitRecord}; ${pollSignalSnippet(projectName)} exec $SHELL`;
}

// The worker launch wrapper's record of its agent exiting (handleAgentExited).
// The pane outlives the agent, since `exec $SHELL` follows it, so tmux reports
// no event for this; the wrapper's next command is the only witness.
function agentExitedCommand(gardenRunner: string, projectName: string, workerName: string): string {
  return `${gardenRunner} dashboard _agent-exited ${shellEscape(projectName)} ${shellEscape(workerName)} 2>/dev/null || true`;
}

// The project view a WORKER's runtime is built from: the real project with its
// provider replaced by the worker's own, when that worker carries a per-worker
// override (its build member named a backend). Absent override = the project
// unchanged, so every pre-existing launch path is byte-identical.
// Both halves of the worker's runtime read through this resolved view — the
// launch plan's env projection and buildSandboxConfig's egress allowlist — so
// a worker cannot end up pointed at one backend while its sandbox admits
// another. Only the worker role consults it: reviewerEnvPrefix deliberately
// reads the project, since the review family stays first-party by construction.
export { workerProject } from "./launch-plan.js";

function commandLaunchPlan(
  project: ProjectConfig,
  opts: WorktreeCommandOptions | undefined,
  resume: boolean,
): WorkerLaunchPlan {
  if (opts?.launchPlan) return opts.launchPlan;
  const workflow = opts?.grow
    ? "grow"
    : opts?.designer
      ? "designer"
      : opts?.planner
        ? "planner"
        : "default";
  return resolveWorkerLaunchPlan({
    project,
    provider: opts?.provider,
    harness: opts?.harness,
    workflow,
    resume,
    model: opts?.model,
    ultracode: opts?.ultracode,
    effort: opts?.effort,
  });
}

// The git dirs a Codex worker's sandbox must be able to write: the common dir
// and this worktree's own admin dir, both outside the worktree cwd (see
// AgentCommandOptions.worktreeGitDirs). Resolved from the project's main
// checkout so it works before the worktree exists; only for the codex harness
// (skips the git spawn on the hot claude-code path). Other harnesses ignore
// the field.
function codexWorktreeGitDirs(harness: string | undefined, projectPath: string, wtPath: string): string[] | undefined {
  if (harness !== "codex") return undefined;
  const commonDir = getGitCommonDir(projectPath);
  return commonDir ? [commonDir, getWorktreeAdminDir(wtPath, commonDir)] : undefined;
}

// The hosts a Codex worker's network proxy admits (AgentCommandOptions.egressDomains):
// the list Claude Code's sandbox gets, from the same project view. Only for the
// codex harness, which skips the git spawn on the hot claude-code path.
function codexEgressDomains(launchPlan: WorkerLaunchPlan): string[] | undefined {
  if (launchPlan.harness !== "codex") return undefined;
  return sandboxEgressDomains(launchPlan.runtimeProject, getRemoteHost(launchPlan.runtimeProject.path));
}

// Resolve a ProjectConfig for the harness adapter installRuntimeConfig calls. Callers of buildWorkerCommand
// only carry a name and path (pre-worktree API shape), so look up the registered
// project when possible and fall back to a minimal stub for unknown projects
// (e.g., tests or ad-hoc invocations).
function resolveProjectForHooks(projectName: string, projectPath: string): ProjectConfig {
  const registered = tryGetProject(projectName);
  return registered ?? { path: projectPath };
}

// Resolves `BASE_SHA`: the commit the new worktree is created from, and the
// one the main checkout is fast-forwarded to. Asked of origin rather than read
// from `refs/remotes/origin/$BASE`, because that ref lives in the shared git
// dir which is inside every worker sandbox's write grant — and this worktree's
// dependencies are then installed with their package scripts, unsandboxed, as
// the operator. A worker that rewrote the base ref would choose the code that
// install runs.
//
// Left empty rather than guessed when origin cannot be read or names no such
// branch; the caller aborts the bootstrap on that. Asked before the fetch that
// follows it, so the fetch brings the named commit in even if origin moved
// since — the ordering `fastForwardBase` needs for the same reason.
export function baseShaStep(projectPathLit: string): string {
  return `BASE_SHA=$(git -C ${projectPathLit} ls-remote --end-of-options origin "refs/heads/$BASE" 2>/dev/null \\
  | awk -F '\\t' -v want="refs/heads/$BASE" '$2 == want { print $1; exit }')
case "$BASE_SHA" in
  *[!0-9a-f]*) BASE_SHA="" ;;
esac
if [ "\${#BASE_SHA}" -lt 7 ]; then BASE_SHA=""; fi`;
}

// The bootstrap's dependency install. `npm install` rewrites a committed
// package-lock.json that disagrees with package.json, so a project whose base
// carries a stale lockfile births every worker with a dirty tree — and the
// clean-tree review gate then holds that worker's review back until someone
// notices one changed line (lex, 2026-09-17 onward). Restore the lockfile when
// it was clean before the install; one already modified is someone's work.
export function npmInstallStep(wtPathLit: string): string {
  return `if [ -f ${wtPathLit}/package.json ]; then
  printf '  Installing dependencies...\\n'
  LOCK_WAS_CLEAN=0
  git -C ${wtPathLit} diff --quiet HEAD -- package-lock.json 2>/dev/null && LOCK_WAS_CLEAN=1
  (cd ${wtPathLit} && npm install --prefer-offline) 2>/dev/null || true
  if [ "$LOCK_WAS_CLEAN" = 1 ]; then
    git -C ${wtPathLit} checkout HEAD -- package-lock.json 2>/dev/null || true
  fi
fi`;
}

// Refresh the operator's main checkout toward $BASE_SHA (baseShaStep: the tip
// origin reports), mirroring the poller's post-merge rule (fastForwardBase in
// git.ts). `merge --ff-only` moves whatever branch is checked out, so it runs
// only when that branch IS $BASE; a worker spawned with --base off the
// checkout's branch once tried to fast-forward the operator's parked branch to
// a sibling base's tip. Off-base, only the local $BASE ref advances, via a
// local fetch of $BASE_SHA (already in the object store, so no second network
// round trip, and never read from the worker-writable refs/remotes/origin/$BASE):
// the refspec is fast-forward-enforced and refuses a branch checked out in
// another worktree.
// A refused off-base advance is the operator's deliberate state, not trouble,
// so it is reported in the pane but not alerted. A local $BASE the checkout
// never had is not created, and a detached HEAD is left alone.
export function mainCheckoutRefreshStep(projectPathLit: string): string {
  return `CUR_BRANCH=$(git -C ${projectPathLit} symbolic-ref --short -q HEAD 2>/dev/null) || CUR_BRANCH=""
if [ "$CUR_BRANCH" = "$BASE" ]; then
  printf '  Fast-forwarding main checkout...\\n'
  MERGE_RC=0
  MERGE_OUT=$(git -C ${projectPathLit} merge --ff-only --end-of-options "$BASE_SHA" 2>&1) || MERGE_RC=$?
  [ -n "$MERGE_OUT" ] && printf '%s\\n' "$MERGE_OUT"
  if [ "$MERGE_RC" -ne 0 ]; then
    BOOTSTRAP_FAIL="\${BOOTSTRAP_FAIL:+$BOOTSTRAP_FAIL; }ff-merge failed: $MERGE_OUT"
  fi
elif [ -z "$CUR_BRANCH" ]; then
  printf '  Main checkout is on a detached HEAD; leaving it alone.\\n'
elif git -C ${projectPathLit} show-ref --verify --quiet "refs/heads/$BASE"; then
  printf '  Main checkout is on %s; advancing local %s ref only...\\n' "$CUR_BRANCH" "$BASE"
  if ! REF_OUT=$(git -C ${projectPathLit} fetch -q --end-of-options . "$BASE_SHA:refs/heads/$BASE" 2>&1); then
    printf '  Local %s not advanced (diverged from origin or checked out in another worktree):\\n%s\\n' "$BASE" "$REF_OUT"
  fi
fi`;
}

/**
 * Write a shell script that sets up the worktree and launches claude.
 * The slow work (git fetch, worktree add, npm install) runs inside the
 * tmux pane so the window appears instantly with progress output.
 */
export function buildWorktreeBootstrapScript(
  projectName: string,
  projectPath: string,
  workerName: string,
  branchName: string,
  sessionId: string,
  wtPath: string,
  baseBranch?: string,
  opts?: WorktreeCommandOptions,
): string {
  // Write the context file eagerly (fast, just file I/O)
  const contextFile = writeWorktreeContextFile(
    projectName, projectPath, wtPath, branchName, baseBranch,
    { grow: opts?.grow, designer: opts?.designer, planner: opts?.planner },
  );

  const pollSignal = pollSignalSnippet(projectName);

  const projectPathLit = shellEscape(projectPath);
  const wtPathLit = shellEscape(wtPath);
  const hooksDirLit = shellEscape(path.join(wtPath, ".garden-hooks"));
  const hookPathLit = shellEscape(path.join(wtPath, ".garden-hooks", "pre-push"));
  const signalFifoPath_ = path.join(SESSIONS_DIR, `${projectName}-poll-signal`);

  // Build the hook script content with the actual fifo path baked in. Joined
  // with literal "\n" (two characters) — the outer printf at install time
  // interprets them as newlines.
  const hookContent = [
    "#!/bin/sh",
    `FIFO=${shellEscape(signalFifoPath_)}`,
    'if [ -p "$FIFO" ]; then',
    '  (echo > "$FIFO") </dev/null >/dev/null 2>&1 &',
    'fi',
    'exit 0',
  ].join("\\n");

  const gardenRunner = resolveGardenRunner();
  // gardenRunner arrives pre-escaped from resolveGardenRunner() — each token
  // (interpreter + script path) is individually shellEscape'd. Re-wrapping
  // would single-quote the whole multi-token string.
  const gardenRunnerLit = gardenRunner;
  const project = resolveProjectForHooks(projectName, projectPath);
  const launchPlan = commandLaunchPlan(project, opts, false);
  // The bootstrap inlines the Claude Code runtime config in shell form
  // (status line + skills layout below) — this whole script is the
  // claude-code dialect today. A second harness adds an adapter method
  // that renders its own bootstrap config section (docs/MULTI-MODEL.md
  // "Layer 3"); until then the adapter's internals are imported directly.
  // Garden's settings file sits outside the worktree (claudeSettingsPath), so
  // it is written now rather than by the script: it needs no worktree to exist.
  // Same project view the launch env below is built from: a worker whose build
  // member named a backend must get that backend's inference host in its egress
  // allowlist, not the project's.
  if (launchPlan.harness === "claude-code") {
    const settingsJson = buildSettingsJson(resolveHookRunner(), buildSandboxConfig({
      worktreePath: wtPath,
      project: launchPlan.runtimeProject,
      remoteHost: getRemoteHost(project.path),
    }), statusLineCommand(), { ultracode: launchPlan.ultracode, unwatchedMarker: editsUnwatchedMarkerPath(wtPath) });
    atomicWriteFile(claudeSettingsPath(wtPath), settingsJson, { mode: 0o444 });
    installStatusLineScript();
    // The script's exclude loop below only appends, and the installer that
    // removes an older Codex build's unanchored lines next runs for this
    // worker at an attach or bounce. The file is shared with the project
    // checkout, so it is reachable before the worktree exists.
    retireUnanchoredCodexExcludes(projectPath);
  }
  const doneSkillLit = shellEscape(DONE_SKILL_CONTENT);
  const doneSkillDirnameLit = shellEscape(DONE_SKILL_DIRNAME);
  const doneSkillFilenameLit = shellEscape(DONE_SKILL_FILENAME);
  const blockedSkillLit = shellEscape(BLOCKED_SKILL_CONTENT);
  const blockedSkillDirnameLit = shellEscape(BLOCKED_SKILL_DIRNAME);
  const blockedSkillFilenameLit = shellEscape(BLOCKED_SKILL_FILENAME);
  const handoffSkillLit = shellEscape(HANDOFF_SKILL_CONTENT);
  const handoffSkillDirnameLit = shellEscape(HANDOFF_SKILL_DIRNAME);
  const handoffSkillFilenameLit = shellEscape(HANDOFF_SKILL_FILENAME);
  const growSkillLit = shellEscape(GROW_SKILL_CONTENT);
  const growSkillDirnameLit = shellEscape(GROW_SKILL_DIRNAME);
  const growSkillFilenameLit = shellEscape(GROW_SKILL_FILENAME);
  const designerSkillLit = shellEscape(DESIGNER_SKILL_CONTENT);
  const designerSkillDirnameLit = shellEscape(DESIGNER_SKILL_DIRNAME);
  const designerSkillFilenameLit = shellEscape(DESIGNER_SKILL_FILENAME);
  const plannerSkillLit = shellEscape(PLANNER_SKILL_CONTENT);
  const plannerSkillDirnameLit = shellEscape(PLANNER_SKILL_DIRNAME);
  const plannerSkillFilenameLit = shellEscape(PLANNER_SKILL_FILENAME);
  const agentCmd = getHarness(launchPlan.harness).buildAgentCommand({
    sessionId, resume: false, contextFile, settingsFile: claudeSettingsPath(wtPath), launchPlan,
    worktreeGitDirs: codexWorktreeGitDirs(launchPlan.harness, projectPath, wtPath),
    egressDomains: codexEgressDomains(launchPlan),
  });

  const base = baseBranch ?? "main";
  const baseLit = shellEscape(base);
  const projectNameLit = shellEscape(projectName);
  const branchLit = shellEscape(branchName);
  const workerLit = shellEscape(workerName);

  // The inline config below is the claude-code dialect (status line +
  // skills). For a Codex worker it is inert (Codex ignores .claude/), so rather
  // than fork the whole bootstrap we leave it and ADD the Codex runtime after
  // worktree setup: directory-trust + the composed rules as AGENTS.override.md (hooks
  // ride launch-time -c overrides), installed by _install-worker-runtime (reuses the
  // adapter's TS, no fragile shell-gen). Empty string for claude keeps the
  // generated script byte-identical to today.
  const contextFileLit = shellEscape(contextFile);
  const codexRuntimeInstall = launchPlan.harness === "codex"
    ? `\n# Install the Codex worker runtime the inline claude config above omits.\n`
      + `${gardenRunnerLit} dashboard _install-worker-runtime ${projectNameLit} ${workerLit} ${contextFileLit} 2>/dev/null || true\n`
    : "";

  const script = `#!/bin/sh
set -e
# Every git command below ignores replace refs, which a worker can write into
# the shared refs to swap origin's tip for its own tree (git-exec.ts).
export GIT_NO_REPLACE_OBJECTS=1

# Any unhandled non-zero exit keeps the pane alive — exit 1 would let tmux
# close the right-slot pane and wedge every subsequent park/swap (the
# dashboard layout invariant requires the right slot to stay alive). The
# trap fires before set -e exits, so the operator sees the error and can
# close the pane via ⌥x. exec replaces this script with a shell, so the
# trap doesn't recurse when that shell eventually exits.
trap '_rc=$?; printf "\\n  Bootstrap aborted unexpectedly (exit %s). Press ⌥x to close this pane.\\n" "$_rc" >&2; trap - ERR EXIT; exec $SHELL' ERR

# Initial base resolved from the operator's main-checkout HEAD. May be
# rewritten below when that branch turns out to be missing on origin (the
# operator merged a PR and deleted the branch). Workers downstream of this
# script read GARDEN_BASE_BRANCH via env, so re-export after any fallback.
BASE=${baseLit}
ORIG_BASE=${baseLit}
export GARDEN_PROJECT=${projectNameLit}
export GARDEN_WORKER=${workerLit}
export GARDEN_BRANCH=${branchLit}
export GARDEN_BASE_BRANCH="$BASE"
${beadsEnvExports(projectName, workerName)}

# Atomically write stdin to a destination via tmp+rename so concurrent readers
# (Claude on SessionStart / --resume) never see a partial file.
atomic_write() {
  _aw_dest="$1"
  _aw_tmp="\${_aw_dest}.tmp.$$"
  cat > "$_aw_tmp" && mv "$_aw_tmp" "$_aw_dest"
}

printf 'Setting up worktree %s...\\n' ${branchLit}

# Branch refs are spelled out in full: a bare "$BASE" would also match a tag of
# that name on origin, and an abbreviated origin/$BASE resolves through git's
# lookup order, where a same-named local tag or branch comes first.
# Fetch latest base ref. Worker always branches off origin/$BASE directly
# (see "git worktree add" below), so main-checkout freshness is informational
# only — but a stale main checkout signals operator rot and deserves an alert.
printf '  Fetching origin/%s...\\n' "$BASE"
BOOTSTRAP_FAIL=""
FETCH_RC=0
FETCH_OUT=$(git -C ${projectPathLit} fetch --end-of-options origin "refs/heads/$BASE" 2>&1) || FETCH_RC=$?
[ -n "$FETCH_OUT" ] && printf '%s\\n' "$FETCH_OUT"
if [ "$FETCH_RC" -ne 0 ]; then
  BOOTSTRAP_FAIL="fetch failed: $FETCH_OUT"
  # Fetch failed. "ls-remote --exit-code" tells us why: exit 2 means origin
  # answered and the branch is genuinely gone (typical cause: operator merged
  # the PR on GitHub and deleted the branch, leaving the main checkout parked
  # on a now-dead ref) — fall back to origin's default branch, discovered via
  # "ls-remote --symref origin HEAD", rather than dying mid-bootstrap. Any
  # other non-zero exit (auth failure, outage, DNS) means origin could not be
  # reached at all — the branch may be fine, so never rewrite the base off
  # that signal; abort and tell the operator to retry the spawn. If ls-remote
  # SUCCEEDS, the fetch failure was transient: proceed with the local ref.
  LS_RC=0
  LS_OUT=$(git -C ${projectPathLit} ls-remote --exit-code --heads --end-of-options origin "refs/heads/$BASE" 2>&1) || LS_RC=$?
  if [ "$LS_RC" -eq 2 ]; then
    printf '  WARNING: origin has no branch %s — looking up origin default branch...\\n' "$BASE" >&2
    DEFAULT_BRANCH=$(git -C ${projectPathLit} ls-remote --symref origin HEAD 2>/dev/null \\
      | sed -n 's|^ref: refs/heads/\\([^	]*\\)	HEAD|\\1|p' \\
      | head -1)
    if [ -n "$DEFAULT_BRANCH" ] && [ "$DEFAULT_BRANCH" != "$BASE" ] \\
        && git -C ${projectPathLit} ls-remote --exit-code --heads --end-of-options origin "refs/heads/$DEFAULT_BRANCH" >/dev/null 2>&1; then
      printf '  Falling back to origin default: %s.\\n' "$DEFAULT_BRANCH" >&2
      # Update registry baseBranch so the poller, reviewer, and Stop hook all
      # see the new base. Do this BEFORE re-fetching so a subsequent crash
      # leaves a coherent entry.
      ${gardenRunnerLit} dashboard _bootstrap-rebase ${projectNameLit} ${workerLit} "$DEFAULT_BRANCH" "$ORIG_BASE" 2>/dev/null || true
      # Prune stale local ref so future workers don't fall into the same trap.
      git -C ${projectPathLit} update-ref -d "refs/remotes/origin/$ORIG_BASE" 2>/dev/null || true
      BASE="$DEFAULT_BRANCH"
      export GARDEN_BASE_BRANCH="$BASE"
      BOOTSTRAP_FAIL=""
      FETCH_RC=0
      FETCH_OUT=$(git -C ${projectPathLit} fetch --end-of-options origin "refs/heads/$BASE" 2>&1) || FETCH_RC=$?
      [ -n "$FETCH_OUT" ] && printf '%s\\n' "$FETCH_OUT"
      if [ "$FETCH_RC" -ne 0 ]; then
        BOOTSTRAP_FAIL="fetch failed after fallback: $FETCH_OUT"
      fi
    else
      printf '  ERROR: origin has no branch %s and cannot resolve origin HEAD.\\n' "$BASE" >&2
      printf '%s\\n' "$LS_OUT" >&2
      ${gardenRunnerLit} dashboard _bootstrap-fail ${projectNameLit} ${workerLit} "base $ORIG_BASE missing on origin and origin/HEAD unresolved. Switch the main checkout to a pushed branch (e.g. main) and retry" 2>/dev/null || true
      # Keep the pane alive — exit 1 would close it and tmux would destroy the
      # right-slot pane, leaving state.activePaneId stale and wedging every
      # subsequent park/swap. exec a shell so the operator sees the error and
      # closes the pane via ⌥x.
      printf '\\n  Press ⌥x to close this pane.\\n' >&2
      exec $SHELL
    fi
  elif [ "$LS_RC" -ne 0 ]; then
    # Origin unreachable (GitHub outage, auth path degraded, DNS). The base
    # branch may be perfectly healthy, so the missing-base fallback must not
    # run — a retry once origin answers is the only remedy.
    printf '  ERROR: could not reach origin to verify base %s.\\n' "$BASE" >&2
    printf '%s\\n' "$LS_OUT" >&2
    ${gardenRunnerLit} dashboard _bootstrap-fail ${projectNameLit} ${workerLit} "could not reach origin to verify base $ORIG_BASE (ls-remote: $LS_OUT). Retry the spawn once origin is reachable" 2>/dev/null || true
    # Same pane-preservation rationale as the missing-base abort above.
    printf '\\n  Press ⌥x to close this pane.\\n' >&2
    exec $SHELL
  fi
fi

${baseShaStep(projectPathLit)}
# Same pane-preservation rationale as the aborts above: exit 1 would close the
# pane and strand state.activePaneId.
abort_base() {
  printf '  ERROR: %s\\n' "$1" >&2
  ${gardenRunnerLit} dashboard _bootstrap-fail ${projectNameLit} ${workerLit} "$1" 2>/dev/null || true
  printf '\\n  Press ⌥x to close this pane.\\n' >&2
  exec $SHELL
}
if [ -z "$BASE_SHA" ]; then
  abort_base "could not read refs/heads/$BASE from origin to create the worktree. Retry the spawn once origin is reachable"
fi
# Bring in the commit origin just named, in case it is newer than the fetch above.
git -C ${projectPathLit} cat-file -e "$BASE_SHA^{commit}" 2>/dev/null \\
  || git -C ${projectPathLit} fetch --end-of-options origin "refs/heads/$BASE" >/dev/null 2>&1 \\
  || true
# Refuse to act on a commit the object store does not have. The old code fell
# back to whatever refs/remotes/origin/$BASE said, which is the value being
# distrusted; failing the spawn with a reason beats installing a commit nobody
# named as the operator. Reached when the fetch is broken AND origin has moved
# since this checkout last fetched — without this the bare git failures below
# land in the generic ERR trap, which names no cause.
if ! git -C ${projectPathLit} cat-file -e "$BASE_SHA^{commit}" 2>/dev/null; then
  abort_base "origin reports $BASE_SHA for refs/heads/$BASE, but that commit is not in $(basename ${projectPathLit})'s object store after fetching. Retry the spawn once origin is reachable"
fi

${mainCheckoutRefreshStep(projectPathLit)}

if [ -n "$BOOTSTRAP_FAIL" ]; then
  printf '  WARNING: main checkout did not update cleanly — raising alert.\\n' >&2
  ${gardenRunnerLit} dashboard _bootstrap-alert ${projectNameLit} "$BASE" ${projectPathLit} "$BOOTSTRAP_FAIL" 2>/dev/null || true
fi

# Create worktree. Branch explicitly off the base commit origin reported, so
# worker freshness does not depend on the main checkout being clean or up to
# date, and so a rewritten refs/remotes/origin/$BASE cannot choose the code
# whose package scripts the install below runs as the operator. A SHA start
# point gives the branch no upstream, which is what a worker needs: tracking
# origin/$BASE would refuse its bare \`git push\` with git's hint to push HEAD
# to the base branch.
printf '  Creating worktree...\\n'
mkdir -p "$(dirname ${wtPathLit})"
git -C ${projectPathLit} worktree add -b ${branchLit} --end-of-options ${wtPathLit} "$BASE_SHA"

# Neutralize .garden-done if a past reviewer accidentally committed it to the
# base branch. Without this, the first Stop hook with no commits ahead sees
# isDoneSet=true and trips terminal "done"; and even after UserPromptSubmit
# clears the file, a routine \`git checkout HEAD -- .garden-done\` resurrects
# it (this is exactly how wolf/swift-trim-knoll wedged on 2026-05-10). The
# update-index bit keeps \`git status\` clean AND causes path-scoped checkouts
# from HEAD to error rather than restore. The operator should still
# \`git rm .garden-done\` on the project's main; this only de-fangs each new
# worker until that cleanup lands.
if git -C ${wtPathLit} ls-tree HEAD .garden-done 2>/dev/null | grep -q '\\.garden-done'; then
  printf '  WARNING: .garden-done is tracked in HEAD of %s — neutralizing in this worktree. Run \`git rm .garden-done\` on the project main to fix at the root.\\n' ${projectNameLit} >&2
  git -C ${wtPathLit} update-index --skip-worktree .garden-done 2>/dev/null || true
  rm -f ${wtPathLit}/.garden-done
fi

# Install dependencies if needed
${npmInstallStep(wtPathLit)}
if [ -f ${wtPathLit}/pyproject.toml ] && grep -q '\\[tool.poetry\\]' ${wtPathLit}/pyproject.toml 2>/dev/null; then
  printf '  Installing poetry deps...\\n'
  (cd ${wtPathLit} && poetry install --no-interaction) 2>/dev/null || true
fi

# Install poll trigger hook. Scope core.hooksPath to THIS worktree only:
# a plain --local write leaks into the shared .git/config, so the main checkout
# would run this sandbox-writable hook unsandboxed and the operator's own hooks
# go dormant (see scopeHooksPathToWorktree in git.ts). Enable worktree config,
# clear a garden-owned leak in the shared config (operator values untouched),
# then write in --worktree scope.
mkdir -p ${hooksDirLit}
printf '${hookContent}\\n' | atomic_write ${hookPathLit}
chmod 755 ${hookPathLit}
git -C ${wtPathLit} config extensions.worktreeConfig true
_gh_leaked=$(git -C ${wtPathLit} config --local --get core.hooksPath 2>/dev/null || true)
case "$_gh_leaked" in *.garden-hooks) git -C ${wtPathLit} config --local --unset core.hooksPath 2>/dev/null || true ;; esac
git -C ${wtPathLit} config --worktree core.hooksPath ${hooksDirLit}

# Garden's hooks, sandbox and status line reach Claude via --settings (written
# before this script ran), so the repo's own .claude/settings.json is left untouched.
mkdir -p ${wtPathLit}/.claude

# Install garden-bundled skills (see src/dashboard/skills.ts). Layout: .claude/skills/<name>/SKILL.md.
mkdir -p ${wtPathLit}/.claude/skills/${doneSkillDirnameLit}
printf '%s' ${doneSkillLit} | atomic_write ${wtPathLit}/.claude/skills/${doneSkillDirnameLit}/${doneSkillFilenameLit}
mkdir -p ${wtPathLit}/.claude/skills/${handoffSkillDirnameLit}
printf '%s' ${handoffSkillLit} | atomic_write ${wtPathLit}/.claude/skills/${handoffSkillDirnameLit}/${handoffSkillFilenameLit}
mkdir -p ${wtPathLit}/.claude/skills/${growSkillDirnameLit}
printf '%s' ${growSkillLit} | atomic_write ${wtPathLit}/.claude/skills/${growSkillDirnameLit}/${growSkillFilenameLit}
mkdir -p ${wtPathLit}/.claude/skills/${designerSkillDirnameLit}
printf '%s' ${designerSkillLit} | atomic_write ${wtPathLit}/.claude/skills/${designerSkillDirnameLit}/${designerSkillFilenameLit}
mkdir -p ${wtPathLit}/.claude/skills/${plannerSkillDirnameLit}
printf '%s' ${plannerSkillLit} | atomic_write ${wtPathLit}/.claude/skills/${plannerSkillDirnameLit}/${plannerSkillFilenameLit}
mkdir -p ${wtPathLit}/.claude/skills/${blockedSkillDirnameLit}
printf '%s' ${blockedSkillLit} | atomic_write ${wtPathLit}/.claude/skills/${blockedSkillDirnameLit}/${blockedSkillFilenameLit}

# Ensure garden-managed dirs are excluded from git status.
# Writing to the common info/exclude covers all worktrees and never gets committed.
# .garden/ covers per-worker artifacts (grow-goal.md, grow-log.md, the
# designer's working notes) — none of these belong in version control. .garden-done
# is the auto-continue suppression sentinel; the done skill description
# advertises this exclusion as the reason workers should not \`git add\` it.
# .garden-awaiting-input is the human-gate sentinel (designer / garden blocked), excluded
# for the same reason.
EXCLUDE_FILE="$(git -C ${wtPathLit} rev-parse --git-common-dir)/info/exclude"
for pattern in .claude/ .garden-hooks/ .garden/ .garden-done .garden-awaiting-input; do
  grep -qxF "$pattern" "$EXCLUDE_FILE" 2>/dev/null || printf '%s\\n' "$pattern" >> "$EXCLUDE_FILE"
done
${codexRuntimeInstall}
# Switch to the worktree directory
cd ${wtPathLit}
printf '  Ready.\\n\\n'

# Launch the agent
# Its exit status is not a bootstrap failure: under set -e a non-zero exit
# (a crash, a kill) would fire the ERR trap above, which reports an aborted
# bootstrap and skips recording that the agent is gone.
${agentCmd} || true
${agentExitedCommand(gardenRunnerLit, projectName, workerName)}
${pollSignal}
exec $SHELL
`;

  const scriptFile = path.join(CONTROL_SCRIPTS_DIR, `bootstrap-${projectName}-${branchName}.sh`);
  // Bootstrap script is read by the worker pane's `sh` immediately after
  // it's written. Atomic write so the read can't catch a half-written file.
  atomicWriteFile(scriptFile, script, { mode: 0o755 });
  return scriptFile;
}

// Recreate one worker's hidden window and resume its agent session in it —
// the per-entry core of ensureDashboard's attach-time resume loop, shared
// with `garden resurrect` (which rebuilds a killed worker from its telemetry
// tombstone and then needs exactly this respawn). Installs the worktree's
// runtime config (hook settings + sandbox, poll-trigger git hook) when the
// worktree exists, builds the harness resume command, and paints the pane
// identity vars. Returns the window name, or null when the entry has no
// sessionId to resume. Callers own the agentStatus write — attach parks
// interrupted workers at "ready", resurrect always lands at "idle".
export function respawnWorkerWindow(
  projectName: string,
  projectConfig: ProjectConfig,
  entry: WorkerEntry,
  size: { width: number; height: number } | null,
): string | null {
  return launchWorkerWindow(projectName, projectConfig, entry, size).window;
}

export type WorkerWindowLaunch = { window: string } | { window: null; forkFailed: boolean };

function launchWorkerWindow(
  projectName: string,
  projectConfig: ProjectConfig,
  entry: WorkerEntry,
  size: { width: number; height: number } | null,
): WorkerWindowLaunch {
  const notLaunched = { window: null, forkFailed: false };
  if (!entry.sessionId) return notLaunched;
  let launchPlan: WorkerLaunchPlan;
  try {
    launchPlan = resolveWorkerLaunchPlan({
      project: projectConfig,
      provider: entry.provider,
      harness: entry.harness,
      workflow: entry.workflow ?? "default",
      resume: true,
      model: entry.model,
      ultracode: entry.ultracode,
      effort: entry.effort,
    });
  } catch (err) {
    log.error("workers", "worker resume rejected: invalid launch plan", {
      worker: entry.name,
      data: { project: projectName, error: String(err) },
    });
    return notLaunched;
  }
  // A worker resumes in its own worktree. Without a path to it (validate.ts
  // clears the field once the directory is gone) this resumed the agent in the
  // project checkout, the operator's working directory, with write access there.
  if (!entry.worktreePath) {
    log.warn("workers", "worker not resumed: no worktree path", {
      worker: entry.name,
      data: { project: projectName },
    });
    return notLaunched;
  }
  // Per-worker base: honors entry.baseBranch pinned at creation, falls
  // back to current-checkout resolution for legacy entries.
  const baseBranch = getWorkerBaseBranch(entry, projectConfig.path);
  const workerCwd = entry.worktreePath;
  const resumeOpts: WorktreeCommandOptions = { launchPlan, worktreePath: entry.worktreePath };
  if (entry.workflow === "grow" && entry.grow) {
    resumeOpts.grow = {
      iteration: entry.grow.iteration ?? 0,
      maxIterations: entry.grow.maxIterations ?? 5,
    };
  }
  if (entry.workflow === "designer") resumeOpts.designer = true;
  if (entry.workflow === "planner") resumeOpts.planner = true;
  if (entry.worktreePath && wtExists(entry.worktreePath)) {
    installPollTriggerHook(entry.worktreePath, resolveGardenRunner(), projectName);
    getHarness(launchPlan.harness).installRuntimeConfig(
      entry.worktreePath,
      launchPlan.runtimeProject,
      {
        rulesText: buildWorktreeContextText(
          projectName, projectConfig.path, entry.branchName ?? entry.name,
          baseBranch, resumeOpts,
        ),
        ultracode: launchPlan.ultracode,
        beforeLaunch: true,
      },
    );
  }
  const resumeCmd = entry.worktreePath && entry.branchName
    ? buildWorktreeResumeCommand(
        projectName, projectConfig.path, entry.name, entry.branchName,
        entry.sessionId, baseBranch, resumeOpts,
      )
    : buildResumeCommand(projectName, projectConfig.path, entry.sessionId, launchPlan);
  const workerWindowName = workerWin(projectName, entry.name);

  // Launch the resume command straight into its window. This used to open a
  // `sleep` placeholder and respawn-pane -k it, and that respawn is the only
  // tmux command ever logged failing with "fork failed: Device not configured"
  // (89 times through 2026-11-29). The placeholder new-windows in the same
  // bursts all forked, and so did the throwaway server's new-session at every
  // capture. The placeholder existed so Claude's TUI first paints in a
  // correctly sized grid rather than tmux's default size, whose hard-wrapped
  // early lines stay frozen in scrollback. The resize rides in the same tmux
  // command queue as the new-window, so the server applies it before the agent
  // has started.
  const target = `${DASHBOARD_SESSION}:${workerWindowName}`;
  const sizeArgs = size
    ? [";", "resize-window", "-t", target, "-x", String(size.width), "-y", String(size.height)]
    : [];
  try {
    respawnProbingForkFailure(
      () => tmuxWorkerCommand(
        launchPlan,
        "new-window", "-d", "-t", DASHBOARD_SESSION, "-n", workerWindowName, "-c", workerCwd,
        "sh", "-c", resumeCmd, ...windowNameSuppressionArgs(workerWindowName), ...sizeArgs,
      ),
    );
  } catch (err) {
    // One worker failing to relaunch is that worker's problem, not the
    // dashboard's. The attach-time resume loop calls this BEFORE keybindings,
    // the per-project pollers, and the watchdog are started, so an escaping
    // error (tmuxWorkerCommand throws when a provider's token is in neither
    // the operator's shell nor the hidden vault — the ordinary case for a
    // fresh tmux server opened from a shell that never exported the key)
    // would leave the whole fleet with dead hotkeys and no review pipeline.
    // Report it the way an unresumable entry is already reported — null,
    // which both callers handle — and take down any window tmux left behind
    // so no empty pane is left claiming to be the worker. It goes down before
    // the capture, as in newWorker: the at-failure probes have already run,
    // and while the capture takes its census the window could be swapped in.
    killWindowSafe(workerWindowName);
    const ptyFailure = capturePtyFailure(err, { project: projectName, worker: entry.name });
    log.error("workers", "worker resume failed; leaving the worker unresumed", {
      worker: entry.name,
      data: {
        project: projectName,
        error: String(err),
        ...(ptyFailure && { cause: ptyFailure.cause, ...ptyFailure.data }),
      },
    });
    return { window: null, forkFailed: isTmuxForkFailure(err) };
  }
  const workerPaneId = getFirstPaneId(target);
  if (workerPaneId) {
    setPaneLabel(workerPaneId, entry.name);
    setPaneVar(workerPaneId, "garden_clock", "1");
    setPaneProjectColor(workerPaneId, projectName);
    if (entry.task) {
      setPaneVar(workerPaneId, "garden_task", entry.task);
      setPaneTitle(workerPaneId, entry.task);
    }
  }
  return { window: workerWindowName };
}

// The longest recorded fork-failure cluster (2026-11-28) kept failing a
// respawn every minute for about 27 minutes, so an hour of retrying covers it;
// past that, the operator is told rather than the watchdog probing forever.
export const RESUME_RETRY_WINDOW_MS = 60 * 60_000;
const RESUME_RETRY_FIRST_DELAY_MS = 60_000;
const RESUME_RETRY_MAX_DELAY_MS = 10 * 60_000;

export function nextResumeRetry(
  previous: ResumeRetry | undefined,
  status: ResumeAgentStatus,
  nowMs: number,
): ResumeRetry {
  const attempts = (previous?.attempts ?? 0) + 1;
  const delay = Math.min(RESUME_RETRY_FIRST_DELAY_MS * 2 ** (attempts - 1), RESUME_RETRY_MAX_DELAY_MS);
  return { status, since: previous?.since ?? nowMs, attempts, nextAt: nowMs + delay };
}

// Relaunch a registered worker's session in a fresh hidden window, resuming it
// at `status`, and leave the registry saying what happened. A worker resumed
// mid-turn (`ready`) is sent its continue prompt. A pty fork failure leaves it
// exited with a resumeRetry for the watchdog: the failure is machine-wide and
// clears by itself (see WorkerEntry.resumeRetry). Any other failure leaves it
// exited with no retry, since waiting will not fix a bad launch plan or a
// missing provider token.
export function resumeWorker(
  projectName: string,
  projectConfig: ProjectConfig,
  entry: WorkerEntry,
  size: { width: number; height: number } | null,
  status: ResumeAgentStatus,
  gardenRunner: string,
  nowMs = Date.now(),
): WorkerWindowLaunch {
  // Claimed against the status the caller decided on: `garden bounce` and the
  // watchdog's retry can both find the same worker exited and paneless, and
  // two launches would run two agents on one session in one worktree.
  const claimed = updateWorkerFieldsIf(projectName, entry.name, current =>
    current.agentStatus === entry.agentStatus
      ? { fields: { agentStatus: status }, result: true }
      : { fields: null, result: false });
  if (!claimed) {
    log.info("workers", "worker not resumed: its status changed since it was read", {
      worker: entry.name,
      data: { project: projectName, expected: entry.agentStatus ?? null },
    });
    return { window: null, forkFailed: false };
  }
  let launch: WorkerWindowLaunch;
  try {
    launch = launchWorkerWindow(projectName, projectConfig, entry, size);
  } catch (err) {
    // A throw that escapes the launch (installing the worktree's runtime
    // config, say) would otherwise leave the worker at `status` with no pane,
    // out of reach of the watchdog's retry, which acts only on an exited worker.
    killWindowSafe(workerWin(projectName, entry.name));
    log.error("workers", "worker resume failed; leaving the worker unresumed", {
      worker: entry.name,
      data: { project: projectName, error: String(err) },
    });
    launch = { window: null, forkFailed: isTmuxForkFailure(err) };
  }
  if (launch.window === null) {
    updateWorkerFields(projectName, entry.name, {
      agentStatus: "exited",
      resumeRetry: launch.forkFailed ? nextResumeRetry(entry.resumeRetry, status, nowMs) : undefined,
    });
    return launch;
  }
  updateWorkerFields(projectName, entry.name, { resumeRetry: undefined });
  if (status === "ready") dispatchDelayedContinue(gardenRunner, projectName, entry.name);
  return launch;
}

// The watchdog's retry of resumes that failed to fork. Stops at the first
// failure in a pass: the condition is machine-wide, so the rest would fail the
// same way, and each failure costs a full at-failure probe. Due workers go
// longest-waiting first. In registry order, a worker that kept failing at the
// head of the list ended every pass before the workers behind it were tried
// (2026-11-28: moon, lex and wolf workers waited 20 minutes past due).
export function retryFailedResumes(nowMs: number, gardenRunner: string): number {
  const due: Array<[string, WorkerEntry & { resumeRetry: ResumeRetry }]> = [];
  for (const [project, entries] of Object.entries(readRegistry().workers)) {
    for (const entry of entries) {
      if (entry.resumeRetry && entry.resumeRetry.nextAt <= nowMs) {
        due.push([project, entry as WorkerEntry & { resumeRetry: ResumeRetry }]);
      }
    }
  }
  // No dashboard means nowhere to put a window; the next attach resumes them.
  if (due.length === 0 || !dashboardExists()) return 0;
  due.sort(([, a], [, b]) => a.resumeRetry.nextAt - b.resumeRetry.nextAt);
  const state = readDashState();
  const size = state.activePaneId ? getPaneSize(state.activePaneId) : null;
  let resumed = 0;
  for (const [project, entry] of due) {
    const retry = entry.resumeRetry;
    const projectConfig = tryGetProject(project);
    // Revived some other way (bounce, a fresh attach) or no longer resumable.
    if (!projectConfig || entry.agentStatus !== "exited") {
      updateWorkerFields(project, entry.name, { resumeRetry: undefined });
      continue;
    }
    if (nowMs - retry.since >= RESUME_RETRY_WINDOW_MS) {
      updateWorkerFields(project, entry.name, { resumeRetry: undefined });
      log.error("workers", "gave up retrying worker resume", {
        worker: entry.name,
        data: { project, attempts: retry.attempts, sinceMs: nowMs - retry.since },
      });
      addAlert({
        level: "error",
        source: "workers",
        project,
        worker: entry.name,
        message: `${entry.name} is not running: tmux failed to fork its pane on ${retry.attempts} attempts over the last hour. Run \`garden bounce ${entry.name}\` to try again.`,
        dedupKey: `resume-retry-gave-up:${project}:${entry.name}`,
      });
      continue;
    }
    const launch = resumeWorker(project, projectConfig, entry, size, retry.status, gardenRunner, nowMs);
    if (launch.window === null) {
      if (launch.forkFailed) break;
      continue;
    }
    resumed++;
    log.info("workers", "resumed worker after failed resume", {
      worker: entry.name,
      data: { project, attempts: retry.attempts, sinceMs: nowMs - retry.since },
    });
  }
  if (resumed > 0) refreshDashboard();
  return resumed;
}

export function buildWorktreeResumeCommand(
  projectName: string,
  projectPath: string,
  workerName: string,
  branchName: string,
  sessionId: string,
  baseBranch?: string,
  opts?: WorktreeCommandOptions,
): string {
  const wtPath = opts?.worktreePath ?? worktreePath(projectName, workerName);
  const contextFile = writeWorktreeContextFile(
    projectName, projectPath, wtPath, branchName, baseBranch,
    { grow: opts?.grow, designer: opts?.designer, planner: opts?.planner },
  );
  const gardenRunner = resolveGardenRunner();
  const project = resolveProjectForHooks(projectName, projectPath);
  const launchPlan = commandLaunchPlan(project, opts, true);
  const identityExports = workerEnvExports(projectName, workerName, branchName, baseBranch);
  const claudeCmd = getHarness(launchPlan.harness).buildAgentCommand({
    sessionId, resume: true, contextFile, launchPlan,
    settingsFile: claudeSettingsPath(wtPath),
    worktreeGitDirs: codexWorktreeGitDirs(launchPlan.harness, projectPath, wtPath),
    egressDomains: codexEgressDomains(launchPlan),
  });
  const exitRecord = agentExitedCommand(gardenRunner, projectName, workerName);
  return `${identityExports} ${claudeCmd}; ${exitRecord}; ${pollSignalSnippet(projectName)} exec $SHELL`;
}

// Injects worker identity into claude and the fallback shell so `garden whoami` and `garden logs -w $GARDEN_WORKER` work inside a worker pane.
function workerEnvExports(
  projectName: string,
  workerName: string,
  branchName: string,
  baseBranch: string | undefined,
): string {
  const base = baseBranch ?? "main";
  return (
    `export GARDEN_PROJECT=${shellEscape(projectName)} ` +
    `GARDEN_WORKER=${shellEscape(workerName)} ` +
    `GARDEN_BRANCH=${shellEscape(branchName)} ` +
    `GARDEN_BASE_BRANCH=${shellEscape(base)};` +
    beadsEnvExports(projectName, workerName)
  );
}

// Bead-intake projects only (else empty — the launch command stays
// byte-identical). BEADS_ACTOR names this worker as bd's claim/audit actor —
// `bd update --claim` writes it as assignee, making the bd assignee the
// garden registry key (the board↔garden join contract, DELEGATION.md).
// BEADS_DIR pins bd to the project's resolved canonical store (the checkout's
// own .beads, or the shared store a configured beadsDir names — the same
// resolveBeadsDir rule garden's own bd shell-outs use, board's DELEGATION.md
// Decision 15): the worktree carries the tracked .beads files but not the
// gitignored database, so bd run bare in the worktree would bootstrap a
// divergent local DB and the worker's `bd close` would never reach board or
// the intake loop.
export function beadsEnvExports(projectName: string, workerName: string): string {
  const project = tryGetProject(projectName);
  if (project?.beadIntake !== true) return "";
  const beadsDir = resolveBeadsDir(project);
  return (
    ` export BEADS_ACTOR=${shellEscape(workerName)} ` +
    `BEADS_DIR=${shellEscape(beadsDir)};`
  );
}

function pollSignalSnippet(projectName: string): string {
  return `${fifoPokeShell(shellEscape(signalFifoPath(projectName)))};`;
}

function writeContextFile(projectName: string, projectPath: string): string {
  const context = buildRulesContext(projectName, projectPath);
  const contextFile = contextFilePath(projectPath);
  // Claude reads this on SessionStart and on every --resume. Atomic so a
  // concurrent rewrite (from a parallel command) can't show as a truncated
  // system prompt on the next session start.
  atomicWriteFile(contextFile, context);
  return contextFile;
}

function writeWorktreeContextFile(
  projectName: string,
  projectPath: string,
  wtPath: string,
  branchName: string,
  baseBranch?: string,
  opts?: {
    grow?: { iteration: number; maxIterations: number };
    designer?: boolean;
    planner?: boolean;
  },
): string {
  const context = buildWorktreeContextText(
    projectName, projectPath, branchName, baseBranch, opts,
  );
  const contextFile = contextFilePath(wtPath);
  atomicWriteFile(contextFile, context);
  return contextFile;
}

export function buildWorktreeContextText(
  projectName: string,
  projectPath: string,
  branchName: string,
  baseBranch?: string,
  opts?: {
    grow?: { iteration: number; maxIterations: number };
    designer?: boolean;
    planner?: boolean;
  },
): string {
  const base = buildRulesContext(projectName, projectPath);
  const checksCommand = tryGetProject(projectName)?.checks;
  const worktreeRules = buildWorktreeRules(
    branchName,
    baseBranch,
    {
      ...(opts?.grow ? { grow: opts.grow } : {}),
      ...(opts?.designer ? { designer: true } : {}),
      ...(opts?.planner ? { planner: true } : {}),
      ...(checksCommand ? { checksCommand } : {}),
    },
  );
  return `${base}\n\n${worktreeRules}`;
}

export function writeGrowhouseInitScript(gardenRunner: string): string {
  // gardenRunner is pre-escaped per token by resolveGardenRunner(), so it
  // expands inside the not-found handler body as separate words. Wrapping
  // in shellEscape would single-quote the multi-token string and break it.
  //
  // zsh and bash use different hook names for the not-found handler:
  // zsh = `command_not_found_handler`, bash = `command_not_found_handle`.
  // Define both — only the one matching the operator's shell fires, the
  // other is dead weight. This keeps auto-dispatch working when the user's
  // SHELL is bash. (The file extension stays .zsh because the prompt
  // string above uses zsh-style $'...\\033...' escapes which bash also
  // understands via ANSI-C quoting.)
  //
  // Auto-dispatch via the not-found handler only fires for words the shell
  // can't otherwise resolve. A few garden subcommands share a name with a
  // real binary on PATH — login -> /usr/bin/login, whoami, reset — so the
  // shell runs the binary and the handler never sees them. /usr/bin/login is
  // interactive: it hijacks the growhouse pane with a `login:` prompt that
  // can't be dismissed. Shadow each collision with a function (functions
  // outrank external commands in both bash and zsh) so it routes to garden
  // like any other word at the prompt. `command login` still reaches the
  // real binary if ever needed.
  const script = `# Garden growhouse init — custom prompt with auto-dispatch
PS1=$'\\033[1;32mgarden>\\033[0m '

command_not_found_handler() {
  ${gardenRunner} "$@"
}

command_not_found_handle() {
  ${gardenRunner} "$@"
}

login()  { ${gardenRunner} login "$@"; }
whoami() { ${gardenRunner} whoami "$@"; }
reset()  { ${gardenRunner} reset "$@"; }
`;
  const scriptFile = path.join(CONTROL_SCRIPTS_DIR, "growhouse-init.zsh");
  atomicWriteFile(scriptFile, script, { mode: 0o644 });
  return scriptFile;
}

// +1 because pane-border-status top adds one row to the total pane height
export function respawnStatusPane(state: DashboardState): void {
  if (!state.statusPaneId) return;
  const gardenRunner = resolveGardenRunner();
  const statusHeight = statusRenderedHeight()
    ?? Math.max(4, renderQuickStatus(state).split("\n").length) + 1;
  const statusCmd = buildStatusCommand(gardenRunner);
  try { tmux("respawn-pane", "-k", "-t", state.statusPaneId, "sh", "-c", statusCmd); } catch { /* ignore */ }
  try { tmux("resize-pane", "-t", state.statusPaneId, "-y", String(statusHeight)); } catch { /* pane may be gone */ }
  try { tmux("clear-history", "-t", state.statusPaneId); } catch { /* ignore */ }
  disablePaneInput(state.statusPaneId);
  lockPaneMouse(state.statusPaneId);
}

export function respawnUsagePane(state: DashboardState): void {
  if (!state.usagePaneId) return;
  const gardenRunner = resolveGardenRunner();
  const usageCmd = buildUsageCommand(gardenRunner);
  const usageHeight = usageRenderedHeight(USAGE_PANE_HEIGHT);
  try { tmux("respawn-pane", "-k", "-t", state.usagePaneId, "sh", "-c", usageCmd); } catch { /* ignore */ }
  try { tmux("resize-pane", "-t", state.usagePaneId, "-y", String(usageHeight)); } catch { /* pane may be gone */ }
  try { tmux("clear-history", "-t", state.usagePaneId); } catch { /* ignore */ }
  disablePaneInput(state.usagePaneId);
  lockPaneMouse(state.usagePaneId);
}

// The history/alerts views repaint on a signal like the usage pane, but they
// live in hidden _garden-* windows and swap into the garden
// slot when active — so a respawn has to find the loop wherever it currently
// lives. respawn-pane -k kills the pane's whole process group, which is what
// makes these the recovery path for a wedged or duplicated loop.
function respawnGardenViewLoop(state: DashboardState, view: "history" | "alerts", cmd: string): string | null {
  let target: string | null = null;
  if (state.gardenPaneType === view && state.gardenShellPaneId) {
    target = state.gardenShellPaneId;
  } else {
    try { target = getFirstPaneId(`${DASHBOARD_SESSION}:${gardenWindowName(view)}`); } catch { /* window doesn't exist */ }
  }
  if (!target) return null;
  try { tmux("respawn-pane", "-k", "-t", target, "sh", "-c", cmd); } catch { /* pane gone */ }
  try { tmux("clear-history", "-t", target); } catch { /* pane gone */ }
  return target;
}

export function respawnHistoryPane(state: DashboardState): void {
  const target = respawnGardenViewLoop(state, "history", buildHistoryCommand(resolveGardenRunner()));
  if (!target) return;
  // An earlier build ran this pane as a passive loop with its input disabled;
  // the viewer needs keys and the wheel.
  enablePaneInput(target);
  // The opening ask now sits inside the pane; drop the one-line border copy a
  // previous build pinned as @garden_task.
  setPaneVar(target, "garden_task", "");
}

export function respawnAlertsPane(state: DashboardState): void {
  const target = respawnGardenViewLoop(state, "alerts", buildAlertsCommand(resolveGardenRunner()));
  if (target) disablePaneInput(target);
}

// `garden logs --follow` caches the pre-rebuild bundle in memory; respawn so it picks up new code.
export function respawnLogsPane(state: DashboardState): void {
  let target: string | null = null;
  if (state.gardenPaneType === "logs" && state.gardenShellPaneId) {
    target = state.gardenShellPaneId;
  } else {
    try { target = getFirstPaneId(`${DASHBOARD_SESSION}:_garden-logs`); } catch { /* window doesn't exist */ }
  }
  if (!target) return;
  const scriptFile = writeLogsScript();
  try {
    tmux("respawn-pane", "-k", "-t", target, "sh", "-c", `sh ${shellEscape(scriptFile)}`);
  } catch { /* pane gone */ }
  // Drop the prior render's scrollback so a filter change doesn't leave the
  // pre-filter content visible above the new render. Without this, scrolling
  // up after `⌥/` shows entries the filter is supposed to hide.
  try { tmux("clear-history", "-t", target); } catch { /* pane gone */ }
  // Re-apply in case respawn-pane resets the flag.
  disablePaneInput(target);
}

/**
 * Resize all hidden windows to match the visible pane they'll swap into.
 * Worker/shell windows match the right pane; garden/root/logs match the
 * garden pane. Called on attach so hidden windows are already sized
 * correctly before the first swap — avoiding the SIGWINCH race where
 * resize-window fires right before swap-pane and the TUI hasn't finished
 * redrawing yet — and on every client-resized tick so a hidden worker that
 * keeps working while parked paints its scrollback at the *current* right-slot
 * width. resize-window sets window-size=manual on each window, so without this
 * a terminal resize leaves hidden windows frozen at their old width; the
 * worker's frozen-width scrollback then wraps early (or late) when the operator
 * swaps it in and scrolls up.
 */
export function presizeHiddenWindows(state: DashboardState): void {
  const rightSize = state.activePaneId ? getPaneSize(state.activePaneId) : null;
  const gardenSize = state.gardenShellPaneId ? getPaneSize(state.gardenShellPaneId) : null;

  if (!rightSize && !gardenSize) return;

  // Current size of each (single-pane) hidden window, from one tmux fork, so we
  // only resize the windows that actually drifted. An unconditional
  // resize-window fires SIGWINCH and forces a Claude redraw in every hidden
  // worker — wasteful when nothing changed, and this now runs on every
  // client-resized tick during a terminal drag.
  const current = new Map<string, { width: number; height: number }>();
  for (const pane of listSessionPanes()) {
    if (!current.has(pane.windowName)) {
      current.set(pane.windowName, { width: pane.width, height: pane.height });
    }
  }

  const sizeIfDrifted = (name: string, target: { width: number; height: number }) => {
    const cur = current.get(name);
    if (cur && cur.width === target.width && cur.height === target.height) return;
    resizeWindow(name, target.width, target.height);
  };

  for (const name of current.keys()) {
    if (name === "main") continue;

    // Garden pane targets
    if (isGardenWindow(name)) {
      if (gardenSize) sizeIfDrifted(name, gardenSize);
      continue;
    }

    // Skip pollers and review windows — never swapped into a visible slot
    if (name.endsWith("-poller") || name.includes("-review-")) continue;

    // Worker and shell windows target the right pane
    if (rightSize) sizeIfDrifted(name, rightSize);
  }
}

export function cleanupContextFiles(): void {
  try {
    for (const file of fs.readdirSync(CONTROL_CONTEXTS_DIR)) {
      if (file.endsWith(".context")) fs.unlinkSync(path.join(CONTROL_CONTEXTS_DIR, file));
    }
  } catch { /* contexts dir might not exist */ }
  // Builds before the control tree held them wrote them to the sessions dir.
  try {
    for (const file of fs.readdirSync(SESSIONS_DIR)) {
      if (file.startsWith("dashboard-") && file.endsWith(".context")) {
        fs.unlinkSync(path.join(SESSIONS_DIR, file));
      }
    }
  } catch { /* sessions dir might not exist */ }
}
