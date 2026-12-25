import {
  isProtectedBranch,
  parseProtectedBranches,
  repoIsEnvironmentWorktree,
  samePathSet,
} from "./policy.js";
import type { InspectedRepo, SavedRepo } from "./git-ops.js";

export type ArchiveThread = {
  id: string;
  title: string | null;
  titleFallback: string | null;
  environmentId: string | null;
  workEnvironmentIds: string[];
  archivedAt: number | null;
  status: string;
};

export type ArchiveEnvironment = {
  id: string;
  hostId: string;
  path: string | null;
  name: string | null;
  status: string;
  isGitRepo: boolean;
  isWorktree: boolean;
  defaultBranch: string | null;
  lifecycle: { phase: string; retireAt: number | null };
};

export type RepoRef = {
  path: string;
  label: string;
  defaultBranch?: string | null;
};

export type PlannedRepo = InspectedRepo & {
  environmentId: string;
  hostId: string;
  isWorktree: boolean;
  blockedReason: string | null;
};

export type ArchiveSavePlan = {
  threadId: string;
  title: string | null;
  needsCheckoutConfirm: boolean;
  blocked: boolean;
  repos: PlannedRepo[];
};

export type ArchiveSaveOutcome = {
  threadId: string;
  archived: boolean;
  repos: Array<
    SavedRepo & {
      environmentId: string;
      hostId: string;
    }
  >;
};

export type ArchiveSavePorts = {
  getThread(threadId: string): Promise<ArchiveThread>;
  getEnvironment(environmentId: string): Promise<ArchiveEnvironment>;
  listRepos(environmentId: string): Promise<RepoRef[]>;
  listCascadeThreadIds(threadId: string): Promise<string[]>;
  stopThread(threadId: string): Promise<void>;
  waitIdle(threadId: string): Promise<void>;
  archiveThread(threadId: string): Promise<void>;
  unarchiveThread(threadId: string): Promise<void>;
  inspect(
    hostId: string,
    repos: RepoRef[],
    signal?: AbortSignal,
  ): Promise<InspectedRepo[]>;
  save(
    hostId: string,
    repos: RepoRef[],
    message: string,
    protectedBranches: string[],
    signal?: AbortSignal,
  ): Promise<SavedRepo[]>;
  confirmCheckout(threadId: string, plan: ArchiveSavePlan): Promise<boolean>;
  notifyThread?(threadId: string, message: string): Promise<void>;
  log(level: "info" | "warn" | "error", message: string): void;
};

export type ArchiveSaveOptions = {
  archive: boolean;
  confirmCheckout: boolean;
  askCheckoutConfirm: boolean;
  protectedBranches: string;
  safetyNet?: boolean;
  worktreesOnly?: boolean;
  signal?: AbortSignal;
};

const locks = new Map<string, Promise<unknown>>();

async function withLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  locks.set(key, chained);
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === chained) locks.delete(key);
  }
}

async function withLocks<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
  const unique = [...new Set(keys)].sort();
  const acquire = async (index: number): Promise<T> => {
    if (index >= unique.length) return work();
    return withLock(unique[index]!, () => acquire(index + 1));
  };
  if (unique.length === 0) return withLock("archive-save:empty", work);
  return acquire(0);
}

function environmentIdsOf(thread: ArchiveThread): string[] {
  const ids = new Set<string>();
  if (thread.environmentId) ids.add(thread.environmentId);
  for (const id of thread.workEnvironmentIds) ids.add(id);
  return [...ids];
}

function blockedReason(
  repo: InspectedRepo,
  protectedBranches: readonly string[],
): string | null {
  if (!repo.branch || repo.branch === "HEAD") {
    return `${repo.label}: detached HEAD`;
  }
  if (repo.secretPaths.length > 0) {
    return `${repo.label}: secret files ${repo.secretPaths.join(", ")}`;
  }
  if (repo.hostBlockReason) {
    return `${repo.label}: ${repo.hostBlockReason}`;
  }
  if (
    (repo.dirty || repo.ahead > 0) &&
    isProtectedBranch(repo.branch, repo.defaultBranch, protectedBranches)
  ) {
    return `${repo.label}: protected branch ${repo.branch}`;
  }
  return null;
}

export function commitMessage(thread: ArchiveThread): string {
  const title = (thread.title ?? thread.titleFallback ?? thread.id).replace(/\s+/g, " ").trim();
  const clipped = title.length > 72 ? `${title.slice(0, 69)}...` : title;
  return `Archive save: ${clipped}`;
}

