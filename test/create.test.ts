import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from "vitest";

vi.mock("node:fs", () => ({
  default: {
    existsSync: vi.fn(() => false),
    realpathSync: vi.fn((p: string) => p),
    mkdirSync: vi.fn(),
    writeFileSync: vi.fn(),
    readFileSync: vi.fn(() => "{}"),
    appendFileSync: vi.fn(),
    renameSync: vi.fn(),
    readdirSync: vi.fn(() => []),
    statSync: vi.fn(() => ({ size: 0 })),
    unlinkSync: vi.fn(),
    rmSync: vi.fn(),
    constants: { O_CREAT: 0, O_EXCL: 0, O_WRONLY: 0 },
  },
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(() => "/repo/myproject/.git\n"),
}));

vi.mock("../src/session.js", () => ({
  dashboardExists: vi.fn(() => false),
  DASHBOARD_SESSION: "garden-dashboard",
}));

vi.mock("../src/config.js", () => {
  const tryResolveProvider = vi.fn(() => null);
  const loadConfig = vi.fn(() => ({ projects: { myproject: { path: "/repo/myproject" } } }));
  return {
    logColorKeyForProject: vi.fn(() => null),
    loadConfig,
    tryGetProject: vi.fn(() => ({ path: "/repo/myproject" })),
    tryResolveClaudeProfile: vi.fn(() => null),
    tryResolveProvider,
    resolveProvider: vi.fn((project: { provider?: string }, config?: { providers?: Record<string, Record<string, unknown>> }) => {
      const provider = tryResolveProvider(project);
      if (provider) return provider;
      if (!project.provider) return null;
      const definition = (config ?? loadConfig()).providers?.[project.provider];
      if (!definition) throw new Error(`Unknown provider '${project.provider}'.`);
      return { ...definition, name: project.provider, label: definition.label ?? project.provider };
    }),
    anyAnthropicMeteredProject: vi.fn(() => true),
    // Mirror the real one-rule resolver: beadsDir wins, else the checkout's
    // own .beads (beadsEnvExports tests assert the generated exports).
    resolveBeadsDir: vi.fn((p: { path: string; beadsDir?: string }) =>
      p.beadsDir ?? `${p.path}/.beads`),
    resolveSandboxWriteRoots: vi.fn((p: { sandboxWriteRoots?: string[] }) => p.sandboxWriteRoots ?? []),
    ENV_VAR_NAME_RE: /^[A-Z_][A-Z0-9_]*$/,
    getFocusedProjectNames: vi.fn(() => ["myproject"]),
    SESSIONS_DIR: "/tmp/fake-sessions",
  };
});

vi.mock("../src/rules.js", () => ({
  buildRulesContext: vi.fn(() => "rules"),
  buildWorktreeRules: vi.fn(() => "worktree rules"),
}));

describe("provider env in worker commands", () => {
  it("prepends the provider env ahead of the claude binary", async () => {
    const { tryResolveProvider } = await import("../src/config.js");
    vi.mocked(tryResolveProvider).mockReturnValue({
      name: "deepseek", label: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic",
      authTokenEnv: "DEEPSEEK_API_KEY",
      modelMap: { opus: "deepseek-v4-pro" },
    });
    const { buildWorkerCommand } = await import("../src/dashboard/create.js");
    const cmd = buildWorkerCommand("myproject", "/repo/myproject", "sess-1");
    vi.mocked(tryResolveProvider).mockReturnValue(null);
    expect(cmd).toContain("ANTHROPIC_BASE_URL=");
    expect(cmd).toMatch(/ANTHROPIC_AUTH_TOKEN="\$GARDEN_PROVIDER_TOKEN_[A-F0-9]+"/);
    expect(cmd).toMatch(/env -u GARDEN_PROVIDER_TOKEN_[A-F0-9]+ claude --rc/);
    expect(cmd).not.toContain("$DEEPSEEK_API_KEY");
    expect(cmd).toContain("ANTHROPIC_DEFAULT_OPUS_MODEL=deepseek-v4-pro");
    // The env assignments must precede the binary they configure.
    expect(cmd.indexOf("ANTHROPIC_BASE_URL=")).toBeLessThan(cmd.indexOf("claude --rc"));
  });
});

vi.mock("../src/dashboard/state.js", () => ({
  readDashState: vi.fn(() => ({
    activeProject: null,
    statusPaneId: null,
    gardenShellPaneId: null,
    gardenPaneType: null,
    gardenWindowName: null,
    activePaneId: null,
    activePaneType: null,
    activeWindowName: null,
    lastActiveWorker: {},
    lastActiveProjectByPlot: {},
  })),
  writeDashState: vi.fn(),
  STATE_FILE: "/tmp/fake-sessions/dashboard.state.json",
}));

vi.mock("../src/dashboard/layout.js", () => ({
  restoreFromHidden: vi.fn(),
}));

vi.mock("../src/dashboard/hotkeys.js", () => ({
  setupKeybindings: vi.fn(),
}));

vi.mock("../src/dashboard/header.js", () => ({
  setupStatusBar: vi.fn(),
  buildStatusCommand: vi.fn(() => "status-command"),
  buildUsageCommand: vi.fn(() => "usage-command"),
  buildHistoryCommand: vi.fn(() => "history-command"),
  buildAlertsCommand: vi.fn(() => "alerts-command"),
  statusRenderedHeight: vi.fn(() => 23),
  usageRenderedHeight: vi.fn(() => 8),
  updateHeaderVar: vi.fn(),
  setPaneProjectColor: vi.fn(),
  refreshDashboard: vi.fn(),
}));

vi.mock("../src/commands/status.js", () => ({
  renderQuickStatus: vi.fn(() => "status output"),
}));

vi.mock("../src/dashboard/tmux.js", () => ({
  tmux: vi.fn(),
  newDashboardWindow: vi.fn(),
  tmuxOutput: vi.fn(() => ""),
  tmuxSplit: vi.fn(() => "%1"),
  setPaneTitle: vi.fn(),
  setPaneLabel: vi.fn(),
  setPaneVar: vi.fn(),
  getFirstPaneId: vi.fn(() => "%5"),
  // Mirror the real shellEscape: pass safe-token strings through unquoted,
  // wrap others in single quotes with the inner-quote escape. Tests assert
  // the actual generated bash, so the mock has to match production semantics.
  shellEscape: vi.fn((s: string) =>
    /^[a-zA-Z0-9_./:=-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`,
  ),
  // Mirror the real tmuxDoubleQuote for the same reason.
  tmuxDoubleQuote: (s: string) => `"${s.replace(/[\\$"`]/g, "\\$&")}"`,
  getPaneSize: vi.fn(() => ({ width: 200, height: 50 })),
  resizeWindow: vi.fn(),
  listAllWindowNames: vi.fn(() => []),
  disablePaneInput: vi.fn(),
  enablePaneInput: vi.fn(),
  lockPaneMouse: vi.fn(),
  killWindowSafe: vi.fn(),
  isTmuxForkFailure: vi.fn((err: unknown) => String(err).includes("fork failed")),
  windowNameSuppressionArgs: vi.fn((name: string) => [";", "set-option", "-t", `garden-dashboard:${name}`, "window-status-format", ""]),
}));

vi.mock("../src/dashboard/pty-failure-capture.js", () => ({
  respawnProbingForkFailure: vi.fn((respawn: () => void) => respawn()),
  capturePtyFailure: vi.fn(() => null),
}));

vi.mock("../src/dashboard/alerts.js", () => ({
  addAlert: vi.fn(),
}));

vi.mock("../src/dashboard/continue.js", () => ({
  dispatchDelayedContinue: vi.fn(),
}));

vi.mock("../src/dashboard/registry.js", () => {
  const readRegistry = vi.fn((): { workers: Record<string, Array<{ name: string }>> } => ({ workers: {} }));
  const updateWorkerFields = vi.fn();
  // Decides against the mocked registry's entry (an empty one when absent) and
  // records an applied update through updateWorkerFields, so the tests see
  // every registry write in one place.
  const updateWorkerFieldsIf = vi.fn((project: string, name: string,
    decide: (entry: object) => { fields: object | null; result: unknown }) => {
    const current = readRegistry().workers[project]?.find(e => e.name === name) ?? {};
    const { fields, result } = decide(current);
    if (fields) updateWorkerFields(project, name, fields);
    return result;
  });
  return { readRegistry, updateWorkerFields, updateWorkerFieldsIf };
});

vi.mock("../src/dashboard/log.js", () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  truncateLog: vi.fn(),
}));

vi.mock("../src/dashboard/validate.js", () => ({
  validateAndHeal: vi.fn((state: unknown) => state),
}));

vi.mock("../src/dashboard/poller-window.js", () => ({
  startProjectPoller: vi.fn(),
}));

vi.mock("../src/dashboard/git.js", () => ({
  installPollTriggerHook: vi.fn(),
  worktreeExists: vi.fn(() => true),
  resolveBaseBranch: vi.fn(() => "main"),
  getWorkerBaseBranch: vi.fn((entry: { baseBranch?: string }) => entry.baseBranch ?? "main"),
  getRemoteHost: vi.fn(() => "github.com"),
  getGitCommonDir: vi.fn(() => null),
  worktreePath: vi.fn((project: string, worker: string) => `/worktrees/${project}/${worker}`),
}));

