import { mkdtemp, writeFile, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { inspectRepo, parsePorcelainZ, saveRepo } from "./git-ops";

const temps: string[] = [];

afterEach(async () => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (!dir) continue;
    await rm(dir, { recursive: true, force: true });
  }
});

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

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

async function initRepo(): Promise<string> {
  const dir = await tempDir("archive-save-");
  await git(dir, ["init"]);
  await git(dir, ["checkout", "-b", "bb/demo"]);
  await git(dir, ["config", "user.email", "archive-save@example.test"]);
  await git(dir, ["config", "user.name", "Archive Save"]);
  await writeFile(join(dir, "README.md"), "hello\n");
  await git(dir, ["add", "README.md"]);
  await git(dir, ["commit", "-m", "init"]);
  return dir;
}

async function addGithubRemote(repo: string, bare: string, name = "origin"): Promise<void> {
  const remoteUrl = bare.replaceAll("\\", "/");
  const githubUrl = `https://github.com/artbear/${name}-demo.git`;
  await git(repo, ["remote", "add", name, githubUrl]);
  await git(repo, ["config", `url.${remoteUrl}.insteadOf`, githubUrl]);
}

describe("git-ops", () => {
  it("parses porcelain rename and untracked rows", () => {
    expect(
      parsePorcelainZ(" M src/a.ts\0?? notes.md\0R  new.ts\0old.ts\0 R staged.ts\0was.ts\0"),
    ).toEqual([
      { path: "src/a.ts", untracked: false, deleted: false },
      { path: "notes.md", untracked: true, deleted: false },
      { path: "new.ts", untracked: false, deleted: false },
      { path: "staged.ts", untracked: false, deleted: false },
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

  it("inspects an unborn branch without failing", async () => {
    const repo = await tempDir("archive-save-unborn-");
    await git(repo, ["init"]);
    await git(repo, ["checkout", "-b", "bb/demo"]);
    const inspected = await inspectRepo({ path: repo, label: "demo" });
    expect(inspected.branch).toBe("bb/demo");
    expect(inspected.head).toBeNull();
  });

  it("commits locally when no GitHub or GitLab remote exists", async () => {
    const repo = await initRepo();
    await writeFile(join(repo, "work.txt"), "saved\n");
    const saved = await saveRepo({ path: repo, label: "demo" }, "Archive save: demo", [
      "main",
      "master",
    ]);
    expect(saved.committed).toBe(true);
    expect(saved.pushed).toEqual([]);
    expect(saved.dirty).toBe(false);
    expect(saved.ahead).toBe(0);
  });

  it("commits worktree changes and pushes to a GitHub-like remote", async () => {
    const repo = await initRepo();
    const remote = await tempDir("archive-save-remote-");
    await git(remote, ["init", "--bare"]);
    await addGithubRemote(repo, remote);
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

  it("pushes only the target remote when several remotes exist", async () => {
    const repo = await initRepo();
    const origin = await tempDir("archive-save-origin-");
    const upstream = await tempDir("archive-save-upstream-");
    await git(origin, ["init", "--bare"]);
    await git(upstream, ["init", "--bare"]);
    await addGithubRemote(repo, origin, "origin");
    await addGithubRemote(repo, upstream, "upstream");
    await writeFile(join(repo, "work.txt"), "saved\n");
    const saved = await saveRepo(
      { path: repo, label: "demo" },
      "Archive save: demo",
      ["main", "master"],
    );
    expect(saved.pushed).toEqual(["origin"]);
    expect((await git(origin, ["rev-parse", "bb/demo"])).trim()).toBe(saved.commitSha);
    await expect(git(upstream, ["rev-parse", "bb/demo"])).rejects.toThrow();
  });

  it("retries a push when commits are ahead and the tree is clean", async () => {
    const repo = await initRepo();
    const remote = await tempDir("archive-save-remote-");
    await git(remote, ["init", "--bare"]);
    await addGithubRemote(repo, remote);
    await writeFile(join(repo, "work.txt"), "saved\n");
    await git(repo, ["add", "work.txt"]);
    await git(repo, ["commit", "-m", "local"]);
    const inspected = await inspectRepo({ path: repo, label: "demo" });
    expect(inspected.dirty).toBe(false);
    expect(inspected.ahead).toBeGreaterThan(0);
    const saved = await saveRepo(
      { path: repo, label: "demo" },
      "Archive save: demo",
      ["main", "master"],
    );
    expect(saved.committed).toBe(false);
    expect(saved.pushed).toEqual(["origin"]);
    expect((await git(remote, ["rev-parse", "bb/demo"])).trim()).toBe(saved.commitSha);
  });

  it("commits .env.example and refuses secrets and protected branches", async () => {
    const templateRepo = await initRepo();
    await writeFile(join(templateRepo, ".env.example"), "TOKEN=\n");
    const saved = await saveRepo(
      { path: templateRepo, label: "demo" },
      "Archive save: demo",
      ["main", "master"],
    );
    expect(saved.committed).toBe(true);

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

  it("refuses an untracked nested repository", async () => {
    const repo = await initRepo();
    const nested = join(repo, "nested");
    await mkdir(nested);
    await git(nested, ["init"]);
    await expect(
      saveRepo({ path: repo, label: "demo" }, "Archive save: demo", [
        "main",
        "master",
      ]),
    ).rejects.toThrow(/nested repository/);
  });

  it("allows deleting a tracked secret and refuses a dirty submodule", async () => {
    const repo = await initRepo();
    await writeFile(join(repo, ".env"), "TOKEN=1\n");
    await git(repo, ["add", ".env"]);
    await git(repo, ["commit", "-m", "secret"]);
    await git(repo, ["rm", ".env"]);
    const saved = await saveRepo(
      { path: repo, label: "demo" },
      "Archive save: demo",
      ["main", "master"],
    );
    expect(saved.committed).toBe(true);

    const parent = await initRepo();
    const sub = await initRepo();
    await git(parent, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      sub.replaceAll("\\", "/"),
      "vendor/sub",
    ]);
    await git(parent, ["commit", "-m", "submodule"]);
    await writeFile(join(parent, "vendor", "sub", "extra.txt"), "dirty\n");
    await expect(
      saveRepo({ path: parent, label: "demo" }, "Archive save: demo", [
        "main",
        "master",
      ]),
    ).rejects.toThrow(/submodule/);
  });

  it("refuses a file larger than 50 MB", async () => {
    const repo = await initRepo();
    await writeFile(join(repo, "big.bin"), Buffer.alloc(50 * 1024 * 1024 + 1));
    await expect(
      saveRepo({ path: repo, label: "demo" }, "Archive save: demo", [
        "main",
        "master",
      ]),
    ).rejects.toThrow(/50 MB/);
  });
});
