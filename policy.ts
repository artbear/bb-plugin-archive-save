export const DEFAULT_PROTECTED_BRANCHES = ["main", "master"] as const;

const SECRET_BASENAMES = new Set([
  ".env",
  ".env.local",
  ".env.production",
  ".env.development",
  "credentials.json",
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "secrets.json",
]);

const SECRET_SUFFIXES = [".pem", ".key", ".p12", ".pfx", ".keystore"];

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
};

export type RemoteInfo = {
  name: string;
  url: string;
};

export function normalizeRepoPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\.\//, "");
}

export function isSecretPath(path: string): boolean {
  const normalized = normalizeRepoPath(path);
  const base = normalized.split("/").pop()?.toLowerCase() ?? "";
  if (SECRET_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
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

export function isPublishRemoteUrl(url: string): boolean {
  const value = url.trim().toLowerCase();
  if (!value) return false;
  if (value.includes("github.com") || value.includes("gitlab.com")) return true;
  if (value.includes("gitlab.")) return true;
  if (value.includes("git-1c.infostart.ru")) return true;
  return false;
}

export function publishRemotes(remotes: readonly RemoteInfo[]): RemoteInfo[] {
  const seen = new Set<string>();
  const selected: RemoteInfo[] = [];
  for (const remote of remotes) {
    if (!isPublishRemoteUrl(remote.url)) continue;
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
    .map((change) => change.path)
    .filter(isSecretPath);
}

export function commitPaths(changes: readonly RepoChange[]): string[] {
  const paths: string[] = [];
  for (const change of changes) {
    if (isSecretPath(change.path)) continue;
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
