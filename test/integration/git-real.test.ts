import { describe, it, expect, beforeEach, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { useGitTmpHome } from "./helpers.js";

// Runs after each git command garden's helpers issue, so a test can land an
// edit in the window between a check and the command that acts on it.
const afterGit = vi.hoisted(() => ({ hook: undefined as undefined | ((args: readonly string[]) => void) }));
vi.mock("../../src/dashboard/git-exec.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../../src/dashboard/git-exec.js")>();
  return {
    ...actual,
    runGit: (...call: Parameters<typeof actual.runGit>) => {
      const out = actual.runGit(...call);
      afterGit.hook?.(call[1]);
      return out;
    },
  };
});

const env = useGitTmpHome();

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

let originPath: string;

beforeEach(() => {
  afterGit.hook = undefined;
  originPath = path.join(env.home, "origin.git");
  spawnSync("git", ["init", "--bare", "-b", "main", originPath], { stdio: "ignore" });
  git(env.repoPath, "remote", "add", "origin", originPath);
  git(env.repoPath, "push", "origin", "main");
});

describe("createWorktree (real git)", () => {
  it("creates a worktree at the requested path on a new branch", async () => {
    const { createWorktree, worktreeExists, currentBranch } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "alpha");
    createWorktree(env.repoPath, wt, "alpha-branch");
    expect(worktreeExists(wt)).toBe(true);
    expect(fs.existsSync(path.join(wt, "README.md"))).toBe(true);
    expect(currentBranch(wt)).toBe("alpha-branch");
  });

  it("createWorktree fails clearly when branch already exists", async () => {
    const { createWorktree } = await import("../../src/dashboard/git.js");
    git(env.repoPath, "branch", "preexisting");
    const wt = path.join(env.home, "wt", "dup");
    expect(() =>
      createWorktree(env.repoPath, wt, "preexisting"),
    ).toThrow();
  });
});

describe("removeWorktree (real git)", () => {
  it("removes the worktree from disk and prunes git state", async () => {
    const { createWorktree, removeWorktree, worktreeExists } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "ephemeral");
    createWorktree(env.repoPath, wt, "ephemeral-branch");
    expect(worktreeExists(wt)).toBe(true);
    removeWorktree(env.repoPath, wt);
    expect(worktreeExists(wt)).toBe(false);
    expect(fs.existsSync(wt)).toBe(false);
  });

  it("does not throw when the worktree path is already gone", async () => {
    const { removeWorktree } = await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "never-existed");
    expect(() => removeWorktree(env.repoPath, wt)).not.toThrow();
  });
});

describe("getDiffAgainstBase (real git)", () => {
  it("returns the diff for new commits ahead of origin/main", async () => {
    const { createWorktree, getDiffAgainstBase } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "diff");
    createWorktree(env.repoPath, wt, "diff-branch");
    fs.writeFileSync(path.join(wt, "added.txt"), "hello\n");
    git(wt, "add", "added.txt");
    git(wt, "commit", "-m", "add file");
    const diff = getDiffAgainstBase(wt, "main");
    expect(diff).toContain("added.txt");
    expect(diff).toContain("+hello");
  });

  it("returns empty string when no commits are ahead of origin/main", async () => {
    const { createWorktree, getDiffAgainstBase } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "nodiff");
    createWorktree(env.repoPath, wt, "nodiff-branch");
    expect(getDiffAgainstBase(wt, "main")).toBe("");
  });
});

describe("getDiffNumstat (real git)", () => {
  it("totals files, insertions, and deletions across a SHA range", async () => {
    const { createWorktree, getBranchHeadSha, getDiffNumstat } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "numstat");
    createWorktree(env.repoPath, wt, "numstat-branch");
    const from = getBranchHeadSha(wt)!;
    fs.writeFileSync(path.join(wt, "a.txt"), "l1\nl2\nl3\n");
    fs.writeFileSync(path.join(wt, "b.txt"), "x\n");
    git(wt, "add", "a.txt", "b.txt");
    git(wt, "commit", "-m", "two files");
    const to = getBranchHeadSha(wt)!;

    const stat = getDiffNumstat(wt, from, to);
    expect(stat.files).toBe(2);
    expect(stat.insertions).toBe(4); // 3 + 1
    expect(stat.deletions).toBe(0);
  });

  it("returns all-zero on a no-op range (a CLEAN review)", async () => {
    const { createWorktree, getBranchHeadSha, getDiffNumstat } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "numstat-clean");
    createWorktree(env.repoPath, wt, "numstat-clean-branch");
    const sha = getBranchHeadSha(wt)!;
    expect(getDiffNumstat(wt, sha, sha)).toEqual({ files: 0, insertions: 0, deletions: 0 });
  });

  it("returns all-zero on a git failure (unknown SHA)", async () => {
    const { createWorktree, getDiffNumstat } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "numstat-bad");
    createWorktree(env.repoPath, wt, "numstat-bad-branch");
    expect(getDiffNumstat(wt, "deadbeef", "cafebabe")).toEqual({
      files: 0, insertions: 0, deletions: 0,
    });
  });

  it("counts a binary file as one touched file with zero line deltas", async () => {
    const { createWorktree, getBranchHeadSha, getDiffNumstat } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "numstat-binary");
    createWorktree(env.repoPath, wt, "numstat-binary-branch");
    const from = getBranchHeadSha(wt)!;
    // A NUL byte makes git classify the file as binary, so `git diff --numstat`
    // emits "-\t-\t<path>" for it. The DiffNumstat contract counts it as a
    // touched file whose parseInt("-") -> NaN adds nothing to the line totals.
    fs.writeFileSync(path.join(wt, "blob.bin"), Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff]));
    git(wt, "add", "blob.bin");
    git(wt, "commit", "-m", "add a binary blob");
    const to = getBranchHeadSha(wt)!;

    const stat = getDiffNumstat(wt, from, to);
    expect(stat.files).toBe(1);
    expect(stat.insertions).toBe(0);
    expect(stat.deletions).toBe(0);
  });
});

