import { spawn } from "node:child_process";
import {
  commitPaths,
  isProtectedBranch,
  publishRemotes,
  relevantChanges,
  secretChanges,
  type RemoteInfo,
  type RepoChange,
} from "./policy.js";

export class GitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "GitError";
    this.code = code;
  }
}

export type GitRepoRef = {
  path: string;
  label: string;
};

export type InspectedRepo = {
  path: string;
  label: string;
  branch: string | null;
  defaultBranch: string | null;
  head: string | null;
  dirty: boolean;
  ahead: number;
  changes: RepoChange[];
  remotes: RemoteInfo[];
  publishRemoteNames: string[];
};

export type SavedRepo = InspectedRepo & {
  committed: boolean;
  commitSha: string | null;
  pushed: string[];
};

type GitResult = {
  code: number;
  stdout: string;
  stderr: string;
};

const GIT_TIMEOUT_MS = 120_000;

function runGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new GitError("git_timeout", `git ${args[0] ?? ""} timed out in ${cwd}`));
    }, GIT_TIMEOUT_MS);
    const onAbort = () => {
      child.kill();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(
        new GitError(
          "git_missing",
          error instanceof Error ? error.message : String(error),
        ),
      );
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(new GitError("git_aborted", `git ${args[0] ?? ""} aborted in ${cwd}`));
        return;
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function git(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string> {
  const result = await runGit(cwd, args, signal);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim() || `exit ${result.code}`;
    throw new GitError("git_failed", `${cwd}: git ${args.join(" ")}: ${detail}`);
  }
  return result.stdout;
}

async function gitOptional(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
): Promise<string | null> {
  const result = await runGit(cwd, args, signal);
  if (result.code !== 0) return null;
  return result.stdout.trim() || null;
}

export function parsePorcelainZ(output: string): RepoChange[] {
  const changes: RepoChange[] = [];
  const parts = output.split("\0");
  for (let index = 0; index < parts.length; index += 1) {
    const entry = parts[index];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;
    if (status[0] === "R" || status[0] === "C") {
      // Git porcelain -z пишет сначала новое имя, затем исходное.
      index += 1;
      changes.push({ path, untracked: false });
      continue;
    }
    changes.push({ path, untracked: status === "??" });
  }
  return changes;
}

function parseRemoteConfig(output: string): RemoteInfo[] {
  const remotes: RemoteInfo[] = [];
  const seen = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^remote\.(.+)\.(?:url|pushurl)\s+(\S+)$/);
    if (!match) continue;
    const name = match[1]!;
    const url = match[2]!;
    const key = `${name}\0${url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    remotes.push({ name, url });
  }
  return remotes;
}

async function readRemotes(
  cwd: string,
  signal?: AbortSignal,
): Promise<RemoteInfo[]> {
  const listed = await gitOptional(
    cwd,
    ["config", "--get-regexp", "^remote\\..*\\.(url|pushurl)$"],
    signal,
  );
  return listed ? parseRemoteConfig(listed) : [];
}

async function readDefaultBranch(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const symbolic = await gitOptional(
    cwd,
    ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    signal,
  );
  if (symbolic?.startsWith("refs/remotes/origin/")) {
    return symbolic.slice("refs/remotes/origin/".length);
  }
  return null;
}

async function countAhead(cwd: string, signal?: AbortSignal): Promise<number> {
  const counted = await gitOptional(
    cwd,
    ["rev-list", "--count", "HEAD", "--not", "--remotes"],
    signal,
  );
  if (counted && /^\d+$/.test(counted)) return Number(counted);
  return 0;
}

export async function inspectRepo(
  repo: GitRepoRef,
  signal?: AbortSignal,
): Promise<InspectedRepo> {
  const inside = await gitOptional(
    repo.path,
    ["rev-parse", "--is-inside-work-tree"],
    signal,
  );
  if (inside !== "true") {
    throw new GitError("not_a_repo", `${repo.path} is not a git work tree`);
  }
  const branchRaw = await git(repo.path, ["rev-parse", "--abbrev-ref", "HEAD"], signal);
  const branch = branchRaw.trim() || null;
  const head = await gitOptional(repo.path, ["rev-parse", "HEAD"], signal);
  const status = await git(
    repo.path,
    ["status", "--porcelain=v1", "-z", "-uall"],
    signal,
  );
  const changes = parsePorcelainZ(status);
  const remotes = await readRemotes(repo.path, signal);
  const defaultBranch = await readDefaultBranch(repo.path, signal);
  const ahead = head ? await countAhead(repo.path, signal) : 0;
  return {
    path: repo.path,
    label: repo.label,
    branch,
    defaultBranch,
    head,
    dirty: relevantChanges(changes).length > 0,
    ahead,
    changes,
    remotes,
    publishRemoteNames: [
      ...new Set(publishRemotes(remotes).map((remote) => remote.name)),
    ],
  };
}

export async function inspectRepos(
  repos: readonly GitRepoRef[],
  signal?: AbortSignal,
): Promise<InspectedRepo[]> {
  const inspected: InspectedRepo[] = [];
  for (const repo of repos) {
    inspected.push(await inspectRepo(repo, signal));
  }
  return inspected;
}

function assertSavable(
  inspected: InspectedRepo,
  protectedBranches: readonly string[],
): void {
  if (inspected.branch === "HEAD" || !inspected.branch) {
    throw new GitError(
      "detached_head",
      `${inspected.label}: detached HEAD, commit and push refused`,
    );
  }
  const secrets = secretChanges(inspected.changes);
  if (secrets.length > 0) {
    throw new GitError(
      "secret_files",
      `${inspected.label}: secret files are not committed: ${secrets.join(", ")}`,
    );
  }
  const needsWrite = inspected.dirty || inspected.ahead > 0;
  if (
    needsWrite &&
    isProtectedBranch(inspected.branch, inspected.defaultBranch, protectedBranches)
  ) {
    throw new GitError(
      "protected_branch",
      `${inspected.label}: branch ${inspected.branch} is protected`,
    );
  }
  if (inspected.ahead > 0 && inspected.publishRemoteNames.length === 0) {
    throw new GitError(
      "no_publish_remote",
      `${inspected.label}: local commits exist, but no GitHub or GitLab remote is configured`,
    );
  }
}

export async function saveRepo(
  repo: GitRepoRef,
  message: string,
  protectedBranches: readonly string[],
  signal?: AbortSignal,
): Promise<SavedRepo> {
  let inspected = await inspectRepo(repo, signal);
  assertSavable(inspected, protectedBranches);

  let committed = false;
  let commitSha = inspected.head;
  const paths = commitPaths(inspected.changes);
  if (inspected.dirty && paths.length === 0) {
    throw new GitError(
      "nothing_safe_to_commit",
      `${inspected.label}: only ignored artifacts or secrets are dirty`,
    );
  }
  if (paths.length > 0) {
    await git(repo.path, ["add", "-u"], signal);
    const untracked = paths.filter((path) =>
      inspected.changes.some((change) => change.path === path && change.untracked),
    );
    if (untracked.length > 0) {
      await git(repo.path, ["add", "--", ...untracked], signal);
    }
    const staged = (
      await git(repo.path, ["diff", "--cached", "--name-only", "-z"], signal)
    )
      .split("\0")
      .filter(Boolean);
    const stagedSecrets = staged.filter((path) => secretChanges([{ path, untracked: false }]).length > 0);
    if (stagedSecrets.length > 0) {
      await git(repo.path, ["reset", "-q"], signal);
      throw new GitError(
        "secret_files",
        `${inspected.label}: secret files are not committed: ${stagedSecrets.join(", ")}`,
      );
    }
    if (staged.length > 0) {
      await git(repo.path, ["commit", "-m", message], signal);
      committed = true;
      commitSha = (await git(repo.path, ["rev-parse", "HEAD"], signal)).trim();
    }
  }

  inspected = await inspectRepo(repo, signal);
  assertSavable(inspected, protectedBranches);

  const pushed: string[] = [];
  if (inspected.ahead > 0 || committed) {
    if (inspected.publishRemoteNames.length === 0) {
      if (inspected.ahead > 0) {
        throw new GitError(
          "no_publish_remote",
          `${inspected.label}: local commits exist, but no GitHub or GitLab remote is configured`,
        );
      }
    } else {
      const branch = inspected.branch;
      if (!branch || branch === "HEAD") {
        throw new GitError(
          "detached_head",
          `${inspected.label}: detached HEAD, commit and push refused`,
        );
      }
      for (const remote of inspected.publishRemoteNames) {
        await git(
          repo.path,
          ["push", remote, `HEAD:refs/heads/${branch}`],
          signal,
        );
        pushed.push(remote);
      }
    }
  }

  const after = await inspectRepo(repo, signal);
  if (relevantChanges(after.changes).length > 0) {
    throw new GitError(
      "still_dirty",
      `${after.label}: working tree is still dirty after save`,
    );
  }
  if (after.ahead > 0 && after.publishRemoteNames.length > 0) {
    throw new GitError(
      "still_ahead",
      `${after.label}: commits are still missing from a publish remote`,
    );
  }
  return {
    ...after,
    committed,
    commitSha,
    pushed,
  };
}

export async function saveRepos(
  repos: readonly GitRepoRef[],
  message: string,
  protectedBranches: readonly string[],
  signal?: AbortSignal,
): Promise<SavedRepo[]> {
  const saved: SavedRepo[] = [];
  for (const repo of repos) {
    saved.push(await saveRepo(repo, message, protectedBranches, signal));
  }
  return saved;
}
