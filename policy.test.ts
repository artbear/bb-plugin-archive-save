import { describe, expect, it } from "vitest";
import {
  commitPaths,
  isProtectedBranch,
  isPublishRemoteUrl,
  isSecretPath,
  parseProtectedBranches,
  parsePublishHosts,
  parseRemoteHost,
  publishRemotes,
  relevantChanges,
  repoIsEnvironmentWorktree,
  samePathSet,
  secretChanges,
} from "./policy";

describe("archive-save policy", () => {
  it("treats env files and keys as secrets", () => {
    expect(isSecretPath(".env")).toBe(true);
    expect(isSecretPath("config/.env.local")).toBe(true);
    expect(isSecretPath("certs/server.pem")).toBe(true);
    expect(isSecretPath(".npmrc")).toBe(true);
    expect(isSecretPath("keys/id.ppk")).toBe(true);
    expect(isSecretPath("svc/service-account.json")).toBe(true);
    expect(isSecretPath("src/app.ts")).toBe(false);
  });

  it("allows env templates and ignores deleted secrets", () => {
    expect(isSecretPath(".env.example")).toBe(false);
    expect(isSecretPath(".env.sample")).toBe(false);
    expect(isSecretPath("config/.env.template")).toBe(false);
    expect(
      secretChanges([
        { path: ".env", untracked: false, deleted: true },
        { path: ".env.example", untracked: true, deleted: false },
      ]),
    ).toEqual([]);
  });

  it("protects main, master, default branch, and detached HEAD", () => {
    expect(isProtectedBranch("main", "develop")).toBe(true);
    expect(isProtectedBranch("master", null)).toBe(true);
    expect(isProtectedBranch("develop", "develop")).toBe(true);
    expect(isProtectedBranch("bb/fix-login", "main")).toBe(false);
    expect(isProtectedBranch("HEAD", "main")).toBe(true);
  });

  it("publishes GitHub, GitLab, and the office GitLab host by exact host", () => {
    expect(parseRemoteHost("https://github.com/artbear/bb.git")).toBe("github.com");
    expect(parseRemoteHost("git@gitlab.com:group/repo.git")).toBe("gitlab.com");
    expect(parseRemoteHost("ssh://git@git-1c.infostart.ru/group/repo.git")).toBe(
      "git-1c.infostart.ru",
    );
    expect(isPublishRemoteUrl("https://github.com/artbear/bb.git")).toBe(true);
    expect(isPublishRemoteUrl("git@gitlab.com:group/repo.git")).toBe(true);
    expect(isPublishRemoteUrl("https://git-1c.infostart.ru/group/repo.git")).toBe(
      true,
    );
    expect(isPublishRemoteUrl("https://example.com/repo.git")).toBe(false);
    expect(isPublishRemoteUrl("https://notgithub.com/repo.git")).toBe(false);
    expect(isPublishRemoteUrl("https://gitlab.evil.io/repo.git")).toBe(false);
    expect(isPublishRemoteUrl("https://x/github.com/repo.git")).toBe(false);
  });

  it("keeps only publish remotes and skips secret or artifact paths", () => {
    expect(
      publishRemotes([
        { name: "origin", url: "https://github.com/artbear/demo.git" },
        { name: "backup", url: "https://example.com/demo.git" },
      ]).map((remote) => remote.name),
    ).toEqual(["origin"]);
    expect(
      secretChanges([
        { path: ".env", untracked: true, deleted: false },
        { path: "README.md", untracked: false, deleted: false },
      ]),
    ).toEqual([".env"]);
    expect(
      commitPaths([
        { path: "src/app.ts", untracked: false, deleted: false },
        { path: "node_modules/pkg/index.js", untracked: true, deleted: false },
        { path: ".env", untracked: true, deleted: false },
        { path: "notes.md", untracked: true, deleted: false },
      ]),
    ).toEqual(["src/app.ts", "notes.md"]);
    expect(
      relevantChanges([
        { path: "src/app.ts", untracked: false, deleted: false },
        { path: "node_modules/pkg/index.js", untracked: true, deleted: false },
      ]).map((change) => change.path),
    ).toEqual(["src/app.ts"]);
  });

  it("parses protected branch and publish host settings", () => {
    expect(parseProtectedBranches("main, release")).toEqual(["main", "release"]);
    expect(parseProtectedBranches("")).toEqual(["main", "master"]);
    expect(parsePublishHosts("github.com, git.example")).toEqual([
      "github.com",
      "git.example",
    ]);
  });

  it("treats only the environment path as a worktree repo", () => {
    expect(
      repoIsEnvironmentWorktree(
        { isWorktree: true, path: "C:/work/demo" },
        "C:\\work\\demo",
      ),
    ).toBe(true);
    expect(
      repoIsEnvironmentWorktree(
        { isWorktree: true, path: "C:/work/demo" },
        "C:/work/shared",
      ),
    ).toBe(false);
    expect(samePathSet(["a", "b"], ["b", "a"])).toBe(true);
  });
});