describe("getBranchHeadSha (real git)", () => {
  it("returns the HEAD sha of the worktree", async () => {
    const { createWorktree, getBranchHeadSha } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "sha");
    createWorktree(env.repoPath, wt, "sha-branch");
    const sha = getBranchHeadSha(wt);
    expect(sha).toMatch(/^[0-9a-f]{40}$/);
  });

  it("returns null for a path that is not a git worktree", async () => {
    const { getBranchHeadSha } = await import("../../src/dashboard/git.js");
    expect(getBranchHeadSha(path.join(env.home, "not-a-repo"))).toBeNull();
  });
});

describe("rebaseBranch (real git)", () => {
  it("returns ok for a clean fast-forward rebase", async () => {
    const { createWorktree, rebaseBranch } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "ff");
    createWorktree(env.repoPath, wt, "ff-branch");
    fs.writeFileSync(path.join(env.repoPath, "main-only.txt"), "main\n");
    git(env.repoPath, "add", "main-only.txt");
    git(env.repoPath, "commit", "-m", "main advance");
    git(env.repoPath, "push", "origin", "main");
    git(wt, "fetch", "origin");
    const result = rebaseBranch(wt, "main");
    expect(result.kind).toBe("ok");
  });

  it("returns conflict when the rebase has a real conflict", async () => {
    const { createWorktree, rebaseBranch } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "conflict");
    createWorktree(env.repoPath, wt, "conflict-branch");
    fs.writeFileSync(path.join(wt, "shared.txt"), "branch\n");
    git(wt, "add", "shared.txt");
    git(wt, "commit", "-m", "branch change");
    fs.writeFileSync(path.join(env.repoPath, "shared.txt"), "main\n");
    git(env.repoPath, "add", "shared.txt");
    git(env.repoPath, "commit", "-m", "main change");
    git(env.repoPath, "push", "origin", "main");
    git(wt, "fetch", "origin");
    const result = rebaseBranch(wt, "main");
    expect(result.kind).toBe("conflict");
  });

  // A worker may legitimately merge another branch into its own while still
  // containing the current base tip. The branch can fast-forward onto the base,
  // but a plain `git rebase` would unnecessarily flatten that merge.
  it("skips the rebase when the branch merged a sibling on top of the base tip", async () => {
    const { createWorktree, rebaseBranch } =
      await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "sibling");
    fs.writeFileSync(path.join(env.repoPath, "sibling.txt"), "sibling\n");
    git(env.repoPath, "add", "sibling.txt");
    git(env.repoPath, "commit", "-m", "sibling work");
    git(env.repoPath, "checkout", "main");

    const wt = path.join(env.home, "wt", "merged");
    createWorktree(env.repoPath, wt, "merged-branch");
    fs.writeFileSync(path.join(wt, "worker.txt"), "worker\n");
    git(wt, "add", "worker.txt");
    git(wt, "commit", "-m", "worker work");
    git(wt, "merge", "--no-ff", "sibling", "-m", "merge sibling");
    git(wt, "fetch", "origin");
    const mergeSha = git(wt, "rev-parse", "HEAD");

    const result = rebaseBranch(wt, "main");

    expect(result.kind).toBe("up-to-date");
    // HEAD untouched: still the merge commit, still with the base tip reachable
    // as its first parent.
    expect(git(wt, "rev-parse", "HEAD")).toBe(mergeSha);
    expect(git(wt, "rev-list", "--merges", "origin/main..HEAD")).toBe(mergeSha);
  });

  it("preserves the merge commit when the base advanced and a rebase is required", async () => {
    const { createWorktree, rebaseBranch } =
      await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "sibling");
    fs.writeFileSync(path.join(env.repoPath, "sibling.txt"), "sibling\n");
    git(env.repoPath, "add", "sibling.txt");
    git(env.repoPath, "commit", "-m", "sibling work");
    git(env.repoPath, "checkout", "main");

    const wt = path.join(env.home, "wt", "merged-behind");
    createWorktree(env.repoPath, wt, "merged-behind-branch");
    fs.writeFileSync(path.join(wt, "worker.txt"), "worker\n");
    git(wt, "add", "worker.txt");
    git(wt, "commit", "-m", "worker work");
    git(wt, "merge", "--no-ff", "sibling", "-m", "merge sibling");

    // Base advances after the merge, so the branch genuinely has to be replayed.
    fs.writeFileSync(path.join(env.repoPath, "main-only.txt"), "main\n");
    git(env.repoPath, "add", "main-only.txt");
    git(env.repoPath, "commit", "-m", "main advance");
    git(env.repoPath, "push", "origin", "main");
    git(wt, "fetch", "origin");

    const result = rebaseBranch(wt, "main");

    expect(result.kind).toBe("ok");
    // The branch now sits on the advanced base...
    expect(git(wt, "rev-list", "--count", "HEAD..origin/main")).toBe("0");
    // ...and the merge survived the replay rather than being flattened away.
    expect(git(wt, "rev-list", "--merges", "origin/main..HEAD")).not.toBe("");
    expect(git(wt, "log", "--format=%s", "origin/main..HEAD")).toContain("merge sibling");
  });
});

describe("currentBranch (real git)", () => {
  it("returns the active branch name in the repo", async () => {
    const { currentBranch } = await import("../../src/dashboard/git.js");
    expect(currentBranch(env.repoPath)).toBe("main");
  });

  it("returns null when path is not a git checkout", async () => {
    const { currentBranch } = await import("../../src/dashboard/git.js");
    expect(currentBranch(path.join(env.home, "not-a-repo"))).toBeNull();
  });
});

