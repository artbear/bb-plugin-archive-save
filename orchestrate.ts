import {
  isProtectedBranch,
  parseProtectedBranches,
  relevantChanges,
  secretChanges,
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
  lifecycle: { phase: string };
};

export type RepoRef = {
  path: string;
  label: string;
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
  inspect(hostId: string, repos: RepoRef[]): Promise<InspectedRepo[]>;
  save(
    hostId: string,
    repos: RepoRef[],
    message: string,
    protectedBranches: string[],
  ): Promise<SavedRepo[]>;
  confirmCheckout(threadId: string, plan: ArchiveSavePlan): Promise<boolean>;
  log(level: "info" | "warn" | "error", message: string): void;
};

export type ArchiveSaveOptions = {
  archive: boolean;
  confirmCheckout: boolean;
  askCheckoutConfirm: boolean;
  protectedBranches: string;
  safetyNet?: boolean;
  worktreesOnly?: boolean;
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

function environmentIdsOf(thread: ArchiveThread): string[] {
  const ids = new Set<string>();
  if (thread.environmentId) ids.add(thread.environmentId);
  for (const id of thread.workEnvironmentIds) ids.add(id);
  return [...ids];
}

function blockedReason(
  repo: InspectedRepo,
  isWorktree: boolean,
  protectedBranches: readonly string[],
): string | null {
  if (!repo.branch || repo.branch === "HEAD") {
    return `${repo.label}: detached HEAD`;
  }
  const secrets = secretChanges(relevantChanges(repo.changes));
  if (secrets.length > 0) {
    return `${repo.label}: secret files ${secrets.join(", ")}`;
  }
  if (
    (repo.dirty || repo.ahead > 0) &&
    isProtectedBranch(repo.branch, repo.defaultBranch, protectedBranches)
  ) {
    return `${repo.label}: protected branch ${repo.branch}`;
  }
  if (repo.ahead > 0 && repo.publishRemoteNames.length === 0) {
    return `${repo.label}: no GitHub or GitLab remote for local commits`;
  }
  if (!isWorktree && repo.dirty) {
    return null;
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
  if (listed.length > 0) return listed;
  if (environment.isGitRepo) {
    return [{ path: environment.path, label: environment.name ?? environment.path }];
  }
  return [];
}

export async function inspectArchiveSave(
  ports: ArchiveSavePorts,
  threadId: string,
  protectedBranchesValue: string,
  worktreesOnly = false,
): Promise<ArchiveSavePlan> {
  const protectedBranches = parseProtectedBranches(protectedBranchesValue);
  const scope = await collectScope(ports, threadId);
  const root = scope.threads.find((thread) => thread.id === threadId) ?? scope.threads[0];
  const repos: PlannedRepo[] = [];
  for (const environment of scope.environments) {
    if (worktreesOnly && !environment.isWorktree) continue;
    const refs = await reposForEnvironment(ports, environment);
    if (refs.length === 0) continue;
    const inspected = await ports.inspect(environment.hostId, refs);
    for (const repo of inspected) {
      repos.push({
        ...repo,
        environmentId: environment.id,
        hostId: environment.hostId,
        isWorktree: environment.isWorktree,
        blockedReason: blockedReason(repo, environment.isWorktree, protectedBranches),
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

export async function runArchiveSave(
  ports: ArchiveSavePorts,
  threadId: string,
  options: ArchiveSaveOptions,
): Promise<ArchiveSaveOutcome> {
  return withLock("archive-save", async () => {
    const plan = await inspectArchiveSave(
      ports,
      threadId,
      options.protectedBranches,
      Boolean(options.worktreesOnly),
    );
    if (plan.blocked) {
      const reasons = plan.repos
        .map((repo) => repo.blockedReason)
        .filter((reason): reason is string => Boolean(reason));
      throw new Error(reasons.join("; "));
    }
    if (plan.needsCheckoutConfirm && !options.confirmCheckout) {
      if (!options.askCheckoutConfirm) {
        throw new Error(
          "project checkout has uncommitted files; repeat with confirmation",
        );
      }
      const confirmed = await ports.confirmCheckout(threadId, plan);
      if (!confirmed) {
        throw new Error("checkout save cancelled");
      }
    }

    const scope = await collectScope(ports, threadId);
    if (!options.safetyNet) {
      await stopLiveThreads(ports, scope.threads);
    }

    const protectedBranches = parseProtectedBranches(options.protectedBranches);
    const root =
      scope.threads.find((thread) => thread.id === threadId) ?? scope.threads[0];
    if (!root) throw new Error(`thread ${threadId} was not found`);
    const message = commitMessage(root);
    const saved: ArchiveSaveOutcome["repos"] = [];

    for (const environment of scope.environments) {
      if (options.worktreesOnly && !environment.isWorktree) continue;
      const refs = await reposForEnvironment(ports, environment);
      if (refs.length === 0) continue;
      const repos = await ports.save(
        environment.hostId,
        refs,
        message,
        protectedBranches,
      );
      for (const repo of repos) {
        saved.push({
          ...repo,
          environmentId: environment.id,
          hostId: environment.hostId,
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
      const worktreeAlive = scope.environments.some(
        (environment) =>
          environment.isWorktree &&
          environment.status === "ready" &&
          environment.lifecycle.phase !== "destroyed",
      );
      if (worktreeAlive) {
        await ports.unarchiveThread(threadId);
        ports.log(
          "warn",
          `unarchived ${threadId} so the worktree is not removed after a failed save`,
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