async function collectScope(
  ports: ArchiveSavePorts,
  threadId: string,
): Promise<{ threads: ArchiveThread[]; environments: ArchiveEnvironment[] }> {
  const threadIds = await ports.listCascadeThreadIds(threadId);
  const threads: ArchiveThread[] = [];
  const environments = new Map<string, ArchiveEnvironment>();
  for (const id of threadIds) {
    const thread = await ports.getThread(id);
    threads.push(thread);
    for (const environmentId of environmentIdsOf(thread)) {
      if (environments.has(environmentId)) continue;
      environments.set(environmentId, await ports.getEnvironment(environmentId));
    }
  }
  return { threads, environments: [...environments.values()] };
}

async function reposForEnvironment(
  ports: ArchiveSavePorts,
  environment: ArchiveEnvironment,
): Promise<RepoRef[]> {
  if (environment.status !== "ready" || !environment.path) {
    throw new Error(
      `environment ${environment.id} is ${environment.status}, path is unavailable`,
    );
  }
  const listed = await ports.listRepos(environment.id);
  const refs =
    listed.length > 0
      ? listed
      : environment.isGitRepo
        ? [{ path: environment.path, label: environment.name ?? environment.path }]
        : [];
  return refs.map((repo) => ({
    ...repo,
    defaultBranch: repo.defaultBranch ?? environment.defaultBranch,
  }));
}

function lockKeysFor(plan: ArchiveSavePlan): string[] {
  return plan.repos.map((repo) => `${repo.hostId}\0${repo.path}`);
}

function checkoutCommitPaths(plan: ArchiveSavePlan): string[] {
  return plan.repos
    .filter((repo) => !repo.isWorktree)
    .flatMap((repo) => repo.commitPaths.map((path) => `${repo.path}\0${path}`));
}

export async function inspectArchiveSave(
  ports: ArchiveSavePorts,
  threadId: string,
  protectedBranchesValue: string,
  worktreesOnly = false,
  signal?: AbortSignal,
): Promise<ArchiveSavePlan> {
  const protectedBranches = parseProtectedBranches(protectedBranchesValue);
  const scope = await collectScope(ports, threadId);
  const root = scope.threads.find((thread) => thread.id === threadId) ?? scope.threads[0];
  const repos: PlannedRepo[] = [];
  for (const environment of scope.environments) {
    if (worktreesOnly && !environment.isWorktree) continue;
    const refs = await reposForEnvironment(ports, environment);
    if (refs.length === 0) continue;
    const inspected = await ports.inspect(environment.hostId, refs, signal);
    for (const repo of inspected) {
      const isWorktree = repoIsEnvironmentWorktree(environment, repo.path);
      if (worktreesOnly && !isWorktree) continue;
      repos.push({
        ...repo,
        environmentId: environment.id,
        hostId: environment.hostId,
        isWorktree,
        blockedReason: blockedReason(repo, protectedBranches),
      });
    }
  }
  const needsCheckoutConfirm = repos.some(
    (repo) => !repo.isWorktree && repo.dirty && !repo.blockedReason,
  );
  return {
    threadId,
    title: root?.title ?? root?.titleFallback ?? null,
    needsCheckoutConfirm,
    blocked: repos.some((repo) => repo.blockedReason),
    repos,
  };
}

async function stopLiveThreads(
  ports: ArchiveSavePorts,
  threads: readonly ArchiveThread[],
): Promise<void> {
  for (const thread of threads) {
    if (thread.archivedAt) continue;
    if (thread.status === "idle" || thread.status === "error") continue;
    await ports.stopThread(thread.id);
    await ports.waitIdle(thread.id);
  }
}

async function confirmCheckoutIfNeeded(
  ports: ArchiveSavePorts,
  threadId: string,
  plan: ArchiveSavePlan,
  options: ArchiveSaveOptions,
): Promise<string[] | null> {
  if (!plan.needsCheckoutConfirm || options.confirmCheckout) {
    return plan.needsCheckoutConfirm ? checkoutCommitPaths(plan) : null;
  }
  if (!options.askCheckoutConfirm) {
    throw new Error(
      "project checkout has uncommitted files; repeat with confirmation",
    );
  }
  const confirmed = await ports.confirmCheckout(threadId, plan);
  if (!confirmed) {
    throw new Error("checkout save cancelled");
  }
  return checkoutCommitPaths(plan);
}