describe("currentBranchFast (real git)", () => {
  it("reads the active branch straight from .git/HEAD", async () => {
    const { currentBranchFast } = await import("../../src/dashboard/git.js");
    expect(currentBranchFast(env.repoPath)).toBe("main");
  });

  it("follows the linked-worktree gitdir indirection (.git is a file)", async () => {
    const { createWorktree, currentBranchFast } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "fast");
    createWorktree(env.repoPath, wt, "fast-branch");
    // A linked worktree's .git is a "gitdir: <path>" pointer file, not a dir.
    expect(fs.statSync(path.join(wt, ".git")).isFile()).toBe(true);
    expect(currentBranchFast(wt)).toBe("fast-branch");
  });

  it("returns a slash-bearing branch name in full, matching the git fork", async () => {
    const { currentBranchFast, currentBranch } =
      await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "release/2.0");
    // HEAD is `ref: refs/heads/release/2.0`; the `.+` capture must keep the
    // slash rather than stop at the first path segment, so the displayed value
    // stays identical to `git rev-parse --abbrev-ref HEAD`.
    expect(currentBranchFast(env.repoPath)).toBe("release/2.0");
    expect(currentBranchFast(env.repoPath)).toBe(currentBranch(env.repoPath));
  });

  it("falls back to the git fork on a detached HEAD", async () => {
    const { currentBranchFast } = await import("../../src/dashboard/git.js");
    const sha = git(env.repoPath, "rev-parse", "HEAD");
    git(env.repoPath, "checkout", "--detach", sha);
    // No `ref:` line in HEAD, so the fast path defers to currentBranch. That
    // returns git rev-parse's literal "HEAD" for a detached head — the point is
    // the displayed value matches the fork, not that it's meaningful.
    expect(currentBranchFast(env.repoPath)).toBe("HEAD");
  });

  it("falls back to null when path is not a git checkout", async () => {
    const { currentBranchFast } = await import("../../src/dashboard/git.js");
    expect(currentBranchFast(path.join(env.home, "not-a-repo"))).toBeNull();
  });
});

describe("deleteBranch (real git)", () => {
  it("deletes a local branch", async () => {
    const { deleteBranch } = await import("../../src/dashboard/git.js");
    git(env.repoPath, "branch", "to-delete");
    expect(git(env.repoPath, "branch", "--list", "to-delete")).toContain("to-delete");
    deleteBranch(env.repoPath, "to-delete");
    expect(git(env.repoPath, "branch", "--list", "to-delete")).toBe("");
  });

  it("is a no-op for a missing branch", async () => {
    const { deleteBranch } = await import("../../src/dashboard/git.js");
    expect(() => deleteBranch(env.repoPath, "ghost")).not.toThrow();
  });
});

// Regression: wolf's main absorbed a committed `.garden-done` on 2026-05-06.
// newWorker now consults this helper to raise a dashboard alert at spawn
// time; the bootstrap script template runs the same git ls-tree check in
// bash to defang each new worktree. Cover both the affirmative and negative
// cases against a real repo so the detection stays honest across git
// version differences.
describe("gardenDoneTrackedInHead (real git)", () => {
  it("returns true when .garden-done is tracked in HEAD", async () => {
    const { gardenDoneTrackedInHead } = await import("../../src/dashboard/git.js");
    fs.writeFileSync(path.join(env.repoPath, ".garden-done"), "");
    git(env.repoPath, "add", ".garden-done");
    git(env.repoPath, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "accidental sentinel");
    expect(gardenDoneTrackedInHead(env.repoPath)).toBe(true);
  });

  it("returns false when .garden-done is not tracked", async () => {
    const { gardenDoneTrackedInHead } = await import("../../src/dashboard/git.js");
    expect(gardenDoneTrackedInHead(env.repoPath)).toBe(false);
  });

  it("returns false when an untracked .garden-done exists on disk", async () => {
    const { gardenDoneTrackedInHead } = await import("../../src/dashboard/git.js");
    // The helper checks HEAD, not the working tree — a worker that wrote
    // the sentinel via the `done` skill must NOT trip a fresh-project alert.
    fs.writeFileSync(path.join(env.repoPath, ".garden-done"), "");
    expect(gardenDoneTrackedInHead(env.repoPath)).toBe(false);
  });
});

// Regression: ⌥n on a local-only branch used to refuse the worker with a
// generic remediation hint. tryPublishBranch is the auto-publish gesture
// workers.ts now runs first — push the branch to origin so the worker can
// branch off it like any other base.
describe("tryPublishBranch (real git)", () => {
  it("publishes a local-only branch to origin and creates the remotes ref", async () => {
    const { tryPublishBranch, branchExistsOnOrigin } =
      await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "feature-local");
    expect(branchExistsOnOrigin(env.repoPath, "feature-local")).toBe(false);
    const result = tryPublishBranch(env.repoPath, "feature-local");
    expect(result).toEqual({ ok: true });
    // The push side-effects refs/remotes/origin/feature-local; downstream
    // checks (workers.ts, bootstrap, merge) all rely on that ref existing.
    expect(branchExistsOnOrigin(env.repoPath, "feature-local")).toBe(true);
  });

  it("returns ok when the branch is already up to date on origin", async () => {
    const { tryPublishBranch } = await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "already-pushed");
    git(env.repoPath, "push", "-u", "origin", "already-pushed");
    const result = tryPublishBranch(env.repoPath, "already-pushed");
    expect(result).toEqual({ ok: true });
  });

  it("returns error with captured stderr when origin remote is missing", async () => {
    const { tryPublishBranch } = await import("../../src/dashboard/git.js");
    git(env.repoPath, "remote", "remove", "origin");
    git(env.repoPath, "checkout", "-b", "orphan-branch");
    const result = tryPublishBranch(env.repoPath, "orphan-branch");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      // Don't pin the exact message — git wording differs across versions.
      // The presence of the branch name or "origin" in stderr is enough to
      // prove we captured something actionable.
      expect(result.error.length).toBeGreaterThan(0);
      expect(result.error.toLowerCase()).toMatch(/origin|remote/);
    }
  });
});

