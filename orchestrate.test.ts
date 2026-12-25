import { describe, expect, it, vi } from "vitest";
import {
  inspectArchiveSave,
  runArchiveSave,
  safetyNetAfterArchive,
  type ArchiveEnvironment,
  type ArchiveSavePorts,
  type ArchiveThread,
} from "./orchestrate";
import type { InspectedRepo, SavedRepo } from "./git-ops";

function thread(overrides: Partial<ArchiveThread> = {}): ArchiveThread {
  return {
    id: "thr_1",
    title: "Demo",
    titleFallback: null,
    environmentId: "env_1",
    workEnvironmentIds: [],
    archivedAt: null,
    status: "idle",
    ...overrides,
  };
}

function environment(
  overrides: Partial<ArchiveEnvironment> = {},
): ArchiveEnvironment {
  return {
    id: "env_1",
    hostId: "host_1",
    path: "C:/work/demo",
    name: "demo",
    status: "ready",
    isGitRepo: true,
    isWorktree: true,
    defaultBranch: "main",
    lifecycle: { phase: "active", retireAt: null },
    ...overrides,
  };
}

function inspected(overrides: Partial<InspectedRepo> = {}): InspectedRepo {
  const changes = overrides.changes ?? [
    { path: "work.txt", untracked: true, deleted: false },
  ];
  return {
    path: "C:/work/demo",
    label: "demo",
    branch: "bb/demo",
    defaultBranch: "main",
    head: "abc",
    dirty: true,
    ahead: 0,
    changes,
    changeCount: changes.length,
    commitPaths: changes.map((change) => change.path),
    secretPaths: [],
    hostBlockReason: null,
    remotes: [{ name: "origin", url: "https://github.com/artbear/demo.git" }],
    publishRemoteNames: ["origin"],
    ...overrides,
  };
}

function savedRepo(): SavedRepo {
  return {
    ...inspected({ dirty: false, changes: [], commitPaths: [], changeCount: 0 }),
    committed: true,
    commitSha: "def",
    pushed: ["origin"],
  };
}

function ports(overrides: Partial<ArchiveSavePorts> = {}): ArchiveSavePorts {
  return {
    getThread: async () => thread(),
    getEnvironment: async () => environment(),
    listRepos: async () => [{ path: "C:/work/demo", label: "demo" }],
    listCascadeThreadIds: async () => ["thr_1"],
    stopThread: async () => undefined,
    waitIdle: async () => undefined,
    archiveThread: vi.fn(async () => undefined),
    unarchiveThread: vi.fn(async () => undefined),
    inspect: async () => [inspected()],
    save: async () => [savedRepo()],
    confirmCheckout: async () => true,
    log: () => undefined,
    ...overrides,
  };
}

