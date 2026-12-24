import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { inspectRepo, parsePorcelainZ, saveRepo } from "./git-ops";

function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || stdout || `git ${args.join(" ")} failed`));
    });
  });
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "archive-save-"));
  await git(dir, ["init"]);
  await git(dir, ["checkout", "-b", "bb/demo"]);
  await git(dir, ["config", "user.email", "archive-save@example.test"]);
  await git(dir, ["config", "user.name", "Archive Save"]);
  await writeFile(join(dir, "README.md"), "hello\n");
  await git(dir, ["add", "README.md"]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

describe("git-ops", () => {
  it("parses porcelain rename and untracked rows", () => {
    expect(parsePorcelainZ(" M src/a.ts\0?? notes.md\0R  new.ts\0old.ts\0")).toEqual([
      { path: "src/a.ts", untracked: false },
      { path: "notes.md", untracked: true },
      { path: "new.ts", untracked: false },
    ]);
  });

  it("reads a live rename in git porcelain order", async () => {
    const repo = await initRepo();
    await git(repo, ["mv", "README.md", "README2.md"]);
    const inspected = await inspectRepo({ path: repo, label: "demo" });
    expect(inspected.changes.map((change) => change.path)).toContain("README2.md");
    expect(inspected.changes.map((change) => change.path)).not.toContain(
      "README.md",
    );
  });

  it("refuses a local commit when no GitHub or GitLab remote exists", async () => {
    const repo = await initRepo();
    const remote = await mkdtemp(join(tmpdir(), "archive-save-remote-"));
    await git(remote, ["init", "--bare"]);
    await git(repo, ["remote", "add", "origin", remote]);
    await writeFile(join(repo, "work.txt"), "saved\n");

    await expect(
      saveRepo({ path: repo, label: "demo" }, "Archive save: demo", [
        "main",
        "master",
      ]),
    ).rejects.toThrow(/no GitHub or GitLab remote/);
  });

  it("commits worktree changes and pushes to a GitHub-like remote", async () => {
    const repo = await initRepo();
    const remote = await mkdtemp(join(tmpdir(), "archive-save-remote-"));
    await git(remote, ["init", "--bare"]);
    const remoteUrl = remote.replaceAll("\\", "/");
    await git(repo, [
      "remote",
      "add",
      "origin",
      "https://github.com/artbear/demo.git",
    ]);
    await git(repo, [
      "config",
      `url.${remoteUrl}.insteadOf`,
      "https://github.com/artbear/demo.git",
    ]);
    await writeFile(join(repo, "work.txt"), "saved\n");
    await mkdir(join(repo, "node_modules"));
    await writeFile(join(repo, "node_modules", "skip.js"), "nope\n");

    const inspected = await inspectRepo({ path: repo, label: "demo" });
    expect(inspected.branch).toBe("bb/demo");
    expect(inspected.dirty).toBe(true);
    expect(inspected.publishRemoteNames).toEqual(["origin"]);
    expect(inspected.changes.some((change) => change.path === "work.txt")).toBe(
      true,
    );

    const saved = await saveRepo(
      { path: repo, label: "demo" },
      "Archive save: demo",
      ["main", "master"],
    );
    expect(saved.committed).toBe(true);
    expect(saved.pushed).toEqual(["origin"]);
    expect(saved.dirty).toBe(false);
    const remoteHead = (await git(remote, ["rev-parse", "bb/demo"])).trim();
    expect(remoteHead).toBe(saved.commitSha);
    const tracked = await git(repo, ["ls-files"]);
    expect(tracked).toContain("work.txt");
    expect(tracked).not.toContain("node_modules/skip.js");
  });

  it("refuses secrets and protected branches", async () => {
    const repo = await initRepo();
    await writeFile(join(repo, ".env"), "TOKEN=1\n");
    await expect(
      saveRepo({ path: repo, label: "demo" }, "Archive save: demo", [
        "main",
        "master",
      ]),
    ).rejects.toThrow(/secret files/);

    const mainRepo = await initRepo();
    await git(mainRepo, ["checkout", "-B", "main"]);
    await writeFile(join(mainRepo, "change.txt"), "x\n");
    await expect(
      saveRepo({ path: mainRepo, label: "demo" }, "Archive save: demo", [
        "main",
        "master",
      ]),
    ).rejects.toThrow(/protected/);
  });
});