// The installers read and append worker-writable files (info/exclude) through
// the stable-file helpers, whose refusals are covered in safe-read.test.ts.
// Here they are served from, and recorded through, the mocked fs.
vi.mock("../src/dashboard/safe-read.js", async () => {
  const fs = (await import("node:fs")).default;
  return {
    readStableRegularFile: vi.fn((filePath: string) => {
      try {
        return { data: Buffer.from(String(fs.readFileSync(filePath, "utf-8"))), dev: 0, ino: 0 };
      } catch {
        return null;
      }
    }),
    appendToStableFile: vi.fn((filePath: string, _file: unknown, text: string) => fs.appendFileSync(filePath, text)),
  };
});

vi.mock("../src/dashboard/window-names.js", async () => {
  const actual = await vi.importActual("../src/dashboard/window-names.js");
  return actual;
});

import fs from "node:fs";
import path from "node:path";
import { getGitCommonDir } from "../src/dashboard/git.js";
import { readStableRegularFile } from "../src/dashboard/safe-read.js";
import { claudeCodeAdapter } from "../src/dashboard/harness/claude-code.js";
import { claudeSettingsPath, contextFilePath, editsUnwatchedMarkerPath, STATUS_LINE_SCRIPT_PATH } from "../src/dashboard/headless-paths.js";
import { CONTROL_SCRIPTS_DIR } from "../src/paths.js";
import {
  createShellWindow,
  createLogsWindow,
  createGardenGrowhouseWindow,
  createGardenRootWindow,
  buildWorkerCommand,
  buildResumeCommand,
  beadsEnvExports,
  buildWorktreeWorkerCommand,
  buildWorktreeBootstrapScript,
  buildWorktreeResumeCommand,
  respawnWorkerWindow,
  respawnStatusPane,
  respawnUsagePane,
  respawnHistoryPane,
  respawnAlertsPane,
  installTitleChangedHook,
  resumeWorker,
  retryFailedResumes,
  nextResumeRetry,
  RESUME_RETRY_WINDOW_MS,
} from "../src/dashboard/create.js";
import { readRegistry, updateWorkerFields } from "../src/dashboard/registry.js";
import { resolveWorkerLaunchPlan } from "../src/dashboard/launch-plan.js";
import { respawnProbingForkFailure } from "../src/dashboard/pty-failure-capture.js";
import { addAlert } from "../src/dashboard/alerts.js";
import { dispatchDelayedContinue } from "../src/dashboard/continue.js";
import { refreshDashboard } from "../src/dashboard/header.js";
import { dashboardExists } from "../src/session.js";
import { tmux, newDashboardWindow, tmuxSplit, getFirstPaneId, setPaneLabel, setPaneTitle, setPaneVar, shellEscape, disablePaneInput, enablePaneInput, killWindowSafe } from "../src/dashboard/tmux.js";
import { tryGetProject, tryResolveProvider } from "../src/config.js";

const savedArgv1 = process.argv[1];
afterAll(() => { process.argv[1] = savedArgv1; });

const newWindowCalls = () => vi.mocked(tmux).mock.calls.filter((args) => args[0] === "new-window");

beforeEach(() => {
  vi.clearAllMocks();
  process.argv[1] = "/usr/local/bin/garden";
  vi.mocked(tryGetProject).mockReset().mockReturnValue({ path: "/repo/myproject" });
  vi.mocked(tryResolveProvider).mockReset().mockReturnValue(null);
});

describe("claude-code adapter installRuntimeConfig", () => {
  // Moved from create.ts onto the harness adapter (docs/MULTI-MODEL.md
  // "Layer 3"); the behavioral contract is unchanged.
  it("writes hooks JSON to garden's settings file outside the worktree, never the repo's .claude/settings.json", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    // atomicWriteFile renames the tmp file onto the final settings path.
    expect(fs.renameSync).toHaveBeenCalledWith(
      expect.stringContaining(`${claudeSettingsPath("/repo/myproject")}.`),
      claudeSettingsPath("/repo/myproject"),
    );
    const renameTargets = vi.mocked(fs.renameSync).mock.calls.map(c => String(c[1]));
    expect(renameTargets).not.toContain("/repo/myproject/.claude/settings.json");
  });

  it("starts the session in ultracode mode only for an ultracode launch", () => {
    // The keyword trigger cannot do this: garden delivers every prompt as a
    // bracketed paste, which Claude Code does not read as the user's words.
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    expect(JSON.parse(settingsJsonContent()).ultracode).toBeUndefined();
    vi.mocked(fs.writeFileSync).mockClear();
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" }, { ultracode: true });
    const settings = JSON.parse(settingsJsonContent());
    expect(settings.ultracode).toBe(true);
    expect(settings.ultracodeKeywordTrigger).toBeUndefined();
  });

  it("denies the worker writes to other worktrees' git admin files in the settings it launches with", () => {
    process.argv[1] = "/usr/local/bin/garden";
    vi.mocked(getGitCommonDir).mockReturnValueOnce("/repo/myproject/.git");
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    expect(JSON.parse(settingsJsonContent()).sandbox.filesystem.denyWrite).toEqual(expect.arrayContaining([
      "/repo/myproject/.git/worktrees/*/config.worktree",
      "/repo/myproject/.git/worktrees/*/commondir",
      "/repo/myproject/.git/worktrees/*/gitdir",
    ]));
  });

  it("launches workers on Claude Code's fullscreen renderer", () => {
    // The classic renderer repaints only the visible rows on a pane resize and
    // leaves old-width copies of them in tmux scrollback.
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    expect(JSON.parse(settingsJsonContent()).tui).toBe("fullscreen");
  });

  it("does not write to settings.local.json (Claude Code auto-edits it)", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    // Settings.local.json must not appear as a rename target either.
    const renameTargets = vi.mocked(fs.renameSync).mock.calls.map(c => String(c[1]));
    expect(renameTargets.every(p => !p.endsWith("settings.local.json"))).toBe(true);
  });

  // Find the writeFileSync call whose tmp path corresponds to the settings file.
  function settingsJsonContent(): string {
    const writes = vi.mocked(fs.writeFileSync).mock.calls;
    const call = writes.find(c => String(c[0]).startsWith(`${claudeSettingsPath("/repo/myproject")}.`));
    if (!call) throw new Error("settings file write not found");
    return String(call[1]);
  }

  it("registers exactly the hook events garden handles", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    expect(Object.keys(parsed.hooks).sort()).toEqual([
      "PermissionRequest", "PostToolUse", "PostToolUseFailure", "PreToolUse",
      "SessionStart", "Stop", "StopFailure", "UserPromptSubmit",
    ]);
  });

  // The failure variants fire in place of their success events, so they take
  // the same routes.
  it("routes StopFailure like Stop and PostToolUseFailure like PostToolUse", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    expect(parsed.hooks.StopFailure[0].hooks[0].command).toMatch(/hook\.js stop$/);
    expect(parsed.hooks.PostToolUseFailure[0].matcher).toBe("");
    expect(parsed.hooks.PostToolUseFailure[0].hooks[0].command).toMatch(/hook\.js posttooluse$/);
  });

  it("registers a PermissionRequest hook that flips the worker to idle on approval prompts", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    const permReq = parsed.hooks.PermissionRequest[0];
    expect(permReq.matcher).toBe("");
    expect(permReq.hooks[0].command).toContain("hook.js pretooluse");
  });

  it("registers a Bash PreToolUse hook so a read-only command can leave a review running", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    const bash = parsed.hooks.PreToolUse.find((h: { matcher: string }) => h.matcher === "Bash");
    expect(bash.hooks[0].command).toContain("hook.js toolstart");
  });

  // The poller keeps that marker present while the worktree has no review or
  // merge in flight, and the command then exits before starting node.
  it("gates the Bash PreToolUse hook on the worktree's own edits-unwatched marker", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    const bash = parsed.hooks.PreToolUse.find((h: { matcher: string }) => h.matcher === "Bash");
    expect(bash.hooks[0].command).toMatch(new RegExp(
      `^\\[ -e '?${editsUnwatchedMarkerPath("/repo/myproject")}'? \\] && exec cat >/dev/null; .*hook\\.js toolstart$`,
    ));
  });

  it("registers a catch-all PostToolUse hook so asking flips back to working after any tool completes", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    const catchAll = parsed.hooks.PostToolUse.find((h: { matcher: string }) => h.matcher === "");
    expect(catchAll).toBeDefined();
    expect(catchAll.hooks[0].command).toContain("hook.js posttooluse");
  });

  it("also writes the bundled `done` skill at .claude/skills/done/SKILL.md (Claude Code's required dir+SKILL.md layout)", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const writes = vi.mocked(fs.writeFileSync).mock.calls;
    // atomic-write goes through a tmp path; match the prefix.
    const skillCall = writes.find(c => /\.claude\/skills\/done\/SKILL\.md\.[0-9a-f-]+\.tmp$/.test(String(c[0])));
    expect(skillCall).toBeDefined();
    const content = String(skillCall![1]);
    expect(content).toMatch(/^---\nname: done\n/);
    expect(content).toContain(".garden-done");
    expect(content).toContain("description:");
    expect(fs.mkdirSync).toHaveBeenCalledWith(
      expect.stringContaining(".claude/skills/done"),
      { recursive: true },
    );
    // The legacy flat-file path must be removed so refreshes/bounces of pre-fix worktrees heal.
    expect(fs.rmSync).toHaveBeenCalledWith(
      "/repo/myproject/.claude/skills/done.md",
      { force: true },
    );
  });

  it("points the status line at a control-tree script it also installs, never one in the worktree", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    expect(parsed.statusLine.type).toBe("command");
    // Claude Code runs the status line outside the worker's sandbox, and the
    // worker can write anything in its worktree.
    expect(parsed.statusLine.command).toContain(STATUS_LINE_SCRIPT_PATH);
    expect(parsed.statusLine.command).not.toContain("/repo/myproject");

    const writes = vi.mocked(fs.writeFileSync).mock.calls;
    expect(writes.some(c => String(c[0]).includes(".claude/statusline.mjs"))).toBe(false);
    const scriptCall = writes.find(c => String(c[0]).startsWith(`${STATUS_LINE_SCRIPT_PATH}.`));
    expect(scriptCall).toBeDefined();
    // The three readings the operator asked to see on every worker pane.
    const script = String(scriptCall![1]);
    expect(script).toContain("model.display_name");
    expect(script).toContain("effort.level");
    expect(script).toContain("remaining_percentage");
  });

  it("pre-allows tmux plus read-only tail utilities so compound tmux chains don't escalate, and leaves defaultMode to the launch flag", () => {
    process.argv[1] = "/usr/local/bin/garden";
    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });
    const parsed = JSON.parse(settingsJsonContent());
    expect(parsed.permissions).toEqual({
      allow: [
        "Bash(tmux:*)",
        "Bash(echo:*)",
        "Bash(head:*)",
        "Bash(tail:*)",
        "Bash(cat:*)",
        "Bash(grep:*)",
        "Bash(wc:*)",
      ],
    });
  });

  // Worktrees spawned before a new exclude pattern was added (e.g. .garden/
  // when the grow workflow shipped) carry stale info/exclude — the bootstrap
  // script's exclude block runs once at spawn, never again. installRuntimeConfig
  // runs on every refresh + bounce + post-merge auto-continue, so it's the
  // hook that heals existing workers without requiring a re-bootstrap.
  it("appends missing exclude patterns to .git/info/exclude on existing worktrees", async () => {
    process.argv[1] = "/usr/local/bin/garden";
    const childProcess = await import("node:child_process");
    vi.mocked(childProcess.execFileSync).mockReturnValueOnce(
      "/repo/myproject/.git\n" as unknown as Buffer,
    );
    // exclude file currently has only the original two patterns; the grow
    // pattern is missing.
    vi.mocked(fs.readFileSync).mockReturnValueOnce(".claude/\n.garden-hooks/\n");

    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });

    // Read as a plain file contained in the shared git dir, which workers can write.
    expect(readStableRegularFile).toHaveBeenCalledWith(
      "/repo/myproject/.git/info/exclude", "/repo/myproject/.git", expect.any(Number),
    );
    const appendCall = vi.mocked(fs.appendFileSync).mock.calls.find(
      c => String(c[0]).endsWith("info/exclude"),
    );
    expect(appendCall).toBeDefined();
    expect(String(appendCall![1])).toContain(".garden/");
    // Patterns already present must NOT be re-appended.
    expect(String(appendCall![1])).not.toContain(".claude/");
    expect(String(appendCall![1])).not.toContain(".garden-hooks/");
  });

  // wolf's main accidentally absorbed a committed .garden-done on 2026-05-06;
  // every new worker inherited it via git checkout, the Stop hook tripped
  // terminal `done` from the file's mere presence, and post-merge
  // auto-continue stayed silent. ensureWorktreeExcludes must add the
  // sentinel to info/exclude on heal so an accidental `git add -A` in a
  // future review can't reproduce the same trap.
  it("heals existing worktrees by adding .garden-done to info/exclude", async () => {
    process.argv[1] = "/usr/local/bin/garden";
    const childProcess = await import("node:child_process");
    vi.mocked(childProcess.execFileSync).mockReturnValueOnce(
      "/repo/myproject/.git\n" as unknown as Buffer,
    );
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      ".claude/\n.garden-hooks/\n.garden/\n",
    );

    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });

    const appendCall = vi.mocked(fs.appendFileSync).mock.calls.find(
      c => String(c[0]).endsWith("info/exclude"),
    );
    expect(appendCall).toBeDefined();
    expect(String(appendCall![1])).toContain(".garden-done");
  });

  it("does not touch info/exclude when all patterns are already present", async () => {
    process.argv[1] = "/usr/local/bin/garden";
    const childProcess = await import("node:child_process");
    vi.mocked(childProcess.execFileSync).mockReturnValueOnce(
      "/repo/myproject/.git\n" as unknown as Buffer,
    );
    vi.mocked(fs.readFileSync).mockReturnValueOnce(
      ".claude/\n.garden-hooks/\n.garden/\n.garden-done\n.garden-awaiting-input\n",
    );

    claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" });

    const appendCalls = vi.mocked(fs.appendFileSync).mock.calls.filter(
      c => String(c[0]).endsWith("info/exclude"),
    );
    expect(appendCalls).toHaveLength(0);
  });

  it("silently skips when the exclude file or git common dir is unreachable (best-effort)", async () => {
    process.argv[1] = "/usr/local/bin/garden";
    const childProcess = await import("node:child_process");
    // git rev-parse fails (worktree may not exist yet on first install).
    vi.mocked(childProcess.execFileSync).mockImplementationOnce(() => {
      throw new Error("not a git repo");
    });

    expect(() =>
      claudeCodeAdapter.installRuntimeConfig("/repo/myproject", { path: "/repo/myproject" }),
    ).not.toThrow();
  });
});

