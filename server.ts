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

const HOST_TIMEOUT_MS = 180_000;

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
      `${repo.label}: ${repo.branch ?? "?"} dirty=${repo.dirty} ahead=${repo.ahead} remotes=${repo.publishRemoteNames.join(",") || "-"}`,
    );
    if (repo.blockedReason) lines.push(`  blocked: ${repo.blockedReason}`);
    for (const change of repo.changes.slice(0, 40)) {
      lines.push(`  ${change.untracked ? "?" : "M"} ${change.path}`);
    }
    if (repo.changes.length > 40) {
      lines.push(`  … ${repo.changes.length - 40} more`);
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
        "После штатной кнопки Archive сохранить git, пока worktree ещё на диске. При ошибке worktree-тред разархивируется.",
      default: true,
    },
    protectedBranches: {
      type: "string",
      label: "Защищённые ветки",
      description:
        "Через запятую. На этих ветках и на default branch автокоммит и push запрещены.",
      default: "main,master",
    },
  });

  const host = bb.hosts.experimental_client({ contract: hostContract });

  const ports: ArchiveSavePorts = {
    async getThread(threadId) {
      return bb.sdk.threads.get({ threadId });
    },
    async getEnvironment(environmentId) {
      return bb.sdk.environments.get({ environmentId });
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
      await bb.sdk.threads.wait({
        threadId,
        status: "idle",
        timeoutMs: 60_000,
      });
    },
    async archiveThread(threadId) {
      await bb.sdk.threads.archive({ threadId });
    },
    async unarchiveThread(threadId) {
      await bb.sdk.threads.unarchive({ threadId });
    },
    async inspect(hostId, repos) {
      const result = await host.call(
        "inspectRepos",
        { repos },
        { hostId, timeoutMs: HOST_TIMEOUT_MS },
      );
      return result.repos;
    },
    async save(hostId, repos, message, protectedBranches) {
      const result = await host.call(
        "saveRepos",
        { repos, message, protectedBranches },
        { hostId, timeoutMs: HOST_TIMEOUT_MS },
      );
      return result.repos;
    },
    async confirmCheckout(threadId, plan) {
      const files = plan.repos
        .filter((repo) => !repo.isWorktree)
        .flatMap((repo) => repo.changes.map((change) => change.path))
        .slice(0, 40);
      const answer = await bb.ui.requestInput({
        threadId,
        rendererId: "confirm-checkout",
        title: "Сохранить изменения в каталоге проекта?",
        payload: {
          files,
          branches: plan.repos
            .filter((repo) => !repo.isWorktree)
            .map((repo) => repo.branch),
        },
        timeoutMs: 10 * 60_000,
      });
      return answer.outcome === "submitted";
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
            const threadId = threadIdFrom(input.options.thread, ctx.threadId);
            const { protectedBranches } = await settings.get();
            const plan = await inspectArchiveSave(
              ports,
              threadId,
              protectedBranches,
            );
            return {
              exitCode: plan.blocked ? 2 : 0,
              stdout: input.options.json
                ? JSON.stringify(plan)
                : formatPlan(plan),
            };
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
            const threadId = threadIdFrom(input.options.thread, ctx.threadId);
            const { protectedBranches } = await settings.get();
            const result = await runArchiveSave(ports, threadId, {
              archive: false,
              confirmCheckout: Boolean(input.options.yes),
              askCheckoutConfirm: false,
              protectedBranches,
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `saved ${result.repos.length} repos`,
            };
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
            const threadId = threadIdFrom(input.options.thread, ctx.threadId);
            const { protectedBranches } = await settings.get();
            const result = await runArchiveSave(ports, threadId, {
              archive: true,
              confirmCheckout: Boolean(input.options.yes),
              askCheckoutConfirm: false,
              protectedBranches,
            });
            return {
              exitCode: 0,
              stdout: input.options.json
                ? JSON.stringify(result)
                : `archived ${result.threadId} after saving ${result.repos.length} repos`,
            };
          },
        }),
      },
    }),
  );

  bb.events.on("thread.archived", async ({ thread }) => {
    const { safetyNet, protectedBranches } = await settings.get();
    if (!safetyNet) return;
    await safetyNetAfterArchive(ports, thread.id, protectedBranches);
  });
}
