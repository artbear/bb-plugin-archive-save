export const DEFAULT_PROTECTED_BRANCHES = ["main", "master"] as const;

export const DEFAULT_PUBLISH_HOSTS = [
  "github.com",
  "www.github.com",
  "gitlab.com",
  "www.gitlab.com",
  "git-1c.infostart.ru",
] as const;

export const CHANGE_PREVIEW_LIMIT = 40;
export const MAX_COMMIT_FILE_BYTES = 50 * 1024 * 1024;

const SECRET_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  ".npmrc",
  ".netrc",
  ".git-credentials",
  ".pypirc",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "secrets.json",
]);

const SECRET_TEMPLATE_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
]);

const SECRET_SUFFIXES = [
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".keystore",
  ".ppk",
  ".jks",
  ".kdbx",
  ".tfvars",
];

const ARTIFACT_DIR_NAMES = new Set([
  "node_modules",
  ".pnpm-store",
  ".venv",
  "venv",
  "__pycache__",
  ".turbo",
  ".next",
  ".cache",
  ".pytest_cache",
  ".mypy_cache",
]);

export type RepoChange = {
  path: string;
  untracked: boolean;
  deleted: boolean;
};

export type RemoteInfo = {
  name: string;
  url: string;
};

export function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function normalizeFsPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

export function isSecretPath(path: string): boolean {
  const normalized = normalizeRepoPath(path);
  const base = normalized.split("/").pop()?.toLowerCase() ?? "";
  if (SECRET_TEMPLATE_BASENAMES.has(base)) return false;
  if (SECRET_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (/^service-account.*\.json$/.test(base)) return true;
  return SECRET_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

export function isUntrackedArtifact(path: string): boolean {
  return normalizeRepoPath(path)
    .split("/")
    .some((part) => ARTIFACT_DIR_NAMES.has(part));
}

export function isProtectedBranch(
  branch: string | null,
  defaultBranch: string | null,
  extraProtected: readonly string[] = DEFAULT_PROTECTED_BRANCHES,
): boolean {
  if (!branch || branch === "HEAD") return true;
  const names = new Set(
    [...extraProtected, defaultBranch]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.toLowerCase()),
  );
  return names.has(branch.toLowerCase());
}

export function parseRemoteHost(url: string): string | null {
  const value = url.trim();
  if (!value) return null;
  if (
    /^[A-Za-z]:[\\/]/.test(value) ||
    value.startsWith("/") ||
    value.startsWith("\\\\") ||
    value.startsWith("./") ||
    value.startsWith("../") ||
    value.toLowerCase().startsWith("file:")
  ) {
    return null;
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
    try {
      const host = new URL(value).hostname.trim().toLowerCase();
      return host || null;
    } catch {
      return null;
    }
  }
  const scp = value.match(/^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)/);
  if (scp?.[1]) return scp[1].toLowerCase();
  return null;
}

export function isPublishRemoteUrl(
  url: string,
  publishHosts: readonly string[] = DEFAULT_PUBLISH_HOSTS,
): boolean {
  const host = parseRemoteHost(url);
  if (!host) return false;
  const allowed = new Set(publishHosts.map((item) => item.trim().toLowerCase()).filter(Boolean));
  return allowed.has(host);
}

export function publishRemotes(
  remotes: readonly RemoteInfo[],
  publishHosts: readonly string[] = DEFAULT_PUBLISH_HOSTS,
): RemoteInfo[] {
  const seen = new Set<string>();
  const selected: RemoteInfo[] = [];
  for (const remote of remotes) {
    if (!isPublishRemoteUrl(remote.url, publishHosts)) continue;
    const key = `${remote.name}\0${remote.url}`;
    if (seen.has(key)) continue;
    seen.add(key);
    selected.push(remote);
  }
  return selected;
}

export function relevantChanges(changes: readonly RepoChange[]): RepoChange[] {
  return changes.filter(
    (change) => !(change.untracked && isUntrackedArtifact(change.path)),
  );
}

export function secretChanges(changes: readonly RepoChange[]): string[] {
  return relevantChanges(changes)
    .filter((change) => !change.deleted)
    .map((change) => change.path)
    .filter(isSecretPath);
}

export function commitPaths(changes: readonly RepoChange[]): string[] {
  const paths: string[] = [];
  for (const change of changes) {
    if (!change.deleted && isSecretPath(change.path)) continue;
    if (change.untracked && isUntrackedArtifact(change.path)) continue;
    paths.push(change.path);
  }
  return paths;
}

export function parseProtectedBranches(value: string): string[] {
  const parsed = value
    .split(/[,\s]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_PROTECTED_BRANCHES];
}

export function parsePublishHosts(value: string): string[] {
  const parsed = value
    .split(/[,\s]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return parsed.length > 0 ? parsed : [...DEFAULT_PUBLISH_HOSTS];
}

export function samePathSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const expected = new Set(left.map(normalizeRepoPath));
  return right.every((path) => expected.has(normalizeRepoPath(path)));
}

export function repoIsEnvironmentWorktree(
  environment: { isWorktree: boolean; path: string | null },
  repoPath: string,
): boolean {
  if (!environment.isWorktree || !environment.path) return false;
  return normalizeFsPath(environment.path) === normalizeFsPath(repoPath);
}