describe("listBranches (real git)", () => {
  it("de-dupes local + origin branches, strips origin/, drops HEAD, and caps", async () => {
    const { listBranches } = await import("../../src/dashboard/git.js");
    // origin already has main (beforeEach pushes it). feature-a lives both
    // locally and on origin (must collapse to one); local-only is local-only.
    git(env.repoPath, "checkout", "-b", "feature-a");
    fs.writeFileSync(path.join(env.repoPath, "a.txt"), "a");
    git(env.repoPath, "add", "a.txt");
    git(env.repoPath, "commit", "-m", "feature a");
    git(env.repoPath, "push", "origin", "feature-a");
    git(env.repoPath, "checkout", "-b", "local-only");
    git(env.repoPath, "fetch", "origin");
    git(env.repoPath, "remote", "set-head", "origin", "main"); // creates refs/remotes/origin/HEAD

    const branches = listBranches(env.repoPath);
    expect(new Set(branches)).toEqual(new Set(["main", "feature-a", "local-only"]));
    expect(branches.filter((b) => b === "feature-a")).toHaveLength(1); // de-duped local+origin
    expect(branches.some((b) => b.startsWith("origin/"))).toBe(false); // prefix stripped
    expect(branches).not.toContain("HEAD"); // origin/HEAD sentinel dropped
    expect(branches).not.toContain("origin");
    expect(listBranches(env.repoPath, 2)).toHaveLength(2); // cap honored
  });

  it("excludes worker-named branches from the list", async () => {
    const { listBranches } = await import("../../src/dashboard/git.js");
    // Worker branches (generated adjective-adjective-noun names) are never
    // sensible base/build targets — the pickers must not offer them. A
    // local-only one covers stale branches whose worker is long removed.
    git(env.repoPath, "checkout", "-b", "rich-wee-bay");
    fs.writeFileSync(path.join(env.repoPath, "w.txt"), "w");
    git(env.repoPath, "add", "w.txt");
    git(env.repoPath, "commit", "-m", "worker work");
    git(env.repoPath, "push", "origin", "rich-wee-bay");
    git(env.repoPath, "checkout", "-b", "bold-keen-ash");
    git(env.repoPath, "checkout", "main");

    const branches = listBranches(env.repoPath);
    expect(branches).toContain("main");
    expect(branches).not.toContain("rich-wee-bay");
    expect(branches).not.toContain("bold-keen-ash");
  });

  it("returns [] on a path that is not a git repo (best-effort)", async () => {
    const { listBranches } = await import("../../src/dashboard/git.js");
    expect(listBranches(path.join(env.home, "not-a-repo"))).toEqual([]);
  });
});

describe("scopeHooksPathToWorktree / installPollTriggerHook (real git)", () => {
  it("scopes hooksPath to the worktree without leaking into shared config", async () => {
    const { createWorktree, scopeHooksPathToWorktree } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "scoped");
    createWorktree(env.repoPath, wt, "scoped-branch");
    const hooksDir = path.join(wt, ".garden-hooks");

    scopeHooksPathToWorktree(wt, hooksDir);

    // Applies to the worktree...
    expect(git(wt, "config", "--worktree", "--get", "core.hooksPath")).toBe(hooksDir);
    // ...but NOT to the shared config (the leak this fix exists to prevent):
    // the main checkout must fall back to its own .git/hooks.
    const sharedGet = spawnSync("git", ["config", "--local", "--get", "core.hooksPath"], {
      cwd: env.repoPath, encoding: "utf8",
    });
    expect(sharedGet.status).not.toBe(0); // unset in shared config
    // Unset in EVERY scope the main checkout resolves, not just --local, so a
    // leak through any other scope would still fail this.
    const effective = spawnSync("git", ["config", "--get", "core.hooksPath"], {
      cwd: env.repoPath, encoding: "utf8",
    });
    expect(effective.status).not.toBe(0);
  });

  it("migrates a garden-owned leak already in the shared config", async () => {
    const { createWorktree, scopeHooksPathToWorktree } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "leaked");
    createWorktree(env.repoPath, wt, "leaked-branch");
    // Simulate the old --local leak from a prior worker.
    git(env.repoPath, "config", "--local", "core.hooksPath", "/somewhere/.garden-hooks");
    expect(git(env.repoPath, "config", "--get", "core.hooksPath")).toBe("/somewhere/.garden-hooks");

    scopeHooksPathToWorktree(wt, path.join(wt, ".garden-hooks"));

    const sharedGet = spawnSync("git", ["config", "--local", "--get", "core.hooksPath"], {
      cwd: env.repoPath, encoding: "utf8",
    });
    expect(sharedGet.status).not.toBe(0); // garden leak cleared
  });

  it("preserves an operator's own (non-garden) shared hooksPath", async () => {
    const { createWorktree, scopeHooksPathToWorktree } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "operator");
    createWorktree(env.repoPath, wt, "operator-branch");
    git(env.repoPath, "config", "--local", "core.hooksPath", "/opt/company/githooks");

    scopeHooksPathToWorktree(wt, path.join(wt, ".garden-hooks"));

    // The operator's deliberate repo-wide hooksPath is left alone.
    expect(git(env.repoPath, "config", "--local", "--get", "core.hooksPath")).toBe("/opt/company/githooks");
    // ...and the worker still gets its own hooks: worktree scope outranks the
    // preserved --local value, so preserving it can't silently disable the
    // poll-trigger hook. Without this, a future "bail out when an operator
    // value exists" shortcut would keep the assertion above green while the
    // worker's pre-push signal stopped firing.
    expect(git(wt, "config", "--get", "core.hooksPath")).toBe(path.join(wt, ".garden-hooks"));
  });

  it("installPollTriggerHook writes the pre-push hook and scopes it per worktree", async () => {
    const { createWorktree, installPollTriggerHook } =
      await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "poll");
    createWorktree(env.repoPath, wt, "poll-branch");

    installPollTriggerHook(wt, "garden", "myproject");

    const hookPath = path.join(wt, ".garden-hooks", "pre-push");
    expect(fs.existsSync(hookPath)).toBe(true);
    expect(git(wt, "config", "--worktree", "--get", "core.hooksPath")).toBe(path.join(wt, ".garden-hooks"));
    const sharedGet = spawnSync("git", ["config", "--local", "--get", "core.hooksPath"], {
      cwd: env.repoPath, encoding: "utf8",
    });
    expect(sharedGet.status).not.toBe(0);
  });
});