describe("buildWorkerCommand", () => {
  it("includes session-id flag", () => {
    const cmd = buildWorkerCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("--session-id session-123");
  });

  it("includes append-system-prompt-file flag", () => {
    const cmd = buildWorkerCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("--append-system-prompt-file");
  });

  it("includes --rc so worker surfaces in Claude app remote sessions", () => {
    const cmd = buildWorkerCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("--rc");
  });

  it("includes exit hook and shell fallback", () => {
    const cmd = buildWorkerCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("_claude-hook stop");
    expect(cmd).toContain("exec $SHELL");
  });
});

describe("buildResumeCommand", () => {
  it("includes resume flag instead of session-id", () => {
    const cmd = buildResumeCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("--resume session-123");
    expect(cmd).not.toContain("--session-id");
  });

  it("includes --rc so resumed worker surfaces in Claude app remote sessions", () => {
    const cmd = buildResumeCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("--rc");
  });

  it("includes exit hook and shell fallback", () => {
    const cmd = buildResumeCommand("myproject", "/repo/myproject", "session-123");
    expect(cmd).toContain("_claude-hook stop");
    expect(cmd).toContain("exec $SHELL");
  });
});

describe("respawnWorkerWindow capability gate", () => {
  it("does not recreate an existing worker after its harness/provider pair becomes incompatible", () => {
    const result = respawnWorkerWindow(
      "myproject",
      { name: "myproject", path: "/repo/myproject", provider: "deepseek" },
      {
        name: "bold-ash",
        sessionId: "session-1",
        task: "",
        harness: "codex",
        workflow: "default",
      },
      null,
    );

    expect(result).toBeNull();
    expect(newWindowCalls()).toEqual([]);
  });

  // validate.ts clears worktreePath once the worktree directory is gone, and
  // the resume then fell back to the project checkout: the operator's working
  // directory, where the resumed agent gets write access.
  it("does not resume a worker with no worktree path in the project checkout", () => {
    const result = respawnWorkerWindow(
      "myproject",
      { name: "myproject", path: "/repo/myproject" },
      { name: "bold-ash", sessionId: "session-1", task: "", branchName: "bold-ash", workflow: "default" },
      null,
    );

    expect(result).toBeNull();
    expect(newWindowCalls()).toEqual([]);
  });

  // The attach-time resume loop calls this before keybindings, the pollers,
  // and the watchdog are started, so an escaping launch error takes the whole
  // dashboard down with it — dead hotkeys and no review pipeline for every
  // project — over one worker whose provider token is in neither the shell nor
  // the vault. Report it as an unresumed worker (null) instead, and don't
  // leave a window standing in for a worker that never launched.
  it("reports a failed provider launch as unresumed rather than throwing", async () => {
    const { tryResolveProvider } = await import("../src/config.js");
    vi.mocked(tryResolveProvider).mockReturnValue({
      name: "deepseek", label: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic",
      authTokenEnv: "DEEPSEEK_API_KEY_ABSENT",
    });
    try {
      const result = respawnWorkerWindow(
        "myproject",
        { name: "myproject", path: "/repo/myproject", provider: "deepseek" },
        {
          name: "bold-ash", sessionId: "session-1", task: "", workflow: "default",
          branchName: "bold-ash", worktreePath: "/wt/myproject/bold-ash",
        },
        null,
      );

      expect(result).toBeNull();
      expect(killWindowSafe).toHaveBeenCalledWith("_myproject-worker-bold-ash");
    } finally {
      vi.mocked(tryResolveProvider).mockReturnValue(null);
    }
  });

  // The capture after a pane fork failure takes a census and the tmux server's
  // counters. Left standing meanwhile, the failed window can be swapped into
  // the right slot, where it reads as the worker; newWorker kills first too.
  it("takes the failed window down before capturing a pane fork failure", async () => {
    const { log } = await import("../src/dashboard/log.js");
    vi.mocked(tmux).mockImplementation((...args: string[]) => {
      if (args[0] === "new-window") {
        throw new Error("tmux new-window failed: create window failed: fork failed: Device not configured");
      }
      return "";
    });
    try {
      const result = respawnWorkerWindow(
        "myproject",
        { name: "myproject", path: "/repo/myproject" },
        {
          name: "bold-ash", sessionId: "session-1", task: "", workflow: "default",
          branchName: "bold-ash", worktreePath: "/wt/myproject/bold-ash",
        },
        null,
      );

      expect(result).toBeNull();
      expect(log.error).toHaveBeenCalledWith(
        "workers", "worker resume failed; leaving the worker unresumed", expect.anything(),
      );
      expect(vi.mocked(killWindowSafe).mock.invocationCallOrder[0])
        .toBeLessThan(vi.mocked(log.error).mock.invocationCallOrder[0]);
    } finally {
      vi.mocked(tmux).mockReset();
    }
  });
});

