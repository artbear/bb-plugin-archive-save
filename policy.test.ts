import { describe, expect, it } from "vitest";
import {
  commitPaths,
  isProtectedBranch,
  isPublishRemoteUrl,
  isSecretPath,
  parseProtectedBranches,
  publishRemotes,
  relevantChanges,
  secretChanges,
} from "./policy";

describe("archive-save policy", () => {
  it("treats env files and keys as secrets", () => {
    expect(isSecretPath(".env")).toBe(true);
    expect(isSecretPath("config/.env.local")).toBe(true);
    expect(isSecretPath("certs/server.pem")).toBe(true);
    expect(isSecretPath("src/app.ts")).toBe(false);
  });

  it("protects main, master, default branch, and detached HEAD", () => {
    expect(isProtectedBranch("main", "develop")).toBe(true);
    expect(isProtectedBranch("master", null)).toBe(true);
    expect(isProtectedBranch("develop", "develop")).toBe(true);
    expect(isProtectedBranch("bb/fix-login", "main")).toBe(false);
    expect(isProtectedBranch("HEAD", "main")).toBe(true);
  });

  it("publishes GitHub, GitLab, and the office GitLab host", () => {
    expect(isPublishRemoteUrl("https://github.com/artbear/bb.git")).toBe(true);
    expect(isPublishRemoteUrl("git@gitlab.com:group/repo.git")).toBe(true);
    expect(isPublishRemoteUrl("https://git-1c.infostart.ru/group/repo.git")).toBe(
      true,
    );
    expect(isPublishRemoteUrl("https://example.com/repo.git")).toBe(false);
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
        { path: ".env", untracked: true },
        { path: "README.md", untracked: false },
      ]),
    ).toEqual([".env"]);
    expect(
      commitPaths([
        { path: "src/app.ts", untracked: false },
        { path: "node_modules/pkg/index.js", untracked: true },
        { path: ".env", untracked: true },
        { path: "notes.md", untracked: true },
      ]),
    ).toEqual(["src/app.ts", "notes.md"]);
    expect(
      relevantChanges([
        { path: "src/app.ts", untracked: false },
        { path: "node_modules/pkg/index.js", untracked: true },
      ]).map((change) => change.path),
    ).toEqual(["src/app.ts"]);
  });

  it("parses protected branch settings", () => {
    expect(parseProtectedBranches("main, release")).toEqual(["main", "release"]);
    expect(parseProtectedBranches("")).toEqual(["main", "master"]);
  });
});