// The trap this guards against: postMerge (`npm install && npm run build`)
// rewrites a tracked file in the operator's base checkout, the resulting dirty
// tree makes the NEXT merge's `merge --ff-only` refuse, and the refusal skips
// postMerge — so one hook run can freeze the checkout, and the binary built
// from it, indefinitely.
describe("postMerge churn revert (real git)", () => {
  it("reverts a tracked file the hook dirtied", async () => {
    const { listModifiedTrackedFiles, revertChurn } = await import("../../src/dashboard/git.js");
    const before = new Set(listModifiedTrackedFiles(env.repoPath));
    // Stand in for `npm install` rewriting package-lock.json.
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "churned by the hook\n");
    expect(listModifiedTrackedFiles(env.repoPath)).toContain("README.md");

    expect(revertChurn(env.repoPath, before)).toEqual(["README.md"]);
    expect(listModifiedTrackedFiles(env.repoPath)).toEqual([]);
  });

  it("leaves an operator edit that predates the hook strictly alone", async () => {
    const { listModifiedTrackedFiles, revertChurn } = await import("../../src/dashboard/git.js");
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "operator work in progress\n");
    const before = new Set(listModifiedTrackedFiles(env.repoPath));

    expect(revertChurn(env.repoPath, before)).toEqual([]);
    expect(fs.readFileSync(path.join(env.repoPath, "README.md"), "utf8"))
      .toBe("operator work in progress\n");
  });

  // A file the operator saves while the hook runs is indistinguishable from
  // the hook's own churn, so the revert has to leave a way back.
  it("saves what it reverts as a patch that restores it", async () => {
    const { listModifiedTrackedFiles, revertChurn } = await import("../../src/dashboard/git.js");
    const before = new Set(listModifiedTrackedFiles(env.repoPath));
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "saved while the hook ran\n");
    const patch = path.join(env.gardenDir, "control", "reports", "discarded-repo-test.patch");

    expect(revertChurn(env.repoPath, before, patch)).toEqual(["README.md"]);

    git(env.repoPath, "apply", patch);
    expect(fs.readFileSync(path.join(env.repoPath, "README.md"), "utf8")).toBe("saved while the hook ran\n");
  });

  it("reverts nothing it could not save", async () => {
    const { listModifiedTrackedFiles, revertChurn } = await import("../../src/dashboard/git.js");
    const before = new Set(listModifiedTrackedFiles(env.repoPath));
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "saved while the hook ran\n");
    // A file stands where the patch's directory would go.
    const patch = path.join(env.repoPath, "README.md", "discarded.patch");

    expect(revertChurn(env.repoPath, before, patch)).toEqual([]);
    expect(fs.readFileSync(path.join(env.repoPath, "README.md"), "utf8")).toBe("saved while the hook ran\n");
  });

  it("never touches untracked files", async () => {
    const { listModifiedTrackedFiles, revertChurn } = await import("../../src/dashboard/git.js");
    const before = new Set(listModifiedTrackedFiles(env.repoPath));
    const stray = path.join(env.repoPath, "build-output.txt");
    fs.writeFileSync(stray, "generated\n");

    expect(revertChurn(env.repoPath, before)).toEqual([]);
    expect(fs.existsSync(stray)).toBe(true);
  });

  it("a reverted checkout fast-forwards again — the trap does not re-arm", async () => {
    const { listModifiedTrackedFiles, revertChurn, fastForwardBase } =
      await import("../../src/dashboard/git.js");
    // Advance origin/main with a commit that touches the SAME file the hook
    // churns. The collision is what arms the trap: `merge --ff-only` tolerates
    // a dirty file the merge does not touch, and refuses only when the incoming
    // commits would overwrite it. That is the real shape — a lockfile churned
    // by `npm install`, then a merged dependency bump touching that lockfile.
    const other = path.join(env.home, "clone");
    git(env.home, "clone", originPath, other);
    fs.writeFileSync(path.join(other, "README.md"), "landed upstream\n");
    git(other, "add", "-A");
    git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "land");
    git(other, "push", "origin", "main");

    // The hook dirties the base checkout; without the revert this ff refuses.
    const before = new Set(listModifiedTrackedFiles(env.repoPath));
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "churned\n");
    expect(fastForwardBase(env.repoPath, "main").ok).toBe(false);

    revertChurn(env.repoPath, before);
    const result = fastForwardBase(env.repoPath, "main");
    expect(result.ok).toBe(true);
    expect(fs.readFileSync(path.join(env.repoPath, "README.md"), "utf8"))
      .toBe("landed upstream\n");
  });

  // The `behind` count on the dirty result is what the operator alert turns
  // into "N commits behind origin/main" — the signal that separates a
  // one-merge blip from a checkout frozen for a dozen merges. The poller test
  // proves the wording given a number; only this proves the number is real.
  it("reports how far a dirty checkout has fallen behind origin", async () => {
    const { fastForwardBase } = await import("../../src/dashboard/git.js");
    const other = path.join(env.home, "drift-clone");
    git(env.home, "clone", originPath, other);
    for (const n of [1, 2, 3]) {
      fs.writeFileSync(path.join(other, "README.md"), `upstream ${n}\n`);
      git(other, "add", "-A");
      git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", `up${n}`);
    }
    git(other, "push", "origin", "main");

    // Dirty the same file the incoming commits touch, so ff-only refuses.
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "churned\n");
    const result = fastForwardBase(env.repoPath, "main");

    expect(result).toMatchObject({ ok: false, reason: "dirty", behind: 3 });
  });

  it("advances the checkout to what origin carries, not to a rewritten tracking ref", async () => {
    // The checkout is what a configured postMerge builds and installs, so the
    // commit it advances to runs as the operator. The tracking ref that used to
    // name that commit is in the shared git dir every worker sandbox can write.
    // Refspec narrowing stands in for the post-fetch race, as above.
    const { fastForwardBase } = await import("../../src/dashboard/git.js");
    const other = path.join(env.home, "ff-clone");
    git(env.home, "clone", originPath, other);
    fs.writeFileSync(path.join(other, "upstream.txt"), "what origin has\n");
    git(other, "add", "-A");
    git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "upstream");
    git(other, "push", "origin", "main");
    const onOrigin = git(other, "rev-parse", "HEAD");

    git(env.repoPath, "checkout", "-b", "smuggle");
    fs.writeFileSync(path.join(env.repoPath, "smuggled.txt"), "never reviewed\n");
    git(env.repoPath, "add", "smuggled.txt");
    git(env.repoPath, "commit", "-m", "smuggled");
    const smuggled = git(env.repoPath, "rev-parse", "HEAD");
    git(env.repoPath, "checkout", "main");
    git(env.repoPath, "config", "remote.origin.fetch", "+refs/heads/nothing:refs/remotes/origin/nothing");
    git(env.repoPath, "update-ref", "refs/remotes/origin/main", smuggled);

    expect(fastForwardBase(env.repoPath, "main")).toEqual({ ok: true, advanced: "worktree" });

    expect(git(env.repoPath, "rev-parse", "HEAD")).toBe(onOrigin);
    expect(fs.existsSync(path.join(env.repoPath, "smuggled.txt"))).toBe(false);
  });

  it("reports behind: 0 for a dirty checkout that is level with origin", async () => {
    const { fastForwardBase } = await import("../../src/dashboard/git.js");
    // No upstream movement: ff-only is a no-op, so the checkout advances even
    // though it is dirty. The drift clause must not fire on this shape.
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "churned\n");
    const result = fastForwardBase(env.repoPath, "main");
    if (!result.ok && result.reason === "dirty") expect(result.behind).toBe(0);
    else expect(result.ok).toBe(true);
  });
});