// A resume whose window fails to fork leaves the worker paneless. That
// failure is machine-wide and transient (2026-11-17: every resume from four
// minutes after boot failed; six minutes later all of them launched), so the
// worker gets a resumeRetry the watchdog acts on instead of staying missing
// until the next dashboard rebuild.
// respawn-pane is the only tmux command ever logged failing with "fork failed:
// Device not configured"; the placeholder new-windows created in the same
// bursts all forked. So a resume launches its agent with new-window directly,
// sized in the same tmux command queue so the first paint lands in the right
// grid.
describe("launching a resumed worker's window", () => {
  const project = { name: "myproject", path: "/repo/myproject" };
  const entry = {
    name: "bold-ash", sessionId: "session-1", task: "", workflow: "default" as const,
    branchName: "bold-ash", worktreePath: "/wt/myproject/bold-ash",
  };

  it("runs the resume command in a new window, resized in the same tmux call, with no respawn", () => {
    const window = respawnWorkerWindow("myproject", project, entry, { width: 120, height: 40 });

    expect(window).toBe("_myproject-worker-bold-ash");
    const calls = newWindowCalls();
    expect(calls).toHaveLength(1);
    const args = calls[0];
    expect(args.slice(0, 8)).toEqual([
      "new-window", "-d", "-t", "garden-dashboard", "-n", "_myproject-worker-bold-ash", "-c", "/wt/myproject/bold-ash",
    ]);
    expect(args[8]).toBe("sh");
    expect(args[10]).toContain("--resume");
    expect(args.join(" ")).toContain("; set-option -t garden-dashboard:_myproject-worker-bold-ash window-status-format");
    expect(args.slice(-8)).toEqual([
      ";", "resize-window", "-t", "garden-dashboard:_myproject-worker-bold-ash", "-x", "120", "-y", "40",
    ]);
    expect(vi.mocked(tmux).mock.calls.some((c) => c[0] === "respawn-pane")).toBe(false);
    expect(newDashboardWindow).not.toHaveBeenCalled();
    expect(setPaneLabel).toHaveBeenCalledWith("%5", "bold-ash");
  });

  it("leaves the window at tmux's size when there is no pane size to match", () => {
    respawnWorkerWindow("myproject", project, entry, null);

    expect(newWindowCalls()[0]).not.toContain("resize-window");
  });
});

describe("resuming a worker after a pane fork failure", () => {
  const project = { name: "myproject", path: "/repo/myproject" };
  const entry = {
    name: "bold-ash", sessionId: "session-1", task: "", workflow: "default" as const,
    worktreePath: "/wt/myproject/bold-ash",
  };
  const forkFailure = () => {
    vi.mocked(respawnProbingForkFailure).mockImplementationOnce(() => {
      throw new Error("tmux respawn-pane failed: respawn pane failed: fork failed: Device not configured");
    });
  };
  const launches = () => vi.mocked(respawnProbingForkFailure).mockImplementation(() => {});
  const registryWith = (...entries: Array<Record<string, unknown>>) =>
    vi.mocked(readRegistry).mockReturnValue({ workers: { myproject: entries } } as ReturnType<typeof readRegistry>);

  afterEach(() => {
    vi.mocked(respawnProbingForkFailure).mockImplementation((respawn: () => void) => respawn());
    vi.mocked(readRegistry).mockReturnValue({ workers: {} });
    vi.mocked(dashboardExists).mockReturnValue(false);
  });

  it("leaves a fork-failed worker exited with a retry that remembers the status it was resuming into", () => {
    forkFailure();
    const launch = resumeWorker("myproject", project, entry, null, "asking", "garden", 1_000);

    expect(launch).toEqual({ window: null, forkFailed: true });
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "bold-ash", {
      agentStatus: "exited",
      resumeRetry: { status: "asking", since: 1_000, attempts: 1, nextAt: 61_000 },
    });
  });

  it("leaves a worker exited with a retry when its window fails to fork", () => {
    vi.mocked(tmux).mockImplementationOnce(() => {
      throw new Error("tmux new-window failed: create window failed: fork failed: Device not configured");
    });
    const launch = resumeWorker("myproject", project, entry, null, "idle", "garden", 1_000);

    expect(launch).toEqual({ window: null, forkFailed: true });
    expect(killWindowSafe).toHaveBeenCalledWith("_myproject-worker-bold-ash");
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "bold-ash", {
      agentStatus: "exited",
      resumeRetry: { status: "idle", since: 1_000, attempts: 1, nextAt: 61_000 },
    });
  });

  it("does not launch a worker whose status moved since the caller read it", () => {
    // A bounce and the watchdog's retry can both read the same exited worker;
    // the one that loses must not start a second agent on its session.
    registryWith({ ...entry, agentStatus: "idle" });
    const launch = resumeWorker("myproject", project, { ...entry, agentStatus: "exited" }, null, "idle", "garden");

    expect(launch).toEqual({ window: null, forkFailed: false });
    expect(newWindowCalls()).toEqual([]);
    expect(updateWorkerFields).not.toHaveBeenCalled();
  });

  it("does not retry a failure that waiting will not fix", async () => {
    const { tryResolveProvider } = await import("../src/config.js");
    vi.mocked(tryResolveProvider).mockReturnValue({
      name: "deepseek", label: "deepseek",
      baseUrl: "https://api.deepseek.com/anthropic",
      authTokenEnv: "DEEPSEEK_API_KEY_ABSENT",
    });
    const launch = resumeWorker("myproject", { ...project, provider: "deepseek" }, entry, null, "idle", "garden");

    expect(launch).toEqual({ window: null, forkFailed: false });
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "bold-ash", {
      agentStatus: "exited", resumeRetry: undefined,
    });
  });

  it("clears the retry on success and sends a mid-turn worker its continue prompt", () => {
    launches();
    const launch = resumeWorker("myproject", project, entry, null, "ready", "garden");

    expect(launch).toEqual({ window: "_myproject-worker-bold-ash" });
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", { agentStatus: "ready" });
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "bold-ash", { resumeRetry: undefined });
    expect(dispatchDelayedContinue).toHaveBeenCalledWith("garden", "myproject", "bold-ash");
  });

  it("backs off between retries, capped at ten minutes, keeping the first failure time", () => {
    let retry = nextResumeRetry(undefined, "idle", 0);
    const delays = [retry.nextAt];
    for (let i = 0; i < 5; i++) {
      retry = nextResumeRetry(retry, "idle", 0);
      delays.push(retry.nextAt);
    }
    expect(delays).toEqual([60_000, 120_000, 240_000, 480_000, 600_000, 600_000]);
    expect(retry.since).toBe(0);
    expect(retry.attempts).toBe(6);
  });

  it("the watchdog relaunches a due worker into its remembered status", () => {
    launches();
    vi.mocked(dashboardExists).mockReturnValue(true);
    registryWith({
      ...entry, agentStatus: "exited",
      resumeRetry: { status: "paused", since: 0, attempts: 1, nextAt: 60_000 },
    });

    expect(retryFailedResumes(60_000, "garden")).toBe(1);
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", { agentStatus: "paused" });
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "bold-ash", { resumeRetry: undefined });
    expect(refreshDashboard).toHaveBeenCalled();
  });

  it("the watchdog leaves a worker alone until its retry is due", () => {
    vi.mocked(dashboardExists).mockReturnValue(true);
    registryWith({
      ...entry, agentStatus: "exited",
      resumeRetry: { status: "idle", since: 0, attempts: 1, nextAt: 60_000 },
    });

    expect(retryFailedResumes(59_999, "garden")).toBe(0);
    expect(respawnProbingForkFailure).not.toHaveBeenCalled();
  });

  it("the watchdog stops at the first fork failure in a pass, since the rest would fail the same way", () => {
    forkFailure();
    vi.mocked(dashboardExists).mockReturnValue(true);
    const due = { agentStatus: "exited", resumeRetry: { status: "idle", since: 0, attempts: 1, nextAt: 0 } };
    registryWith({ ...entry, ...due }, { ...entry, name: "calm-elm", ...due });

    expect(retryFailedResumes(60_000, "garden")).toBe(0);
    expect(respawnProbingForkFailure).toHaveBeenCalledTimes(1);
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "bold-ash", {
      agentStatus: "exited",
      resumeRetry: { status: "idle", since: 0, attempts: 2, nextAt: 180_000 },
    });
  });

  it("the watchdog tries the longest-waiting worker first, so one that keeps failing cannot starve the rest", () => {
    forkFailure();
    vi.mocked(dashboardExists).mockReturnValue(true);
    registryWith(
      { ...entry, agentStatus: "exited", resumeRetry: { status: "idle", since: 0, attempts: 3, nextAt: 50_000 } },
      { ...entry, name: "calm-elm", agentStatus: "exited", resumeRetry: { status: "idle", since: 0, attempts: 1, nextAt: 10_000 } },
    );

    expect(retryFailedResumes(60_000, "garden")).toBe(0);
    expect(respawnProbingForkFailure).toHaveBeenCalledTimes(1);
    expect(updateWorkerFields).toHaveBeenLastCalledWith("myproject", "calm-elm", expect.objectContaining({
      agentStatus: "exited",
    }));
  });

  it("the watchdog gives up after an hour and tells the operator how to retry", () => {
    vi.mocked(dashboardExists).mockReturnValue(true);
    registryWith({
      ...entry, agentStatus: "exited",
      resumeRetry: { status: "idle", since: 0, attempts: 9, nextAt: 0 },
    });

    expect(retryFailedResumes(RESUME_RETRY_WINDOW_MS, "garden")).toBe(0);
    expect(respawnProbingForkFailure).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", { resumeRetry: undefined });
    expect(addAlert).toHaveBeenCalledWith(expect.objectContaining({
      level: "error", project: "myproject", worker: "bold-ash",
      message: expect.stringContaining("garden bounce bold-ash"),
    }));
  });

  it("the watchdog drops the retry of a worker something else already revived", () => {
    vi.mocked(dashboardExists).mockReturnValue(true);
    registryWith({
      ...entry, agentStatus: "idle",
      resumeRetry: { status: "idle", since: 0, attempts: 1, nextAt: 0 },
    });

    expect(retryFailedResumes(60_000, "garden")).toBe(0);
    expect(respawnProbingForkFailure).not.toHaveBeenCalled();
    expect(updateWorkerFields).toHaveBeenCalledWith("myproject", "bold-ash", { resumeRetry: undefined });
  });

  it("the watchdog does nothing without a dashboard to put the window in", () => {
    registryWith({
      ...entry, agentStatus: "exited",
      resumeRetry: { status: "idle", since: 0, attempts: 1, nextAt: 0 },
    });

    expect(retryFailedResumes(60_000, "garden")).toBe(0);
    expect(updateWorkerFields).not.toHaveBeenCalled();
  });
});

