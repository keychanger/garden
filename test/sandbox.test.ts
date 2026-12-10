import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { describe, it, expect, vi } from "vitest";
import { buildSandboxConfig, liveTmuxSocketDir } from "../src/dashboard/sandbox.js";

describe("buildSandboxConfig", () => {
  it("enables sandbox with auto-allow for bash", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.enabled).toBe(true);
    expect(cfg.autoAllowBashIfSandboxed).toBe(true);
  });

  it("includes the worktree path and standard subprocess cache paths in allowWrite", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.filesystem.allowWrite).toContain("/wt/alpha");
    expect(cfg.filesystem.allowWrite).toContain("~/.npm");
    expect(cfg.filesystem.allowWrite).toContain("/tmp");
  });

  it("grants the canonical OS temporary directory, including symlinked macOS paths", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-temp-test-"));
    const target = path.join(root, "temp");
    const alias = path.join(root, "alias");
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias);
    const spy = vi.spyOn(os, "tmpdir").mockReturnValue(alias);
    try {
      const cfg = buildSandboxConfig({ worktreePath: "/wt", project: { path: "/repo" }, remoteHost: null });
      expect(cfg.filesystem.allowWrite).toContain(fs.realpathSync(target));
      expect(cfg.filesystem.allowWrite).toContain(fs.realpathSync("/tmp"));
    } finally {
      spy.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("denies writes to every worktree's admin pointers and config in the project's git dir", () => {
    // The sandbox can write the shared git dir, which holds every sibling
    // worktree's admin entry; garden's own unsandboxed git trusts those files.
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "garden-sandbox-git-"));
    try {
      execFileSync("git", ["init", "-q", repo]);
      const cfg = buildSandboxConfig({ worktreePath: "/wt", project: { path: repo }, remoteHost: null });
      const worktrees = path.join(fs.realpathSync(repo), ".git", "worktrees");
      expect(cfg.filesystem.denyWrite).toEqual([
        path.join(worktrees, "*", "config.worktree"),
        path.join(worktrees, "*", "commondir"),
        path.join(worktrees, "*", "gitdir"),
        liveTmuxSocketDir(),
      ]);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it("denies no git-dir writes when the project path is not a git repository", () => {
    const cfg = buildSandboxConfig({ worktreePath: "/wt", project: { path: "/repo" }, remoteHost: null });
    expect(cfg.filesystem.denyWrite).toEqual([liveTmuxSocketDir()]);
  });

  it("denies writes to the live tmux server's socket directory under the writable /tmp", () => {
    // A worker can write /tmp, so without this it could delete the dashboard's
    // socket or move it somewhere it may connect.
    vi.stubEnv("TMUX", "");
    vi.stubEnv("TMUX_TMPDIR", "");
    try {
      const cfg = buildSandboxConfig({ worktreePath: "/wt", project: { path: "/repo" }, remoteHost: null });
      const dir = path.join(fs.realpathSync("/tmp"), `tmux-${os.userInfo().uid}`);
      expect(cfg.filesystem.denyWrite).toContain(dir);
      expect(cfg.filesystem.allowWrite).toContain(fs.realpathSync("/tmp"));
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("follows TMUX_TMPDIR and names the socket directory by its resolved path", () => {
    // Seatbelt matches resolved paths, so a symlinked TMUX_TMPDIR (like
    // macOS's /tmp -> /private/tmp) must be denied under its target.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-tmux-tmpdir-"));
    const target = path.join(root, "target");
    const alias = path.join(root, "alias");
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias);
    vi.stubEnv("TMUX", "");
    vi.stubEnv("TMUX_TMPDIR", alias);
    try {
      const cfg = buildSandboxConfig({ worktreePath: "/wt", project: { path: "/repo" }, remoteHost: null });
      expect(cfg.filesystem.denyWrite).toEqual([
        path.join(fs.realpathSync(target), `tmux-${os.userInfo().uid}`),
      ]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("protects the inherited tmux socket directory even when TMUX_TMPDIR names another server", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "garden-inherited-tmux-"));
    const target = path.join(root, "server,with-comma");
    const alias = path.join(root, "alias");
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias);
    vi.stubEnv("TMUX", `${alias}/default,1234,0`);
    vi.stubEnv("TMUX_TMPDIR", root);
    try {
      const cfg = buildSandboxConfig({ worktreePath: "/wt", project: { path: "/repo" }, remoteHost: null });
      expect(cfg.filesystem.denyWrite).toEqual([fs.realpathSync(target)]);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("enables local test servers only for projects that opt in", () => {
    for (const value of [undefined, false, true]) {
      const cfg = buildSandboxConfig({
        worktreePath: "/wt", project: { path: "/repo", sandboxAllowLocalBinding: value }, remoteHost: null,
      });
      expect(cfg.network.allowLocalBinding).toBe(value === true);
      expect(cfg.enabled).toBe(true);
      expect(cfg.network.allowedDomains).not.toContain("*");
    }
  });

  // The convert path's primary DX is `/grow N` typed inside a worker pane,
  // which runs `garden workers grow $GARDEN_WORKER ...`. That CLI mutates
  // the registry at ~/.garden/sessions/dashboard.registry.json via the
  // withFileLock + atomicWriteFile pattern (lock file + temp staging file
  // in the same directory). Without the sessions dir in allowWrite, every
  // convert invocation hits an EPERM and requires a sandbox-bypass
  // approval — friction the slash skill UX cannot afford.
  it("allows writes to ~/.garden/sessions so the convert CLI works without bypass", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.filesystem.allowWrite).toContain("~/.garden/sessions");
  });

  // Bead-intake projects: the worker's bd calls take a write lock inside the
  // resolved store, so the grant must follow the same resolveBeadsDir rule
  // as BEADS_DIR injection — the checkout's own .beads by default, a
  // configured shared store (beadsDir) otherwise.
  it("grants write access to the resolved beads store on beadIntake projects", () => {
    const own = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", beadIntake: true },
      remoteHost: null,
    });
    expect(own.filesystem.allowWrite).toContain("/repo/.beads");

    const shared = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", beadIntake: true, beadsDir: "/board/.beads" },
      remoteHost: null,
    });
    expect(shared.filesystem.allowWrite).toContain("/board/.beads");
    expect(shared.filesystem.allowWrite).not.toContain("/repo/.beads");
  });

  // A hand-edited config.yml must not widen the sandbox through beadsDir: the
  // store is re-checked like sandboxWriteRoots at every settings write,
  // headless launches included.
  it("refuses a too-broad configured beads store on a beadIntake project", () => {
    expect(() => buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", beadIntake: true, beadsDir: process.env.HOME! },
      remoteHost: null,
    })).toThrow(/beadsDir: .*contains the home directory/);
    expect(() => buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", beadIntake: true, beadsDir: "/Users" },
      remoteHost: null,
    })).toThrow(/top-level directory/);
    // Without intake the store is never granted, so there is nothing to refuse.
    const off = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", beadsDir: process.env.HOME! },
      remoteHost: null,
    });
    expect(off.filesystem.allowWrite).not.toContain(process.env.HOME);
  });

  it("grants no extra write roots unless the project configures them", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.filesystem.allowWrite.some((p) => p.includes("gcloud"))).toBe(false);
  });

  it("adds configured sandboxWriteRoots alongside the defaults and project roots", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: {
        path: "/repo",
        beadIntake: true,
        sandboxWriteRoots: ["~/.config/gcloud", "/opt/creds/shared/", "/opt/creds/shared"],
      },
      remoteHost: null,
    });
    const allowWrite = cfg.filesystem.allowWrite;
    expect(allowWrite).toEqual(expect.arrayContaining([
      "~/.npm", "~/.cache", "~/.garden/sessions", "/tmp", "/wt/alpha", "/repo/.beads",
      path.join(fs.realpathSync(process.env.HOME!), ".config", "gcloud"), "/opt/creds/shared",
    ]));
    expect(allowWrite.filter((p) => p === "/opt/creds/shared")).toHaveLength(1);
  });

  // A hand-edited config.yml must not widen the sandbox past what the CLI
  // accepts: the launch refuses rather than granting the home directory.
  it("refuses a configured root that is too broad", () => {
    expect(() => buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", sandboxWriteRoots: ["~"] },
      remoteHost: null,
    })).toThrow(/contains the home directory/);
  });

  it("includes Anthropic, github, and npm in default domains", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.network.allowedDomains).toContain("api.anthropic.com");
    expect(cfg.network.allowedDomains).toContain("github.com");
    expect(cfg.network.allowedDomains).toContain("registry.npmjs.org");
  });

  it("adds the git remote host when provided", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: "gitlab.example.com",
    });
    expect(cfg.network.allowedDomains).toContain("gitlab.example.com");
  });

  it("extends allowed domains with per-project sandboxDomains", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", sandboxDomains: ["private.example.com", "cdn.example.com"] },
      remoteHost: null,
    });
    expect(cfg.network.allowedDomains).toContain("private.example.com");
    expect(cfg.network.allowedDomains).toContain("cdn.example.com");
  });

  it("does not duplicate the remote host when it is already a default domain", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: "github.com",
    });
    const occurrences = cfg.network.allowedDomains.filter((d) => d === "github.com").length;
    expect(occurrences).toBe(1);
  });

  it("retains both the bare and wildcard forms for the same host (sandbox runtime matches both)", () => {
    // The defaults declare both `api.anthropic.com` and `*.anthropic.com`
    // intentionally — the bare form covers the load-bearing API host even
    // if the runtime sandbox's wildcard implementation is conservative.
    // A future cleanup that drops one form should be a deliberate spec
    // decision, not an accident; this test pins both.
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.network.allowedDomains).toContain("api.anthropic.com");
    expect(cfg.network.allowedDomains).toContain("*.anthropic.com");
    expect(cfg.network.allowedDomains).toContain("github.com");
    expect(cfg.network.allowedDomains).toContain("*.github.com");
  });

  it("dedupes per-project domains when they overlap with defaults", () => {
    // Operator types `api.anthropic.com` into sandboxDomains by mistake —
    // already a default; should not appear twice.
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", sandboxDomains: ["api.anthropic.com", "private.example.com"] },
      remoteHost: null,
    });
    const occurrences = cfg.network.allowedDomains.filter((d) => d === "api.anthropic.com").length;
    expect(occurrences).toBe(1);
    expect(cfg.network.allowedDomains).toContain("private.example.com");
  });

  it("dedupes overlapping allowWrite paths (worktree path passed twice)", () => {
    // The worktree path is added unconditionally; if the operator also
    // passed it explicitly (or a future config layer adds duplicates),
    // it shouldn't appear twice. Guards against accidental list bloat
    // that would obscure the actual write surface in audit output.
    const cfg = buildSandboxConfig({
      worktreePath: "/tmp",
      project: { path: "/repo" },
      remoteHost: null,
    });
    const occurrences = cfg.filesystem.allowWrite.filter((p) => p === "/tmp").length;
    expect(occurrences).toBe(1);
  });

  it("emits no credential read-deny by default (opt-in, must not change existing fleets)", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo" },
      remoteHost: null,
    });
    expect(cfg.credentials).toBeUndefined();
    expect(cfg.filesystem.denyRead).toBeUndefined();
  });

  it("denies read of operator credentials when sandboxDenyCredentials is set", () => {
    const cfg = buildSandboxConfig({
      worktreePath: "/wt/alpha",
      project: { path: "/repo", sandboxDenyCredentials: true },
      remoteHost: null,
    });
    // Purpose-built credentials guard, deny mode only (mask is ignored in repo
    // settings, so never emitted).
    expect(cfg.credentials?.files).toEqual(
      expect.arrayContaining([{ path: "~/.claude", mode: "deny" }, { path: "~/.ssh", mode: "deny" }]),
    );
    expect(cfg.credentials?.files.every((f) => f.mode === "deny")).toBe(true);
    // Plus the OS-level read-deny for the same paths.
    expect(cfg.filesystem.denyRead).toContain("~/.claude");
    expect(cfg.filesystem.denyRead).toContain("~/.ssh");
  });
});