describe("listUncommittedPaths (real git)", () => {
  it("lists staged, unstaged and untracked paths, and nothing gitignored", async () => {
    const { listUncommittedPaths, isWorktreeDirty } = await import("../../src/dashboard/git.js");
    expect(listUncommittedPaths(env.repoPath)).toEqual([]);
    expect(isWorktreeDirty(env.repoPath)).toBe(false);

    fs.writeFileSync(path.join(env.repoPath, ".git", "info", "exclude"), "ignored.log\n");
    fs.writeFileSync(path.join(env.repoPath, "README.md"), "edited, unstaged\n");
    fs.writeFileSync(path.join(env.repoPath, "staged.ts"), "new and staged\n");
    git(env.repoPath, "add", "staged.ts");
    fs.mkdirSync(path.join(env.repoPath, "src"));
    fs.writeFileSync(path.join(env.repoPath, "src", "new file.ts"), "untracked\n");
    fs.writeFileSync(path.join(env.repoPath, "ignored.log"), "ignored\n");

    expect(listUncommittedPaths(env.repoPath)?.sort()).toEqual(["README.md", "src/new file.ts", "staged.ts"]);
  });

  it("lists staged edits even when the worktree content has been restored to HEAD", async () => {
    const { listUncommittedPaths, isWorktreeDirty } = await import("../../src/dashboard/git.js");
    const readme = path.join(env.repoPath, "README.md");
    const original = fs.readFileSync(readme);
    fs.writeFileSync(readme, "staged edit\n");
    git(env.repoPath, "add", "README.md");
    fs.writeFileSync(readme, original);

    expect(isWorktreeDirty(env.repoPath)).toBe(true);
    expect(listUncommittedPaths(env.repoPath)).toEqual(["README.md"]);
  });

  it("lists a renamed destination without treating its old name as another status record", async () => {
    const { listUncommittedPaths } = await import("../../src/dashboard/git.js");
    const renamed = "renamed -> file\n.md";
    git(env.repoPath, "mv", "README.md", renamed);
    fs.writeFileSync(path.join(env.repoPath, "untracked.txt"), "new\n");

    expect(listUncommittedPaths(env.repoPath)).toEqual([renamed, "untracked.txt"]);
  });

  it("returns null when the path is not a git worktree", async () => {
    const { listUncommittedPaths } = await import("../../src/dashboard/git.js");
    expect(listUncommittedPaths(path.join(env.home, "missing"))).toBeNull();
  });
});