export async function runArchiveSave(
  ports: ArchiveSavePorts,
  threadId: string,
  options: ArchiveSaveOptions,
): Promise<ArchiveSaveOutcome> {
  if (!options.safetyNet) {
    const scope = await collectScope(ports, threadId);
    await stopLiveThreads(ports, scope.threads);
  }

  let plan = await inspectArchiveSave(
    ports,
    threadId,
    options.protectedBranches,
    Boolean(options.worktreesOnly),
    options.signal,
  );
  if (plan.blocked) {
    const reasons = plan.repos
      .map((repo) => repo.blockedReason)
      .filter((reason): reason is string => Boolean(reason));
    throw new Error(reasons.join("; "));
  }

  const confirmedPaths = await confirmCheckoutIfNeeded(
    ports,
    threadId,
    plan,
    options,
  );

  return withLocks(lockKeysFor(plan), async () => {
    plan = await inspectArchiveSave(
      ports,
      threadId,
      options.protectedBranches,
      Boolean(options.worktreesOnly),
      options.signal,
    );
    if (plan.blocked) {
      const reasons = plan.repos
        .map((repo) => repo.blockedReason)
        .filter((reason): reason is string => Boolean(reason));
      throw new Error(reasons.join("; "));
    }
    if (confirmedPaths && !samePathSet(confirmedPaths, checkoutCommitPaths(plan))) {
      if (!options.askCheckoutConfirm) {
        throw new Error("checkout files changed after confirmation");
      }
      const confirmed = await ports.confirmCheckout(threadId, plan);
      if (!confirmed) throw new Error("checkout save cancelled");
    } else if (plan.needsCheckoutConfirm && !options.confirmCheckout && !confirmedPaths) {
      throw new Error(
        "project checkout has uncommitted files; repeat with confirmation",
      );
    }

    const scope = await collectScope(ports, threadId);
    const protectedBranches = parseProtectedBranches(options.protectedBranches);
    const root =
      scope.threads.find((thread) => thread.id === threadId) ?? scope.threads[0];
    if (!root) throw new Error(`thread ${threadId} was not found`);
    const message = commitMessage(root);
    const saved: ArchiveSaveOutcome["repos"] = [];

    for (const repo of plan.repos) {
      const savedRepos = await ports.save(
        repo.hostId,
        [
          {
            path: repo.path,
            label: repo.label,
            defaultBranch: repo.defaultBranch,
          },
        ],
        message,
        protectedBranches,
        options.signal,
      );
      for (const savedRepo of savedRepos) {
        saved.push({
          ...savedRepo,
          environmentId: repo.environmentId,
          hostId: repo.hostId,
        });
      }
    }

    let archived = false;
    if (options.archive) {
      await ports.archiveThread(threadId);
      archived = true;
    }
    return { threadId, archived, repos: saved };
  });
}

function worktreeCanBeRestored(environment: ArchiveEnvironment): boolean {
  if (!environment.isWorktree || environment.status !== "ready") return false;
  return (
    environment.lifecycle.phase === "active" ||
    environment.lifecycle.phase === "retiring"
  );
}

export async function safetyNetAfterArchive(
  ports: ArchiveSavePorts,
  threadId: string,
  protectedBranches: string,
): Promise<void> {
  try {
    await runArchiveSave(ports, threadId, {
      archive: false,
      confirmCheckout: true,
      askCheckoutConfirm: false,
      protectedBranches,
      safetyNet: true,
      worktreesOnly: true,
    });
    ports.log("info", `safety net saved thread ${threadId}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ports.log("error", `safety net failed for ${threadId}: ${message}`);
    try {
      const scope = await collectScope(ports, threadId);
      const worktreeAlive = scope.environments.some(worktreeCanBeRestored);
      if (worktreeAlive) {
        await ports.unarchiveThread(threadId);
        ports.log(
          "warn",
          `unarchived ${threadId} so the worktree is not removed after a failed save`,
        );
      }
      if (ports.notifyThread) {
        await ports.notifyThread(
          threadId,
          `Archive Save не сохранил git после архивации: ${message}`,
        );
      }
    } catch (unarchiveError) {
      const detail =
        unarchiveError instanceof Error
          ? unarchiveError.message
          : String(unarchiveError);
      ports.log("error", `could not unarchive ${threadId}: ${detail}`);
    }
  }
}