describe("buildWorktreeWorkerCommand", () => {
  // The pane shell outlives the agent and runs unsandboxed, so its poke is
  // held to the same form as every other: it refuses a link or a plain file
  // planted at the FIFO path, and a read-write open so it cannot block on a
  // FIFO nobody reads (`echo > fifo` hung the pane there).
  it("pokes the poller through the hardened form, in the fresh and resumed panes", async () => {
    const { fifoPokeShell } = await import("../src/dashboard/poller-fifo.js");
    const poke = fifoPokeShell(shellEscape("/tmp/fake-sessions/myproject-poll-signal"));
    expect(buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1"))
      .toContain(`${poke}; exec $SHELL`);
    expect(buildWorktreeResumeCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1"))
      .toContain(`${poke}; exec $SHELL`);
  });

  // The pane outlives the agent (`exec $SHELL` follows it), so tmux reports
  // nothing when the agent exits; the wrapper's next command records it.
  it("records the agent's exit before the pane drops to a shell, in the fresh and resumed panes", () => {
    const record = "dashboard _agent-exited myproject bold-ash 2>/dev/null || true";
    for (const cmd of [
      buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1"),
      buildWorktreeResumeCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1"),
    ]) {
      expect(cmd).toContain(record);
      expect(cmd.indexOf(record)).toBeLessThan(cmd.indexOf("exec $SHELL"));
      expect(cmd).not.toContain("_claude-hook stop");
    }
  });

  it("includes session-id and context file", () => {
    const cmd = buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "session-123");
    expect(cmd).toContain("--session-id session-123");
    expect(cmd).toContain("--append-system-prompt-file");
  });

  it("includes --rc so worker surfaces in Claude app remote sessions", () => {
    const cmd = buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "session-123");
    expect(cmd).toContain("--rc");
  });

  // A Codex worker's egress goes through Codex's network proxy, which admits
  // only the hosts listed in its launch flags. The list is the one Claude Code's
  // sandbox gets: garden's defaults, the origin host, the project's own extras.
  it("gives every Codex launch path the project's sandbox domain list", () => {
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject", sandboxDomains: ["pypi.org"] });
    const opts = { harness: "codex" };
    for (const cmd of [
      buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "", undefined, opts),
      buildWorktreeResumeCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "019f-abc", undefined, opts),
      buildResumeCommand("myproject", "/repo/myproject", "019f-abc", resolveWorkerLaunchPlan({
        project: { path: "/repo/myproject", sandboxDomains: ["pypi.org"] },
        harness: "codex", workflow: "default", resume: true,
      })),
    ]) {
      expect(cmd).toContain("features.network_proxy.enabled=true");
      expect(cmd).toContain("features.network_proxy.unix_sockets={}");
      const domains = cmd.match(/features\.network_proxy\.domains=\{([^}]*)\}/)?.[1] ?? "";
      expect(domains).toContain('"github.com"="allow"');
      expect(domains).toContain('"registry.npmjs.org"="allow"');
      expect(domains).toContain('"pypi.org"="allow"');
    }
  });

  // The per-worker backend (the build member's axis-1 half). These three cases
  // are the whole contract of WorkerEntry.provider's encoding, checked where it
  // actually matters: the env the worker launches with.
  describe("per-worker provider", () => {
    // Resolve against whatever project view the builder passes, so the test
    // observes the override rather than a fixed mock answer.
    const byProject = async () => {
      const { tryResolveProvider } = await import("../src/config.js");
      vi.mocked(tryResolveProvider).mockImplementation((p: { provider?: string }) =>
        p?.provider
          ? {
              name: p.provider, label: p.provider,
              baseUrl: `https://api.${p.provider}.com/anthropic`,
              authTokenEnv: "TOKEN_ENV",
            }
          : null);
    };
    const project = { name: "myproject", path: "/repo/myproject", provider: "deepseek" };

    beforeEach(async () => {
      await byProject();
      const { tryGetProject } = await import("../src/config.js");
      vi.mocked(tryGetProject).mockReturnValue(project as ReturnType<typeof tryGetProject>);
    });

    afterEach(async () => {
      const { tryResolveProvider } = await import("../src/config.js");
      vi.mocked(tryResolveProvider).mockReturnValue(null);
    });

    it("no per-worker answer inherits the project's provider", () => {
      const cmd = buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1");
      expect(cmd).toContain("https://api.deepseek.com/anthropic");
    });

    it("a named backend overrides the project's", () => {
      const cmd = buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1",
        undefined, { provider: "othervendor" });
      expect(cmd).toContain("https://api.othervendor.com/anthropic");
      expect(cmd).not.toContain("deepseek");
    });

    it("the empty-string marker clears the project's provider (explicitly first-party)", () => {
      // The load-bearing case. Absent and "" must NOT behave alike: a member
      // that named no backend means first-party, so this worker has to launch
      // with no provider env even though its project has one.
      const cmd = buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s1",
        undefined, { provider: "" });
      expect(cmd).not.toContain("ANTHROPIC_BASE_URL=");
      expect(cmd).not.toContain("deepseek");
    });
  });
});

describe("installTitleChangedHook", () => {
  // Undo one level of tmux double-quoting: `\x` -> `x` inside "...".
  const unquote = (s: string) => s.slice(1, -1).replace(/\\(.)/g, "$1");

  it("filters title events in tmux before cold-starting the CLI", () => {
    installTitleChangedHook("/usr/bin/node /opt/garden/dist/cli.js");
    const call = vi.mocked(tmux).mock.calls.find(c => c[0] === "set-hook" && c[3] === "pane-title-changed");
    expect(call?.slice(0, 4)).toEqual(["set-hook", "-t", "garden-dashboard", "pane-title-changed"]);
    const m = /^if-shell -F ("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(call![4]);
    expect(m).not.toBeNull();
    // Only the right slot of `main` can carry a worker's title; the left
    // column's panes used to pay a node start to return.
    expect(unquote(m![1])).toBe("#{&&:#{==:#{window_name},main},#{pane_at_right}}");
    // The command tmux runs once the condition holds is the old unfiltered hook.
    expect(unquote(m![2])).toBe(
      "run-shell -b \"/usr/bin/node /opt/garden/dist/cli.js dashboard _title-changed '#{window_name}' '#{pane_id}' 2>/dev/null\"");
  });
});

describe("createShellWindow", () => {
  it("creates tmux window with project path", () => {
    createShellWindow("myproject", "/repo/myproject");
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_myproject-shell", "-c", "/repo/myproject",
    );
  });

  it("sets pane label and title", () => {
    createShellWindow("myproject", "/repo/myproject");
    expect(setPaneLabel).toHaveBeenCalledWith("%5", "shell-myproject");
    expect(setPaneTitle).toHaveBeenCalledWith("%5", "myproject");
  });

  it("sets the wall-clock pane var so the right-pane shell shows the clock", () => {
    createShellWindow("myproject", "/repo/myproject");
    expect(setPaneVar).toHaveBeenCalledWith("%5", "garden_clock", "1");
  });
});

describe("createLogsWindow", () => {
  it("creates tmux window running logs script", () => {
    createLogsWindow();
    expect(newDashboardWindow).toHaveBeenCalledWith(
      "_garden-logs",
      expect.any(String), expect.any(String), expect.any(String),
    );
  });

  it("sets pane label to logs", () => {
    createLogsWindow();
    expect(setPaneLabel).toHaveBeenCalledWith("%5", "logs");
  });

  it("hard-disables pane input so logs stays read-only across swaps", () => {
    createLogsWindow();
    expect(disablePaneInput).toHaveBeenCalledWith("%5");
  });
});

