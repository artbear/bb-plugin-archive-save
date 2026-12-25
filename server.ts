import {
  defineCli,
  cliCommand,
  PluginCliError,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import { hostContract, rpcContract } from "./contract.js";
import {
  inspectArchiveSave,
  runArchiveSave,
  safetyNetAfterArchive,
  type ArchiveSavePorts,
  type RepoRef,
} from "./orchestrate.js";
import { parsePublishHosts } from "./policy.js";

const HOST_TIMEOUT_MS = 20 * 60_000;
const WAIT_IDLE_MS = 60_000;

function threadIdFrom(
  explicit: string | undefined,
  ctxThreadId: string | undefined,
): string {
  const threadId = explicit ?? ctxThreadId;
  if (!threadId) {
    throw new PluginCliError("thread id is required", {
      code: "thread_required",
      hint: "Pass --thread <thread-id> or run the command from the thread.",
    });
  }
  return threadId;
}

function asCliError(error: unknown): never {
  if (error instanceof PluginCliError) throw error;
  throw new PluginCliError(error instanceof Error ? error.message : String(error), {
    code: "archive_save_failed",
    exitCode: 1,
  });
}

function formatPlan(plan: Awaited<ReturnType<typeof inspectArchiveSave>>): string {
  const lines = [
    `thread ${plan.threadId}${plan.title ? ` · ${plan.title}` : ""}`,
    plan.blocked ? "blocked: yes" : "blocked: no",
    plan.needsCheckoutConfirm
      ? "checkout confirmation: required"
      : "checkout confirmation: not required",
  ];
  if (plan.repos.length === 0) {
    lines.push("no git repositories in the thread environments");
  }
  for (const repo of plan.repos) {
    lines.push(
      `${repo.label}: ${repo.branch ?? "?"} dirty=${repo.dirty} ahead=${repo.ahead} remotes=${repo.publishRemoteNames.join(",") || "-"} files=${repo.changeCount}`,
    );
    if (repo.blockedReason) lines.push(`  blocked: ${repo.blockedReason}`);
    for (const path of repo.commitPaths.slice(0, 40)) {
      lines.push(`  ${path}`);
    }
    if (repo.commitPaths.length > 40) {
      lines.push(`  … ${repo.commitPaths.length - 40} more`);
    }
  }
  return lines.join("\n");
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    safetyNet: {
      type: "boolean",
      label: "Страховка после обычной архивации",
      description:
        "После штатной кнопки Archive сохранить git worktree, пока папка ещё на диске. При ошибке worktree-тред разархивируется, если окружение ещё можно вернуть.",
      default: true,
    },
    protectedBranches: {
      type: "string",
      label: "Защищённые ветки",
      description:
        "Через запятую. На этих ветках и на default branch автокоммит и push запрещены.",
      default: "main,master",
    },
    publishHosts: {
      type: "string",
      label: "Хосты для push",
      description:
        "Через запятую. Плагин пушит только на один целевой remote, если его хост есть в этом списке.",
      default: "github.com,gitlab.com,git-1c.infostart.ru",
    },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });
  const selfArchived = new Set<string>();

  async function currentPublishHosts(): Promise<string[]> {
    const { publishHosts } = await settings.get();
    return parsePublishHosts(publishHosts);
  }

  const ports: ArchiveSavePorts = {
    async getThread(threadId) {
      return bb.sdk.threads.get({ threadId });
    },
    async getEnvironment(environmentId) {
      const environment = await bb.sdk.environments.get({ environmentId });
      return {
        id: environment.id,
        hostId: environment.hostId,
        path: environment.path,
        name: environment.name,
        status: environment.status,
        isGitRepo: environment.isGitRepo,
        isWorktree: environment.isWorktree,
        defaultBranch: environment.defaultBranch,
        lifecycle: {
          phase: environment.lifecycle.phase,
          retireAt: environment.lifecycle.retireAt,
        },
      };
    },
    async listRepos(environmentId) {
      const response = await bb.sdk.environments.experimental_repos({
        environmentId,
      });
      const repos: RepoRef[] = response.repos.map((repo) => ({
        path: repo.rootPath || repo.path,
        label: repo.label || repo.path,
      }));
      return repos;
    },
    async listCascadeThreadIds(threadId) {
      const cascade = await bb.sdk.threads.experimental_listCascade({
        threadIds: [threadId],
        action: "archive",
      });
      const ids = new Set<string>([threadId]);
      for (const row of cascade.threads) {
        ids.add(row.threadId);
        for (const id of row.cascadeThreadIds) ids.add(id);
      }
      return [...ids];
    },
    async stopThread(threadId) {
      await bb.sdk.threads.stop({ threadId });
    },
    async waitIdle(threadId) {
      const deadline = Date.now() + WAIT_IDLE_MS;
      while (Date.now() < deadline) {
        const thread = await bb.sdk.threads.get({ threadId });
        if (thread.status === "idle" || thread.status === "error") return;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      throw new Error(`thread ${threadId} did not become idle`);
    },
    async archiveThread(threadId) {
      const ids = await ports.listCascadeThreadIds(threadId);
      for (const id of ids) selfArchived.add(id);
      await bb.sdk.threads.archive({ threadId });
    },
    async unarchiveThread(threadId) {
      await bb.sdk.threads.unarchive({ threadId });
    },
    async inspect(hostId, repos, signal) {
      const result = await host.call(
        "inspectRepos",
        { repos, publishHosts: await currentPublishHosts() },
        { hostId, timeoutMs: HOST_TIMEOUT_MS, signal },
      );
      return result.repos;
    },
    async save(hostId, repos, message, protectedBranches, signal) {
      const saved = [];
      for (const repo of repos) {
        const result = await host.call(
          "saveRepos",
          {
            repos: [repo],
            message,
            protectedBranches,
            publishHosts: await currentPublishHosts(),
          },
          { hostId, timeoutMs: HOST_TIMEOUT_MS, signal },
        );
        saved.push(...result.repos);
      }
      return saved;
    },
    async confirmCheckout(threadId, plan) {
      const checkoutRepos = plan.repos.filter((repo) => !repo.isWorktree);
      const files = checkoutRepos.flatMap((repo) => repo.commitPaths).slice(0, 40);
      const fileCount = checkoutRepos.reduce(
        (sum, repo) => sum + repo.commitPaths.length,
        0,
      );
      const answer = await bb.ui.requestInput({
        threadId,
        rendererId: "confirm-checkout",
        title: "Сохранить изменения в каталоге проекта?",
        payload: {
          files,
          fileCount,
          branches: checkoutRepos.map((repo) => repo.branch),
        },
        timeoutMs: 10 * 60_000,
      });
      return answer.outcome === "submitted";
    },
    async notifyThread(threadId, message) {
      await bb.sdk.threads.updatePluginMetadata({
        threadId,
        set: {
          safetyNetError: message,
          safetyNetErrorAt: Date.now(),
        },
      });
    },
    log(level, message) {
      bb.log[level](message);
    },
  };

  bb.rpc.register(rpcContract, {
    async inspect({ threadId }) {
      const { protectedBranches } = await settings.get();
      return inspectArchiveSave(ports, threadId, protectedBranches);
    },
    async run({ threadId, archive, confirmCheckout }) {
      const { protectedBranches } = await settings.get();
      return runArchiveSave(ports, threadId, {
        archive,
        confirmCheckout,
        askCheckoutConfirm: !confirmCheckout,
        protectedBranches,
      });
    },
  });

  bb.cli.register(
    defineCli({
      name: "archive-save",
      summary: "Save thread git changes, push, and archive",
      commands: {
        inspect: cliCommand({
          summary: "Show git status for a thread before archive-save",
          options: {
            thread: {
              type: "string",
              description: "Thread id; defaults to the current thread",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            try {
              const threadId = threadIdFrom(input.options.thread, ctx.threadId);
              const { protectedBranches } = await settings.get();
              const plan = await inspectArchiveSave(
                ports,
                threadId,
                protectedBranches,
                false,
                ctx.signal,
              );
              return {
                exitCode: plan.blocked ? 2 : 0,
                stdout: input.options.json
                  ? JSON.stringify(plan)
                  : formatPlan(plan),
              };
            } catch (error) {
              asCliError(error);
            }
          },
        }),
        save: cliCommand({
          summary: "Commit and push without archiving",
          options: {
            thread: {
              type: "string",
              description: "Thread id; defaults to the current thread",
            },
            yes: {
              type: "boolean",
              description: "Confirm saving a dirty project checkout",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            try {
              const threadId = threadIdFrom(input.options.thread, ctx.threadId);
              const { protectedBranches } = await settings.get();
              const result = await runArchiveSave(ports, threadId, {
                archive: false,
                confirmCheckout: Boolean(input.options.yes),
                askCheckoutConfirm: false,
                protectedBranches,
                signal: ctx.signal,
              });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify(result)
                  : `saved ${result.repos.length} repos`,
              };
            } catch (error) {
              asCliError(error);
            }
          },
        }),
        run: cliCommand({
          summary: "Commit, push, then archive the thread",
          options: {
            thread: {
              type: "string",
              description: "Thread id; defaults to the current thread",
            },
            yes: {
              type: "boolean",
              description: "Confirm saving a dirty project checkout",
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input, ctx) {
            try {
              const threadId = threadIdFrom(input.options.thread, ctx.threadId);
              const { protectedBranches } = await settings.get();
              const result = await runArchiveSave(ports, threadId, {
                archive: true,
                confirmCheckout: Boolean(input.options.yes),
                askCheckoutConfirm: false,
                protectedBranches,
                signal: ctx.signal,
              });
              return {
                exitCode: 0,
                stdout: input.options.json
                  ? JSON.stringify(result)
                  : `archived ${result.threadId} after saving ${result.repos.length} repos`,
              };
            } catch (error) {
              asCliError(error);
            }
          },
        }),
      },
    }),
  );

  bb.events.on("thread.archived", async ({ thread }) => {
    if (selfArchived.delete(thread.id)) return;
    const { safetyNet, protectedBranches } = await settings.get();
    if (!safetyNet) return;
    await safetyNetAfterArchive(ports, thread.id, protectedBranches);
  });
}
