import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CHANGE_PREVIEW_LIMIT,
  DEFAULT_PUBLISH_HOSTS,
  MAX_COMMIT_FILE_BYTES,
  commitPaths,
  isProtectedBranch,
  isPublishRemoteUrl,
  isSecretPath,
  parseRemoteHost,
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
  defaultBranch?: string | null;
};

export type GitSaveOptions = {
  protectedBranches: readonly string[];
  publishHosts?: readonly string[];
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
  changeCount: number;
  commitPaths: string[];
  secretPaths: string[];
  hostBlockReason: string | null;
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

function killGitProcess(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // Process already exited.
  }
}

function runGit(
  cwd: string,
  args: string[],
  signal?: AbortSignal,
  stdin?: string,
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
      killGitProcess(child.pid);
      reject(new GitError("git_timeout", `git ${args[0] ?? ""} timed out in ${cwd}`));
    }, GIT_TIMEOUT_MS);
    const onAbort = () => {
      killGitProcess(child.pid);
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
    if (stdin !== undefined) {
      child.stdin.end(stdin);
    }
    child.on("error", (error) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const code =
        error && typeof error === "object" && "code" in error
          ? String((error as { code?: string }).code)
          : "";
      reject(
        new GitError(
          code === "ENOENT" ? "git_missing" : "git_failed",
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
  stdin?: string,
): Promise<string> {
  const result = await runGit(cwd, args, signal, stdin);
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
    if (status[0] === "R" || status[0] === "C" || status[1] === "R" || status[1] === "C") {
      index += 1;
      changes.push({ path, untracked: false, deleted: false });
      continue;
    }
    changes.push({
      path,
      untracked: status === "??",
      deleted: status.includes("D"),
    });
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

async function readConfig(
  cwd: string,
  key: string,
  signal?: AbortSignal,
): Promise<string | null> {
  return gitOptional(cwd, ["config", "--get", key], signal);
}

async function remoteExists(
  cwd: string,
  name: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const url = await readConfig(cwd, `remote.${name}.url`, signal);
  return Boolean(url);
}

async function resolveTargetRemote(
  cwd: string,
  branch: string | null,
  signal?: AbortSignal,
): Promise<string | null> {
  const candidates: string[] = [];
  if (branch && branch !== "HEAD") {
    const pushRemote = await readConfig(cwd, `branch.${branch}.pushRemote`, signal);
    if (pushRemote) candidates.push(pushRemote);
  }
  const pushDefault = await readConfig(cwd, "remote.pushDefault", signal);
  if (pushDefault) candidates.push(pushDefault);
  if (branch && branch !== "HEAD") {
    const branchRemote = await readConfig(cwd, `branch.${branch}.remote`, signal);
    if (branchRemote) candidates.push(branchRemote);
  }
  candidates.push("origin");
  for (const name of candidates) {
    if (await remoteExists(cwd, name, signal)) return name;
  }
  return null;
}

async function readInsteadOfRules(
  cwd: string,
  signal?: AbortSignal,
): Promise<Array<{ base: string; prefix: string; pushOnly: boolean }>> {
  const listed = await gitOptional(
    cwd,
    ["config", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"],
    signal,
  );
  if (!listed) return [];
  const rules: Array<{ base: string; prefix: string; pushOnly: boolean }> = [];
  for (const line of listed.split(/\r?\n/)) {
    const match = line.match(/^url\.(.+)\.(insteadof|pushinsteadof)\s+(.+)$/i);
    if (!match) continue;
    rules.push({
      base: match[1]!,
      prefix: match[3]!,
      pushOnly: match[2]!.toLowerCase() === "pushinsteadof",
    });
  }
  return rules;
}

function applyInsteadOf(
  url: string,
  rules: ReadonlyArray<{ base: string; prefix: string; pushOnly: boolean }>,
): string {
  let best: { base: string; prefix: string } | null = null;
  for (const rule of rules) {
    if (!url.startsWith(rule.prefix)) continue;
    if (!best || rule.prefix.length > best.prefix.length) best = rule;
  }
  if (!best) return url;
  return `${best.base}${url.slice(best.prefix.length)}`;
}

async function readPushUrl(
  cwd: string,
  remote: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const pushUrl = await readConfig(cwd, `remote.${remote}.pushurl`, signal);
  const fetchUrl = await readConfig(cwd, `remote.${remote}.url`, signal);
  const configured = pushUrl || fetchUrl;
  if (!configured) return null;
  const rewritten = applyInsteadOf(configured, await readInsteadOfRules(cwd, signal));
  if (parseRemoteHost(rewritten)) return rewritten;
  return configured;
}

async function readDefaultBranch(
  cwd: string,
  hinted: string | null | undefined,
  signal?: AbortSignal,
): Promise<string | null> {
  if (hinted) return hinted;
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

async function readBranch(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const named = await gitOptional(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], signal);
  if (named) return named;
  return gitOptional(cwd, ["symbolic-ref", "--short", "HEAD"], signal);
}

async function countAhead(
  cwd: string,
  remote: string | null,
  signal?: AbortSignal,
): Promise<number> {
  if (!remote) return 0;
  const counted = await gitOptional(
    cwd,
    ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote}`],
    signal,
  );
  if (counted && /^\d+$/.test(counted)) return Number(counted);
  return 0;
}

async function gitAddPaths(
  cwd: string,
  paths: readonly string[],
  updateOnly: boolean,
  signal?: AbortSignal,
): Promise<void> {
  if (paths.length === 0) return;
  const args = updateOnly
    ? ["add", "-u", "--pathspec-from-file=-", "--pathspec-file-nul"]
    : ["add", "--pathspec-from-file=-", "--pathspec-file-nul"];
  await git(cwd, args, signal, `${paths.join("\0")}\0`);
}

function nestedRepoReason(repoPath: string, changes: readonly RepoChange[]): string | null {
  for (const change of changes) {
    if (!change.untracked) continue;
    const relative = change.path.replace(/[\\/]+$/, "");
    if (!relative) continue;
    if (existsSync(join(repoPath, relative, ".git"))) {
      return `untracked nested repository ${change.path}`;
    }
  }
  return null;
}

async function submoduleReason(
  cwd: string,
  changes: readonly RepoChange[],
  signal?: AbortSignal,
): Promise<string | null> {
  if (changes.length === 0) return null;
  const listed = await gitOptional(cwd, ["ls-files", "-s"], signal);
  if (!listed) return null;
  const gitlinks = new Set<string>();
  for (const line of listed.split(/\r?\n/)) {
    const match = line.match(/^160000\s+\S+\s+\d+\t(.+)$/);
    if (match?.[1]) gitlinks.add(match[1]);
  }
  const dirty = changes
    .map((change) => change.path)
    .filter((path) => gitlinks.has(path));
  if (dirty.length === 0) return null;
  return `dirty submodule ${dirty.join(", ")}`;
}

async function largeFileReason(
  cwd: string,
  paths: readonly string[],
  changes: readonly RepoChange[],
): Promise<string | null> {
  const deleted = new Set(
    changes.filter((change) => change.deleted).map((change) => change.path),
  );
  for (const path of paths) {
    if (deleted.has(path)) continue;
    try {
      const info = await stat(join(cwd, path));
      if (info.isFile() && info.size > MAX_COMMIT_FILE_BYTES) {
        return `file ${path} is larger than 50 MB`;
      }
    } catch {
      // Path disappeared between status and stat.
    }
  }
  return null;
}

async function hostBlockReason(
  repoPath: string,
  changes: readonly RepoChange[],
  paths: readonly string[],
  signal?: AbortSignal,
): Promise<string | null> {
  return (
    nestedRepoReason(repoPath, changes) ??
    (await submoduleReason(repoPath, changes, signal)) ??
    (await largeFileReason(repoPath, paths, changes))
  );
}

export function previewInspectedRepo(repo: InspectedRepo): InspectedRepo {
  return {
    ...repo,
    changes: repo.changes.slice(0, CHANGE_PREVIEW_LIMIT),
  };
}

export async function inspectRepo(
  repo: GitRepoRef,
  signal?: AbortSignal,
  publishHosts: readonly string[] = DEFAULT_PUBLISH_HOSTS,
): Promise<InspectedRepo> {
  const inside = await gitOptional(
    repo.path,
    ["rev-parse", "--is-inside-work-tree"],
    signal,
  );
  if (inside !== "true") {
    throw new GitError("not_a_repo", `${repo.path} is not a git work tree`);
  }
  const branch = await readBranch(repo.path, signal);
  const head = await gitOptional(repo.path, ["rev-parse", "HEAD"], signal);
  const status = await git(
    repo.path,
    ["status", "--porcelain=v1", "-z", "-uall"],
    signal,
  );
  const changes = relevantChanges(parsePorcelainZ(status));
  const remotes = await readRemotes(repo.path, signal);
  const defaultBranch = await readDefaultBranch(
    repo.path,
    repo.defaultBranch,
    signal,
  );
  const targetRemote = await resolveTargetRemote(repo.path, branch, signal);
  const pushUrl = targetRemote
    ? await readPushUrl(repo.path, targetRemote, signal)
    : null;
  const publishRemoteNames =
    targetRemote && pushUrl && isPublishRemoteUrl(pushUrl, publishHosts)
      ? [targetRemote]
      : [];
  const ahead = head ? await countAhead(repo.path, publishRemoteNames[0] ?? null, signal) : 0;
  const paths = commitPaths(changes);
  const secrets = secretChanges(changes);
  return {
    path: repo.path,
    label: repo.label,
    branch,
    defaultBranch,
    head,
    dirty: changes.length > 0,
    ahead,
    changes,
    changeCount: changes.length,
    commitPaths: paths,
    secretPaths: secrets,
    hostBlockReason: await hostBlockReason(repo.path, changes, paths, signal),
    remotes,
    publishRemoteNames,
  };
}

export async function inspectRepos(
  repos: readonly GitRepoRef[],
  signal?: AbortSignal,
  publishHosts: readonly string[] = DEFAULT_PUBLISH_HOSTS,
): Promise<InspectedRepo[]> {
  const inspected: InspectedRepo[] = [];
  for (const repo of repos) {
    inspected.push(previewInspectedRepo(await inspectRepo(repo, signal, publishHosts)));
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
  if (inspected.secretPaths.length > 0) {
    throw new GitError(
      "secret_files",
      `${inspected.label}: secret files are not committed: ${inspected.secretPaths.join(", ")}`,
    );
  }
  if (inspected.hostBlockReason) {
    throw new GitError(
      "unsafe_changes",
      `${inspected.label}: ${inspected.hostBlockReason}`,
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
}

function isProtectedBranchList(
  options: GitSaveOptions | readonly string[],
): options is readonly string[] {
  return Array.isArray(options);
}

export async function saveRepo(
  repo: GitRepoRef,
  message: string,
  options: GitSaveOptions | readonly string[],
  signal?: AbortSignal,
): Promise<SavedRepo> {
  const resolved: GitSaveOptions = isProtectedBranchList(options)
    ? { protectedBranches: options }
    : options;
  const publishHosts = resolved.publishHosts ?? DEFAULT_PUBLISH_HOSTS;
  let inspected = await inspectRepo(repo, signal, publishHosts);
  assertSavable(inspected, resolved.protectedBranches);

  let committed = false;
  let commitSha = inspected.head;
  const paths = inspected.commitPaths;
  if (inspected.dirty && paths.length === 0) {
    throw new GitError(
      "nothing_safe_to_commit",
      `${inspected.label}: only ignored artifacts or secrets are dirty`,
    );
  }
  if (paths.length > 0) {
    const alreadyStaged = new Set(
      (await git(repo.path, ["diff", "--cached", "--name-only", "-z"], signal))
        .split("\0")
        .filter(Boolean),
    );
    const pending = paths.filter((path) => !alreadyStaged.has(path));
    const untracked = new Set(
      inspected.changes
        .filter((change) => change.untracked)
        .map((change) => change.path),
    );
    await gitAddPaths(
      repo.path,
      pending.filter((path) => !untracked.has(path)),
      true,
      signal,
    );
    await gitAddPaths(
      repo.path,
      pending.filter((path) => untracked.has(path)),
      false,
      signal,
    );
    const staged = (
      await git(repo.path, ["diff", "--cached", "--name-only", "-z"], signal)
    )
      .split("\0")
      .filter(Boolean);
    const stagedSecrets = staged.filter(
      (path) => isSecretPath(path) && existsSync(join(repo.path, path)),
    );
    if (stagedSecrets.length > 0) {
      await git(repo.path, ["restore", "--staged", "--", ...stagedSecrets], signal);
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

  inspected = await inspectRepo(repo, signal, publishHosts);
  assertSavable(inspected, resolved.protectedBranches);

  const pushed: string[] = [];
  if ((inspected.ahead > 0 || committed) && inspected.publishRemoteNames.length > 0) {
    const branch = inspected.branch;
    if (!branch || branch === "HEAD") {
      throw new GitError(
        "detached_head",
        `${inspected.label}: detached HEAD, commit and push refused`,
      );
    }
    const remote = inspected.publishRemoteNames[0]!;
    await git(repo.path, ["push", remote, `HEAD:refs/heads/${branch}`], signal);
    pushed.push(remote);
  }

  const after = await inspectRepo(repo, signal, publishHosts);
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
    ...previewInspectedRepo(after),
    committed,
    commitSha,
    pushed,
  };
}

export async function saveRepos(
  repos: readonly GitRepoRef[],
  message: string,
  options: GitSaveOptions | readonly string[],
  signal?: AbortSignal,
): Promise<SavedRepo[]> {
  const saved: SavedRepo[] = [];
  for (const repo of repos) {
    saved.push(await saveRepo(repo, message, options, signal));
  }
  return saved;
}