describe("passive pane respawn helpers (garden redraw)", () => {
  const baseState = {
    statusPaneId: "%2",
    usagePaneId: "%3",
    gardenShellPaneId: "%0",
    gardenPaneType: "growhouse",
  } as never;

  it("respawnStatusPane preserves the rendered content-derived height", () => {
    respawnStatusPane(baseState);
    expect(tmux).toHaveBeenCalledWith("respawn-pane", "-k", "-t", "%2", "sh", "-c", "status-command");
    expect(tmux).toHaveBeenCalledWith("resize-pane", "-t", "%2", "-y", "23");
  });

  it("respawnUsagePane preserves the rendered height and re-disables input", () => {
    respawnUsagePane(baseState);
    expect(tmux).toHaveBeenCalledWith("respawn-pane", "-k", "-t", "%3", "sh", "-c", "usage-command");
    expect(tmux).toHaveBeenCalledWith("resize-pane", "-t", "%3", "-y", "8");
    expect(disablePaneInput).toHaveBeenCalledWith("%3");
  });

  it("respawnUsagePane no-ops without a usagePaneId", () => {
    respawnUsagePane({ ...(baseState as object), usagePaneId: null } as never);
    expect(tmux).not.toHaveBeenCalled();
  });

  it("respawnHistoryPane targets the garden slot when history is the active view", () => {
    respawnHistoryPane({ ...(baseState as object), gardenPaneType: "history" } as never);
    expect(tmux).toHaveBeenCalledWith("respawn-pane", "-k", "-t", "%0", "sh", "-c", "history-command");
    // The viewer scrolls on keys and the wheel, which a disabled pane drops.
    expect(enablePaneInput).toHaveBeenCalledWith("%0");
    expect(disablePaneInput).not.toHaveBeenCalled();
  });

  it("respawnHistoryPane targets the hidden _garden-history window otherwise", () => {
    respawnHistoryPane(baseState);
    expect(getFirstPaneId).toHaveBeenCalledWith("garden-dashboard:_garden-history");
    expect(tmux).toHaveBeenCalledWith("respawn-pane", "-k", "-t", "%5", "sh", "-c", "history-command");
    // The opening ask moved into the pane; the border copy an older build set is dropped.
    expect(setPaneVar).toHaveBeenCalledWith("%5", "garden_task", "");
  });

  it("respawnAlertsPane targets the hidden _garden-alerts window when not active", () => {
    respawnAlertsPane(baseState);
    expect(getFirstPaneId).toHaveBeenCalledWith("garden-dashboard:_garden-alerts");
    expect(tmux).toHaveBeenCalledWith("respawn-pane", "-k", "-t", "%5", "sh", "-c", "alerts-command");
    expect(disablePaneInput).toHaveBeenCalledWith("%5");
  });

  it("respawn helpers no-op when the hidden window does not exist", () => {
    vi.mocked(getFirstPaneId).mockImplementationOnce(() => { throw new Error("no window"); });
    respawnAlertsPane(baseState);
    expect(tmux).not.toHaveBeenCalled();
  });
});

describe("createGardenGrowhouseWindow", () => {
  it("creates window and sends init command", () => {
    createGardenGrowhouseWindow("garden-runner");
    expect(newDashboardWindow).toHaveBeenCalledWith("_garden-growhouse");
    expect(tmux).toHaveBeenCalledWith(
      "send-keys", "-t", "%5",
      expect.stringContaining("source"),
      "Enter",
    );
  });

  it("sets pane label to growhouse", () => {
    createGardenGrowhouseWindow("garden-runner");
    expect(setPaneLabel).toHaveBeenCalledWith("%5", "growhouse");
  });
});

describe("createGardenRootWindow", () => {
  it("creates window with root label", () => {
    createGardenRootWindow();
    expect(newDashboardWindow).toHaveBeenCalledWith("_garden-root");
    expect(setPaneLabel).toHaveBeenCalledWith("%5", "root");
  });
});