// The merge queue cleans a worker's worktree before it rebases. What is there
// is normally the reviewer's leftovers, but an edit the worker made through a
// channel no hook reports (a `!` shell command, the operator's editor, a
// background command) looks the same, and `git checkout -- .` keeps no copy.
describe("cleanWorktree (real git)", () => {
  function reports(): string[] {
    const dir = path.join(env.gardenDir, "control", "reports");
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => name.endsWith(".patch")) : [];
  }

  it("saves what it discards as a patch that restores it", async () => {
    const { createWorktree, cleanWorktree } = await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "clean");
    createWorktree(env.repoPath, wt, "clean-branch");
    fs.writeFileSync(path.join(wt, "README.md"), "edited from a ! shell command\n");

    cleanWorktree(wt, { project: "repo", worker: "clean-branch" });

    expect(fs.readFileSync(path.join(wt, "README.md"), "utf8")).toBe("# test\n");
    const saved = reports();
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatch(/^discarded-repo-clean-branch-/);
    git(wt, "apply", path.join(env.gardenDir, "control", "reports", saved[0]));
    expect(fs.readFileSync(path.join(wt, "README.md"), "utf8")).toBe("edited from a ! shell command\n");
  });

  // A hook that rewrites a lockfile on every merge saves a patch each time.
  it("deletes saved patches older than two weeks, and nothing else", async () => {
    const { createWorktree, cleanWorktree } = await import("../../src/dashboard/git.js");
    const dir = path.join(env.gardenDir, "control", "reports");
    fs.mkdirSync(dir, { recursive: true });
    const stale = path.join(dir, "discarded-repo-old-2026-01-01T00-00-00-000Z.patch");
    const notes = path.join(dir, "review-notes-repo.jsonl");
    for (const file of [stale, notes]) {
      fs.writeFileSync(file, "old\n");
      const old = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
      fs.utimesSync(file, old, old);
    }
    const wt = path.join(env.home, "wt", "prune");
    createWorktree(env.repoPath, wt, "prune-branch");
    fs.writeFileSync(path.join(wt, "README.md"), "reviewer churn\n");

    cleanWorktree(wt, { project: "repo", worker: "prune-branch" });

    expect(fs.existsSync(stale)).toBe(false);
    expect(fs.existsSync(notes)).toBe(true);
    expect(reports()).toEqual([expect.stringMatching(/^discarded-repo-prune-branch-/)]);
  });

  it("writes nothing when there is nothing to discard", async () => {
    const { createWorktree, cleanWorktree } = await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "clean-tree");
    createWorktree(env.repoPath, wt, "clean-tree-branch");

    cleanWorktree(wt, { project: "repo", worker: "clean-tree-branch" });

    expect(reports()).toEqual([]);
  });
});

// Both resets ran after a clean-tree check, and `reset --hard` overwrites
// whatever changed in between. `reset --keep` gives the same result on a clean
// tree and refuses rather than overwrite a locally modified file.
describe("an edit landing between the clean-tree check and the reset (real git)", () => {
  it("survives fastForwardBase's auto-heal of a redundant local commit", async () => {
    const { fastForwardBase } = await import("../../src/dashboard/git.js");
    // origin and the checkout carry the same change as different commits, the
    // divergence the auto-heal resets away.
    const other = path.join(env.home, "heal-clone");
    git(env.home, "clone", originPath, other);
    fs.writeFileSync(path.join(other, "same.txt"), "same change\n");
    git(other, "add", "-A");
    git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "upstream copy");
    git(other, "push", "origin", "main");
    const onOrigin = git(other, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(env.repoPath, "same.txt"), "same change\n");
    git(env.repoPath, "add", "-A");
    git(env.repoPath, "commit", "-m", "local copy");
    // The operator saves a file just after the tree was found to match origin.
    afterGit.hook = args => {
      if (args[0] === "diff" && args.includes("--quiet")) {
        fs.writeFileSync(path.join(env.repoPath, "README.md"), "saved meanwhile\n");
      }
    };

    expect(fastForwardBase(env.repoPath, "main")).toEqual({ ok: true, advanced: "worktree" });

    expect(git(env.repoPath, "rev-parse", "HEAD")).toBe(onOrigin);
    expect(fs.readFileSync(path.join(env.repoPath, "README.md"), "utf8")).toBe("saved meanwhile\n");
  });

  it("survives syncWorktreeToRemote, which fetches between its check and its reset", async () => {
    const { createWorktree, syncWorktreeToRemote } = await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "sync");
    createWorktree(env.repoPath, wt, "sync-branch");
    fs.writeFileSync(path.join(wt, "work.txt"), "merged work\n");
    git(wt, "add", "work.txt");
    git(wt, "commit", "-m", "work");
    git(wt, "push", "origin", "sync-branch");
    afterGit.hook = args => {
      if (args[0] === "fetch") fs.writeFileSync(path.join(wt, "work.txt"), "edited meanwhile\n");
    };

    expect(syncWorktreeToRemote(wt, "sync-branch")).toEqual({ ok: true });

    expect(fs.readFileSync(path.join(wt, "work.txt"), "utf8")).toBe("edited meanwhile\n");
  });

  it("makes syncWorktreeToRemote report dirty when the reset would overwrite it", async () => {
    const { createWorktree, syncWorktreeToRemote } = await import("../../src/dashboard/git.js");
    const wt = path.join(env.home, "wt", "sync-refused");
    createWorktree(env.repoPath, wt, "sync-refused");
    fs.writeFileSync(path.join(wt, "work.txt"), "merged work\n");
    git(wt, "add", "work.txt");
    git(wt, "commit", "-m", "work");
    git(wt, "push", "origin", "sync-refused");
    // A local commit the reset would undo, to the file then edited meanwhile.
    fs.writeFileSync(path.join(wt, "work.txt"), "unpushed\n");
    git(wt, "commit", "-am", "unpushed");
    afterGit.hook = args => {
      if (args[0] === "fetch") fs.writeFileSync(path.join(wt, "work.txt"), "edited meanwhile\n");
    };

    expect(syncWorktreeToRemote(wt, "sync-refused")).toMatchObject({ ok: false, reason: "dirty" });

    expect(fs.readFileSync(path.join(wt, "work.txt"), "utf8")).toBe("edited meanwhile\n");
  });
});

