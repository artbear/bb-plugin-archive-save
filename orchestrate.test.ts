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
    lifecycle: { phase: "active" },
    ...overrides,
  };
}

function inspected(overrides: Partial<InspectedRepo> = {}): InspectedRepo {
  return {
    path: "C:/work/demo",
    label: "demo",
    branch: "bb/demo",
    defaultBranch: "main",
    head: "abc",
    dirty: true,
    ahead: 0,
    changes: [{ path: "work.txt", untracked: true }],
    remotes: [{ name: "origin", url: "https://github.com/artbear/demo.git" }],
    publishRemoteNames: ["origin"],
    ...overrides,
  };
}

function ports(overrides: Partial<ArchiveSavePorts> = {}): ArchiveSavePorts {
  const saved: SavedRepo = {
    ...inspected({ dirty: false, changes: [] }),
    committed: true,
    commitSha: "def",
    pushed: ["origin"],
  };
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
    save: async () => [saved],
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

  it("safety net saves only worktree environments", async () => {
    const save = vi.fn(async () => [
      {
        ...inspected({ dirty: false, changes: [] }),
        committed: true,
        commitSha: "def",
        pushed: ["origin"],
      },
    ]);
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

  it("unarchives a worktree thread when the safety net cannot save", async () => {
    const unarchiveThread = vi.fn(async () => undefined);
    await safetyNetAfterArchive(
      ports({
        unarchiveThread,
        save: async () => {
          throw new Error("push failed");
        },
      }),
      "thr_1",
      "main,master",
    );
    expect(unarchiveThread).toHaveBeenCalledWith("thr_1");
  });
});