describe("buildWorktreeBootstrapScript", () => {
  it("branches worktree off origin/<base>, not main checkout HEAD", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // Must branch off what origin reports rather than the main checkout, so a
    // stale checkout never infects workers — and off the resolved SHA rather
    // than refs/remotes/origin/$BASE, which a worker sandbox can rewrite to
    // choose the code whose package scripts the install then runs.
    expect(script).toContain("BASE=main");
    expect(script).toMatch(/worktree add -b bold-ash --end-of-options \/wt\/myproject\/bold-ash "\$BASE_SHA"/);
    expect(script).not.toMatch(/worktree add .*"refs\/remotes\/origin/);
    // No upstream: tracking origin/<base> refuses a worker's bare `git push`
    // with git's hint to push HEAD to the base branch.
    expect(script).not.toContain("--set-upstream-to");
  });

  // A replace ref a worker writes for origin's tip would otherwise have the
  // worktree add check out, and npm install run the scripts of, its own tree.
  it("runs every git command with replace refs ignored", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const script = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    )![1] as string;
    const exportAt = script.indexOf("export GIT_NO_REPLACE_OBJECTS=1\n");
    expect(exportAt).toBeGreaterThan(0);
    expect(exportAt).toBeLessThan(script.indexOf("git -C"));
  });

  it("refuses to build from a base commit it does not have, before either consumer", () => {
    // Two readings must abort rather than continue: origin not answering (empty
    // BASE_SHA), and a commit origin named that the object store lacks. Without
    // the abort the bare git failures land in the generic ERR trap, which names
    // no cause — and the pre-change code silently fell back to whatever
    // refs/remotes/origin/$BASE said, the value being distrusted. The contract
    // is positional: both checks sit between the read and both consumers.
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const script = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    )![1] as string;

    const read = script.indexOf("BASE_SHA=$(git");
    const emptyAbort = script.indexOf('if [ -z "$BASE_SHA" ]');
    const missingAbort = script.indexOf('if ! git -C /repo/myproject cat-file -e "$BASE_SHA^{commit}"');
    const ffMerge = script.indexOf('merge --ff-only --end-of-options "$BASE_SHA"');
    const worktreeAdd = script.indexOf('worktree add -b bold-ash');
    for (const [label, at] of Object.entries({ read, emptyAbort, missingAbort, ffMerge, worktreeAdd })) {
      expect(at, label).toBeGreaterThan(-1);
    }
    expect(emptyAbort).toBeGreaterThan(read);
    expect(missingAbort).toBeGreaterThan(emptyAbort);
    expect(ffMerge).toBeGreaterThan(missingAbort);
    expect(worktreeAdd).toBeGreaterThan(missingAbort);
    // The operator gets a reason, not just a dead pane.
    expect(script).toContain("abort_base()");
    expect(script).toContain("dashboard _bootstrap-fail myproject bold-ash");
  });

  it("names every base ref in full, after --end-of-options", () => {
    // The script runs unsandboxed before the agent starts, and the fallback
    // path reassigns $BASE from origin's own report, a name garden never
    // validated. A bare "$BASE" would also match a same-named tag, and an
    // abbreviated origin/$BASE resolves through local tags and branches first.
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const script = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    )![1] as string;
    const fetches = script.split("\n").filter(line => /git -C \S+ fetch /.test(line));
    const fromOrigin = fetches.filter(line => line.includes(" origin "));
    expect(fromOrigin).toHaveLength(3); // the two base fetches, plus the catch-up for a tip origin named
    for (const line of fromOrigin) expect(line).toContain('fetch --end-of-options origin "refs/heads/$BASE"');
    // The off-base refresh fetches locally, and only the SHA origin reported.
    expect(fetches.filter(line => !line.includes(" origin "))).toEqual([
      expect.stringContaining('fetch -q --end-of-options . "$BASE_SHA:refs/heads/$BASE"'),
    ]);
    expect(script).toContain('ls-remote --exit-code --heads --end-of-options origin "refs/heads/$BASE"');
    expect(script).toContain('ls-remote --exit-code --heads --end-of-options origin "refs/heads/$DEFAULT_BRANCH"');
    expect(script).toContain('ls-remote --end-of-options origin "refs/heads/$BASE"');
    // The checkout is advanced to the commit origin reported, like the worktree.
    expect(script).toContain('merge --ff-only --end-of-options "$BASE_SHA"');
  });

  it("defaults to branching off origin/main when baseBranch is omitted", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toContain("BASE=main");
    expect(script).toMatch(/worktree add .* "\$BASE_SHA"/);
  });

  it("calls _bootstrap-alert and does not swallow fetch/merge errors", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "develop",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // Fetch and merge output must not be discarded via 2>/dev/null any more.
    expect(script).not.toMatch(/git -C .* fetch .* 2>\/dev\/null \|\| true/);
    expect(script).not.toMatch(/git -C .* merge --ff-only .* 2>\/dev\/null \|\| true/);
    // On failure, the bootstrap shells out to the internal alert command.
    // $BASE is initialized to the requested base; the alert receives its
    // runtime value (rewritten when the missing-base fallback fires).
    expect(script).toContain("BASE=develop");
    expect(script).toContain('dashboard _bootstrap-alert myproject "$BASE"');
  });

  it("writes Claude hooks to garden's settings file and launches with it, leaving the repo's settings files alone", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const settingsFile = claudeSettingsPath("/wt/myproject/bold-ash");
    const settingsWrite = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => String(c[0]).startsWith(`${settingsFile}.`),
    );
    const hooks = JSON.parse(String(settingsWrite![1])).hooks;
    expect(hooks.SessionStart).toBeDefined();
    const bash = hooks.PreToolUse.find((h: { matcher: string }) => h.matcher === "Bash");
    expect(bash.hooks[0].command).toContain(editsUnwatchedMarkerPath("/wt/myproject/bold-ash"));
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toContain(`--settings ${settingsFile}`);
    expect(script).not.toContain("/.claude/settings.json");
    expect(script).not.toContain("/.claude/settings.local.json");
  });

  it("installs the status-line script that the fresh worker settings reference, outside the worktree", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const writes = vi.mocked(fs.writeFileSync).mock.calls;
    const settings = writes.find(c => String(c[0]).startsWith(`${claudeSettingsPath("/wt/myproject/bold-ash")}.`));
    expect(JSON.parse(String(settings![1])).statusLine.command).toContain(STATUS_LINE_SCRIPT_PATH);
    const scriptCall = writes.find(c => String(c[0]).startsWith(`${STATUS_LINE_SCRIPT_PATH}.`));
    expect(String(scriptCall![1])).toContain("remaining_percentage");
    const script = writes.find(c => String(c[0]).includes("bootstrap-myproject"))![1] as string;
    expect(script).not.toContain("statusline.mjs");
  });

  it("inlines the bundled `done` skill at .claude/skills/done/SKILL.md so new workers can invoke it without a refresh round-trip", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toContain("mkdir -p /wt/myproject/bold-ash/.claude/skills/done");
    expect(script).toContain("/.claude/skills/done/SKILL.md");
    expect(script).toContain("name: done");
  });

  it("inlines the bundled `blocked` skill so a worker's first turn can already reach the third exit", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toContain("mkdir -p /wt/myproject/bold-ash/.claude/skills/blocked");
    expect(script).toContain("/.claude/skills/blocked/SKILL.md");
    expect(script).toContain("name: blocked");
  });

  it("also inlines the bundled `handoff` skill so new workers can invoke it without a refresh round-trip", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toContain("mkdir -p /wt/myproject/bold-ash/.claude/skills/handoff");
    expect(script).toContain("/.claude/skills/handoff/SKILL.md");
    expect(script).toContain("name: handoff");
  });

  it("launches claude with --rc so worker surfaces in Claude app remote sessions", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    expect(call![1] as string).toContain("claude --rc --permission-mode auto --session-id session-123");
  });

  // The launch env and the sandbox egress allowlist must name the SAME backend.
  // A worker whose build member named a provider the project does not use would
  // otherwise launch at that endpoint with only the project's host allowlisted.
  it("allowlists the per-worker provider's inference host in the sandbox, not the project's", async () => {
    process.argv[1] = "/usr/local/bin/garden";
    const { tryResolveProvider, tryGetProject } = await import("../src/config.js");
    vi.mocked(tryGetProject).mockReturnValue({
      name: "myproject", path: "/repo/myproject", provider: "deepseek",
    } as ReturnType<typeof tryGetProject>);
    vi.mocked(tryResolveProvider).mockImplementation((p: { provider?: string }) =>
      p?.provider
        ? {
            name: p.provider, label: p.provider,
            baseUrl: `https://api.${p.provider}.com/anthropic`,
            authTokenEnv: "TOKEN_ENV",
          }
        : null);
    try {
      buildWorktreeBootstrapScript(
        "myproject", "/repo/myproject", "bold-ash", "bold-ash",
        "session-123", "/wt/myproject/bold-ash", "main", { provider: "othervendor" },
      );
      const call = vi.mocked(fs.writeFileSync).mock.calls.find(
        c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
      );
      const script = call![1] as string;
      expect(script).toContain("api.othervendor.com");
      expect(script).not.toContain("api.deepseek.com");
    } finally {
      vi.mocked(tryResolveProvider).mockReturnValue(null);
      vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject" } as ReturnType<typeof tryGetProject>);
    }
  });

  it("uses origin/<base> for the worktree branch when baseBranch has a slash in the name", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "release/2026-04",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // $BASE is initialized as a shell variable so the missing-base fallback
    // can rewrite it mid-script; the tip is resolved from "$BASE" after that
    // rewrite (e.g. release/2026-04 → main), so the worktree follows it.
    expect(script).toContain("BASE=release/2026-04");
    expect(script).toContain('ls-remote --end-of-options origin "refs/heads/$BASE"');
    expect(script).toMatch(/worktree add .* "\$BASE_SHA"/);
  });

  it("exports worker identity env vars so `garden whoami` and `garden logs -w $GARDEN_WORKER` work inside the worker shell", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "develop",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toContain("export GARDEN_PROJECT=myproject");
    expect(script).toContain("export GARDEN_WORKER=bold-ash");
    expect(script).toContain("export GARDEN_BRANCH=bold-ash");
    // BASE is a shell variable initialized to the requested base; it may
    // be rewritten by the missing-base fallback before/while Claude runs.
    expect(script).toContain("BASE=develop");
    expect(script).toContain('export GARDEN_BASE_BRANCH="$BASE"');
  });

  // Regression: wolf's main accidentally absorbed a committed .garden-done on
  // 2026-05-06. Every new wolf worker inherited it via `git worktree add`,
  // tripped terminal `done` from the file's mere presence in the first Stop
  // hook, and silently suppressed post-merge auto-continue across multiple
  // merge cycles. The bootstrap must defuse a tracked sentinel before the
  // first Stop hook fires, using skip-worktree so `git status` stays clean
  // and `git checkout HEAD -- .garden-done` cannot resurrect it.
  it("neutralizes a .garden-done sentinel tracked in HEAD of the base branch", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // Detection: list HEAD for the path; grep distinguishes "tracked" from
    // empty output. The neutralization runs only when the file is tracked.
    expect(script).toMatch(/git -C \/wt\/myproject\/bold-ash ls-tree HEAD \.garden-done/);
    // skip-worktree keeps `git status` clean and breaks path-scoped checkout
    // from HEAD (the specific failure mode swift-trim-knoll hit).
    expect(script).toContain("update-index --skip-worktree .garden-done");
    expect(script).toContain("rm -f /wt/myproject/bold-ash/.garden-done");
  });

  // The done skill description points workers at info/exclude as the
  // why-shouldn't-I-`git add`-it answer. The bootstrap must wire that
  // promise into the actual exclude file or the skill text is a lie.
  it("appends .garden-done to the common info/exclude alongside the dir patterns", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    expect(script).toMatch(/for pattern in .claude\/ .garden-hooks\/ .garden\/ .garden-done .garden-awaiting-input; do/);
  });

  // The poll-trigger hooksPath must be worktree-scoped, never a plain --local
  // write (which leaks into the shared .git/config and makes the operator's
  // main checkout run this sandbox-writable hook unsandboxed).
  it("scopes the poll-trigger hooksPath to the worktree, not the shared config", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    const script = call![1] as string;
    expect(script).toContain("config extensions.worktreeConfig true");
    expect(script).toContain("config --worktree core.hooksPath");
    // The shell migration var must survive as shell (not JS-interpolated away).
    expect(script).toContain("$_gh_leaked");
    // The leak-prone form must be gone.
    expect(script).not.toMatch(/config --local core\.hooksPath \S*\.garden-hooks/);
  });

  // Regression: lex 2026-05-12 — operator merged a PR and deleted the branch
  // on origin while the main checkout was still parked on that branch. The
  // existing local refs/remotes/origin/<base> ref let branchExistsOnOrigin
  // pass at hotkey time; bootstrap then exited 1, the right-slot pane died,
  // and every subsequent park/swap returned "active pane missing or dead"
  // until garden was rebuilt. The fix: detect the missing-base case in the
  // bootstrap script and either fall back to origin's default branch or
  // keep the pane alive (exec $SHELL) so the dashboard layout never loses
  // its right-slot pane.
  it("falls back to origin's default branch when the requested base is missing on origin", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "fix/sophia-errors",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // The fallback resolves origin's default via ls-remote --symref HEAD,
    // notifies the dashboard so the registry entry's baseBranch updates,
    // and prunes the stale local remote ref so future workers don't trip
    // on the same dead branch.
    expect(script).toContain("ls-remote --symref origin HEAD");
    expect(script).toContain('dashboard _bootstrap-rebase myproject bold-ash "$DEFAULT_BRANCH"');
    expect(script).toContain('update-ref -d "refs/remotes/origin/$ORIG_BASE"');
    // After the fallback rewrites $BASE, the script must re-fetch under the
    // new base — otherwise the worktree add would still race against the
    // pre-fallback ref.
    expect(script).toMatch(/Falling back to origin default/);
  });

  // Regression: 2026-08-13 GitHub outage — git auth degraded, so both fetch
  // and ls-remote failed with "Permission denied (publickey)" (exit 128).
  // The script treated ANY non-zero ls-remote exit as "branch gone from
  // origin" and aborted with "base main missing on origin and origin/HEAD
  // unresolved", sending the operator to fix a checkout that was healthy.
  // ls-remote --exit-code distinguishes the cases: exit 2 means origin
  // answered and the ref is absent; any other failure means origin was
  // unreachable and the base must not be second-guessed.
  it("falls back only on ls-remote exit 2 and reports other failures as origin unreachable", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // The missing-base fallback fires on exit 2 specifically, not on any
    // non-zero exit.
    expect(script).toContain('[ "$LS_RC" -eq 2 ]');
    expect(script).not.toMatch(/^\s*if \[ "\$LS_RC" -ne 0 \]/m);
    // Every other non-zero exit (auth failure, outage, DNS) aborts with a
    // message naming the real condition and remedy — never the misleading
    // "missing on origin" advice.
    expect(script).toMatch(/could not reach origin to verify base/);
    expect(script).toContain(
      'dashboard _bootstrap-fail myproject bold-ash "could not reach origin',
    );
    // The unreachable abort keeps the right-slot pane alive like the other
    // abort paths.
    expect(script).toMatch(/elif \[ "\$LS_RC" -ne 0 \]; then[\s\S]*?exec \$SHELL/);
  });

  it("traps unhandled errors with exec \\$SHELL so a failure outside the missing-base path still keeps the right-slot pane alive", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // The ERR trap catches set-e exits anywhere (e.g. `git worktree add`
    // colliding on directory) and execs $SHELL — without it, those paths
    // also tmux-close the right slot.
    expect(script).toContain("trap '_rc=$?;");
    expect(script).toMatch(/Bootstrap aborted unexpectedly/);
    expect(script).toContain("exec $SHELL");
  });

  it("keeps the pane alive (exec \\$SHELL) when bootstrap cannot resolve a usable base", () => {
    process.argv[1] = "/usr/local/bin/garden";
    buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "fix/sophia-errors",
    );
    const call = vi.mocked(fs.writeFileSync).mock.calls.find(
      c => typeof c[0] === "string" && c[0].includes("bootstrap-myproject"),
    );
    expect(call).toBeDefined();
    const script = call![1] as string;
    // Removing the registry entry (via _bootstrap-fail) prevents the orphan
    // (agentStatus="exited" + no worktree) that the ghost sweep can't drop.
    expect(script).toContain('dashboard _bootstrap-fail myproject bold-ash');
    // exec $SHELL keeps the right-slot pane alive — exit 1 would let tmux
    // close it, leaving state.activePaneId stale and wedging park/swap.
    expect(script).toContain("exec $SHELL");
    expect(script).not.toMatch(/^\s*exit 1\s*$/m);
  });
});