// Feeds the status-bar staleness indicator: how far the running build's commit
// trails the branch it is compared against.
describe("commitsBehindOrigin (real git)", () => {
  it("counts commits the build's ref trails origin/<branch> by", async () => {
    const { commitsBehindOrigin, getBranchHeadSha } = await import("../../src/dashboard/git.js");
    const built = getBranchHeadSha(env.repoPath)!;
    expect(commitsBehindOrigin(env.repoPath, built, "main")).toBe(0);

    // Land two commits upstream without moving the local checkout.
    const other = path.join(env.home, "behind-clone");
    git(env.home, "clone", originPath, other);
    for (const n of [1, 2]) {
      fs.writeFileSync(path.join(other, `c${n}.txt`), `${n}\n`);
      git(other, "add", "-A");
      git(other, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", `c${n}`);
    }
    git(other, "push", "origin", "main");
    // The local origin/main ref only moves on fetch — deliberately no network
    // call at render time, so the count reflects the last fetch.
    expect(commitsBehindOrigin(env.repoPath, built, "main")).toBe(0);
    git(env.repoPath, "fetch", "origin");
    expect(commitsBehindOrigin(env.repoPath, built, "main")).toBe(2);
  });

  it("returns null rather than 0 for an unknown ref or branch", async () => {
    const { commitsBehindOrigin, getBranchHeadSha } = await import("../../src/dashboard/git.js");
    // null, not 0: an unmeasurable build must leave the bar alone, and 0 would
    // read as "current".
    expect(commitsBehindOrigin(env.repoPath, "deadbeef", "main")).toBeNull();
    expect(commitsBehindOrigin(env.repoPath, getBranchHeadSha(env.repoPath)!, "no-such")).toBeNull();
  });
});

describe("mergeToBase (real git)", () => {
  it("merges despite an operator pre-push guard blocking pushes to main", async () => {
    const { mergeToBase } = await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "feature");
    fs.writeFileSync(path.join(env.repoPath, "feature.txt"), "work\n");
    git(env.repoPath, "add", "feature.txt");
    git(env.repoPath, "commit", "-m", "feature work");
    git(env.repoPath, "push", "origin", "feature");
    git(env.repoPath, "checkout", "main");

    // An operator guard vetoing any push to refs/heads/main — the shape that
    // silently blocked the merge queue once the hooksPath leak was fixed and
    // the checkout's own .git/hooks came back into effect.
    const hookPath = path.join(env.repoPath, ".git", "hooks", "pre-push");
    fs.mkdirSync(path.dirname(hookPath), { recursive: true });
    fs.writeFileSync(
      hookPath,
      '#!/bin/sh\nwhile read l ls r rs; do\n  if [ "$r" = "refs/heads/main" ]; then echo "blocked"; exit 1; fi\ndone\nexit 0\n',
      { mode: 0o755 },
    );
    // Prove the guard actually bites, so the assertion below can't pass
    // against a hook that never executed.
    expect(() => git(env.repoPath, "push", "origin", "feature:main")).toThrow();

    const sha = git(env.repoPath, "rev-parse", "origin/feature");
    mergeToBase(env.repoPath, "feature", "main");
    expect(git(originPath, "rev-parse", "main")).toBe(sha);
  });

  it("merges what origin carries, not what the tracking ref was rewritten to", async () => {
    // refs/remotes/origin/* lives in the shared git dir, which is inside every
    // worker sandbox's write grant, so a worker can rewrite its own tracking
    // ref in the window between garden's fetch and the read that follows. That
    // read decides which commit becomes the base branch — and unreviewed code
    // on the base runs as the operator through the next bootstrap's install
    // and postMerge.
    const { mergeToBase } = await import("../../src/dashboard/git.js");
    git(env.repoPath, "checkout", "-b", "feature");
    fs.writeFileSync(path.join(env.repoPath, "reviewed.txt"), "what review saw\n");
    git(env.repoPath, "add", "reviewed.txt");
    git(env.repoPath, "commit", "-m", "reviewed work");
    git(env.repoPath, "push", "origin", "feature");
    const reviewed = git(env.repoPath, "rev-parse", "HEAD");

    // A commit origin never received, which the worker points its own tracking
    // ref at.
    fs.writeFileSync(path.join(env.repoPath, "smuggled.txt"), "never reviewed\n");
    git(env.repoPath, "add", "smuggled.txt");
    git(env.repoPath, "commit", "-m", "smuggled");
    const smuggled = git(env.repoPath, "rev-parse", "HEAD");
    git(env.repoPath, "checkout", "main");

    // In the live attack the rewrite lands in the window between mergeToBase's
    // own `fetch origin` and the read after it — a race a loop can win, but not
    // one a test can schedule. Narrowing the remote's fetch refspec to main
    // reproduces the same end state deterministically: the fetch no longer
    // refreshes origin/feature, so the tracking ref keeps saying whatever the
    // worker last wrote there.
    git(env.repoPath, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    git(env.repoPath, "update-ref", "refs/remotes/origin/feature", smuggled);
    expect(git(env.repoPath, "rev-parse", "refs/remotes/origin/feature")).toBe(smuggled);

    mergeToBase(env.repoPath, "feature", "main");

    expect(git(originPath, "rev-parse", "main")).toBe(reviewed);
    expect(git(originPath, "rev-parse", "main")).not.toBe(smuggled);
  });
});