describe("orchestrate", () => {
  it("archives only after a successful save", async () => {
    const archiveThread = vi.fn(async () => undefined);
    const result = await runArchiveSave(ports({ archiveThread }), "thr_1", {
      archive: true,
      confirmCheckout: false,
      askCheckoutConfirm: false,
      protectedBranches: "main,master",
    });
    expect(result.archived).toBe(true);
    expect(archiveThread).toHaveBeenCalledWith("thr_1");
  });

  it("does not archive when save fails", async () => {
    const archiveThread = vi.fn(async () => undefined);
    await expect(
      runArchiveSave(
        ports({
          archiveThread,
          save: async () => {
            throw new Error("push failed");
          },
        }),
        "thr_1",
        {
          archive: true,
          confirmCheckout: false,
          askCheckoutConfirm: false,
          protectedBranches: "main,master",
        },
      ),
    ).rejects.toThrow("push failed");
    expect(archiveThread).not.toHaveBeenCalled();
  });

  it("stops live threads before inspect", async () => {
    const order: string[] = [];
    await runArchiveSave(
      ports({
        getThread: async () => thread({ status: "active" }),
        stopThread: async () => {
          order.push("stop");
        },
        waitIdle: async () => {
          order.push("idle");
        },
        inspect: async () => {
          order.push("inspect");
          return [inspected()];
        },
        save: async () => {
          order.push("save");
          return [savedRepo()];
        },
      }),
      "thr_1",
      {
        archive: true,
        confirmCheckout: false,
        askCheckoutConfirm: false,
        protectedBranches: "main,master",
      },
    );
    expect(order.slice(0, 3)).toEqual(["stop", "idle", "inspect"]);
  });

  it("requires confirmation for a dirty project checkout", async () => {
    const plan = await inspectArchiveSave(
      ports({
        getEnvironment: async () => environment({ isWorktree: false }),
      }),
      "thr_1",
      "main,master",
    );
    expect(plan.needsCheckoutConfirm).toBe(true);
    await expect(
      runArchiveSave(
        ports({
          getEnvironment: async () => environment({ isWorktree: false }),
        }),
        "thr_1",
        {
          archive: true,
          confirmCheckout: false,
          askCheckoutConfirm: false,
          protectedBranches: "main,master",
        },
      ),
    ).rejects.toThrow(/confirmation/);
  });

  it("treats an extra folder in a worktree environment as checkout", async () => {
    const plan = await inspectArchiveSave(
      ports({
        listRepos: async () => [
          { path: "C:/work/demo", label: "demo" },
          { path: "C:/work/shared", label: "shared" },
        ],
        inspect: async (_hostId, repos) =>
          repos.map((repo: { path: string; label: string }) =>
            inspected({
              path: repo.path,
              label: repo.label,
            }),
          ),
      }),
      "thr_1",
      "main,master",
    );
    expect(plan.repos.find((repo) => repo.path === "C:/work/demo")?.isWorktree).toBe(
      true,
    );
    expect(
      plan.repos.find((repo) => repo.path === "C:/work/shared")?.isWorktree,
    ).toBe(false);
    expect(plan.needsCheckoutConfirm).toBe(true);
  });

  it("cancels when checkout confirmation is declined", async () => {
    await expect(
      runArchiveSave(
        ports({
          getEnvironment: async () => environment({ isWorktree: false }),
          confirmCheckout: async () => false,
        }),
        "thr_1",
        {
          archive: true,
          confirmCheckout: false,
          askCheckoutConfirm: true,
          protectedBranches: "main,master",
        },
      ),
    ).rejects.toThrow(/cancelled/);
  });

  it("safety net saves only worktree environments", async () => {
    const save = vi.fn(async () => [savedRepo()]);
    await safetyNetAfterArchive(
      ports({
        save,
        getEnvironment: async () => environment({ isWorktree: false }),
      }),
      "thr_1",
      "main,master",
    );
    expect(save).not.toHaveBeenCalled();
  });

  it("safety net skips an extra checkout folder inside a worktree environment", async () => {
    const save = vi.fn(async (_hostId, repos: Array<{ path: string; label: string }>) =>
      repos.map((repo) => ({
        ...savedRepo(),
        path: repo.path,
        label: repo.label,
      })),
    );
    await safetyNetAfterArchive(
      ports({
        save,
        listRepos: async () => [
          { path: "C:/work/demo", label: "demo" },
          { path: "C:/work/shared", label: "shared" },
        ],
        inspect: async (_hostId, repos) =>
          repos.map((repo: { path: string; label: string }) =>
            inspected({
              path: repo.path,
              label: repo.label,
            }),
          ),
      }),
      "thr_1",
      "main,master",
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]?.[1]).toEqual([
      { path: "C:/work/demo", label: "demo", defaultBranch: "main" },
    ]);
  });

  it("unarchives a worktree thread when the safety net cannot save", async () => {
    const unarchiveThread = vi.fn(async () => undefined);
    const notifyThread = vi.fn(async () => undefined);
    await safetyNetAfterArchive(
      ports({
        unarchiveThread,
        notifyThread,
        save: async () => {
          throw new Error("push failed");
        },
      }),
      "thr_1",
      "main,master",
    );
    expect(unarchiveThread).toHaveBeenCalledWith("thr_1");
    expect(notifyThread).toHaveBeenCalled();
  });

  it("does not unarchive during teardown", async () => {
    const unarchiveThread = vi.fn(async () => undefined);
    await safetyNetAfterArchive(
      ports({
        unarchiveThread,
        getEnvironment: async () =>
          environment({ lifecycle: { phase: "teardown", retireAt: Date.now() } }),
        save: async () => {
          throw new Error("push failed");
        },
      }),
      "thr_1",
      "main,master",
    );
    expect(unarchiveThread).not.toHaveBeenCalled();
  });
});