describe("buildWorktreeResumeCommand", () => {
  it("prefixes claude with worker identity exports so the interactive shell inherits them after claude exits", () => {
    process.argv[1] = "/usr/local/bin/garden";
    const cmd = buildWorktreeResumeCommand(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "develop",
    );
    expect(cmd).toContain("GARDEN_PROJECT=myproject");
    expect(cmd).toContain("GARDEN_WORKER=bold-ash");
    expect(cmd).toContain("GARDEN_BRANCH=bold-ash");
    expect(cmd).toContain("GARDEN_BASE_BRANCH=develop");
    expect(cmd).toContain("--resume session-123");
  });

  it("includes --rc so resumed worker surfaces in Claude app remote sessions", () => {
    process.argv[1] = "/usr/local/bin/garden";
    const cmd = buildWorktreeResumeCommand(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "main",
    );
    expect(cmd).toContain("--rc");
  });

  it("defaults GARDEN_BASE_BRANCH to main when baseBranch is omitted", () => {
    process.argv[1] = "/usr/local/bin/garden";
    const cmd = buildWorktreeResumeCommand(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash", "session-123",
    );
    expect(cmd).toContain("GARDEN_BASE_BRANCH=main");
  });
});

describe("writeGrowhouseInitScript", () => {
  async function generateScript(): Promise<string> {
    vi.mocked(fs.writeFileSync).mockClear();
    const { writeGrowhouseInitScript } = await import("../src/dashboard/create.js");
    writeGrowhouseInitScript("node /opt/garden/cli.js");
    const write = vi.mocked(fs.writeFileSync).mock.calls
      .map(c => String(c[1]))
      .find(content => content.includes("Garden growhouse init"));
    if (!write) throw new Error("growhouse init script was not written");
    return write;
  }

  it("shadows garden subcommands that collide with real PATH binaries so the pane is never hijacked", async () => {
    const script = await generateScript();
    // /usr/bin/login is interactive and would hijack the pane; whoami/reset
    // also shadow real binaries that pre-empt the not-found handler.
    expect(script).toContain('login()  { node /opt/garden/cli.js login "$@"; }');
    expect(script).toContain('whoami() { node /opt/garden/cli.js whoami "$@"; }');
    expect(script).toContain('reset()  { node /opt/garden/cli.js reset "$@"; }');
  });

  it("still routes unknown words to garden via the not-found handler", async () => {
    const script = await generateScript();
    expect(script).toContain("command_not_found_handler()");
    expect(script).toContain("command_not_found_handle()");
    expect(script).toContain('node /opt/garden/cli.js "$@"');
  });
});

describe("writeDiaryViewScript (via createGardenDiaryWindow)", () => {
  async function generateScript(): Promise<string> {
    vi.mocked(fs.writeFileSync).mockClear();
    const { createGardenDiaryWindow } = await import("../src/dashboard/create.js");
    createGardenDiaryWindow("node /opt/garden/cli.js");
    const write = vi.mocked(fs.writeFileSync).mock.calls
      .map(c => String(c[1]))
      .find(content => content.includes("Garden diary view"));
    if (!write) throw new Error("diary view script was not written");
    return write;
  }

  it("launches nano/pico with -b so long diary lines wrap to the pane width", async () => {
    const script = await generateScript();
    // Shell mirror of editorIsNano: take the first $EDITOR token, reduce to its
    // basename, and only nano/pico get -b (word wrap). Others run with no flag.
    expect(script).toContain('bin="${ed%% *}"');
    expect(script).toContain('bin="${bin##*/}"');
    expect(script).toContain('nano|pico) wrap="-b" ;;');
  });

  it("keeps $ed and $wrap unquoted (word-split) but quotes the diary path", async () => {
    const script = await generateScript();
    // $ed must split so "code -w" becomes command+args; an empty $wrap must
    // collapse to nothing rather than pass an empty argument; "$f" stays quoted
    // so a diary path with spaces is one argument.
    expect(script).toContain('$ed $wrap "$f"');
  });
});

// The worker-env half of the shared-store resolution rule (board DELEGATION.md
// Decision 15): BEADS_DIR follows resolveBeadsDir, so a configured beadsDir
// points the worker's bd verbs at the same store the intake pass reads.
describe("beadsEnvExports", () => {
  it("is empty for projects without beadIntake", () => {
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject" });
    expect(beadsEnvExports("myproject", "swift-oak")).toBe("");
  });

  it("exports the checkout's own .beads by default", () => {
    vi.mocked(tryGetProject).mockReturnValue({ path: "/repo/myproject", beadIntake: true });
    const exports = beadsEnvExports("myproject", "swift-oak");
    expect(exports).toContain("BEADS_ACTOR=swift-oak");
    expect(exports).toContain("BEADS_DIR=/repo/myproject/.beads");
  });

  it("exports the configured shared store when beadsDir is set", () => {
    vi.mocked(tryGetProject).mockReturnValue({
      path: "/repo/myproject", beadIntake: true, beadsDir: "/board/.beads",
    });
    const exports = beadsEnvExports("myproject", "swift-oak");
    expect(exports).toContain("BEADS_DIR=/board/.beads");
    expect(exports).not.toContain("/repo/myproject/.beads");
  });
});

describe("launch inputs live in the control tree", () => {
  // Each is run, sourced or read as instructions by an unsandboxed process; in
  // the sessions dir a sandboxed worker could rewrite one before it was used.
  const writtenTo = (file: string) => vi.mocked(fs.writeFileSync).mock.calls.find(c => String(c[0]).startsWith(`${file}.`));

  beforeEach(() => {
    process.argv[1] = "/usr/local/bin/garden";
  });

  it("writes the worker bootstrap script there, with the worker's own context file", () => {
    const scriptFile = buildWorktreeBootstrapScript(
      "myproject", "/repo/myproject", "bold-ash", "bold-ash",
      "session-123", "/wt/myproject/bold-ash", "main",
    );
    expect(scriptFile.startsWith(`${CONTROL_SCRIPTS_DIR}/`)).toBe(true);
    const context = contextFilePath("/wt/myproject/bold-ash");
    expect(writtenTo(context)).toBeDefined();
    expect(String(writtenTo(scriptFile)![1])).toContain(`--append-system-prompt-file ${context}`);
  });

  it("points a resumed or respawned worker, and a checkout's agent, at their context files", () => {
    const wt = "/worktrees/myproject/bold-ash";
    expect(buildWorktreeResumeCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s", "main"))
      .toContain(`--append-system-prompt-file ${contextFilePath(wt)}`);
    expect(buildWorktreeWorkerCommand("myproject", "/repo/myproject", "bold-ash", "bold-ash", "s", "main"))
      .toContain(`--append-system-prompt-file ${contextFilePath(wt)}`);
    expect(writtenTo(contextFilePath(wt))).toBeDefined();
    expect(buildWorkerCommand("myproject", "/repo/myproject", "s"))
      .toContain(`--append-system-prompt-file ${contextFilePath("/repo/myproject")}`);
    expect(writtenTo(contextFilePath("/repo/myproject"))).toBeDefined();
  });

  it("writes the logs, diary and growhouse pane scripts there", async () => {
    const { createGardenDiaryWindow } = await import("../src/dashboard/create.js");
    createLogsWindow();
    createGardenDiaryWindow("node /opt/garden/cli.js");
    createGardenGrowhouseWindow("node /opt/garden/cli.js");
    for (const name of ["logs-view.sh", "diary-view.sh", "growhouse-init.zsh"]) {
      expect(writtenTo(path.join(CONTROL_SCRIPTS_DIR, name)), name).toBeDefined();
    }
    expect(tmux).toHaveBeenCalledWith(
      "send-keys", "-t", "%5", expect.stringContaining(`source ${path.join(CONTROL_SCRIPTS_DIR, "growhouse-init.zsh")}`), "Enter",
    );
  });
});
