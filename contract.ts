import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const repoChangeSchema = z
  .object({
    path: z.string(),
    untracked: z.boolean(),
    deleted: z.boolean(),
  })
  .strict();

export const remoteInfoSchema = z
  .object({
    name: z.string(),
    url: z.string(),
  })
  .strict();

export const gitRepoRefSchema = z
  .object({
    path: z.string().min(1),
    label: z.string().min(1),
    defaultBranch: z.string().nullable().optional(),
  })
  .strict();

export const inspectedRepoSchema = z
  .object({
    path: z.string(),
    label: z.string(),
    branch: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    head: z.string().nullable(),
    dirty: z.boolean(),
    ahead: z.number().int().nonnegative(),
    changes: z.array(repoChangeSchema),
    changeCount: z.number().int().nonnegative(),
    commitPaths: z.array(z.string()),
    secretPaths: z.array(z.string()),
    hostBlockReason: z.string().nullable(),
    remotes: z.array(remoteInfoSchema),
    publishRemoteNames: z.array(z.string()),
  })
  .strict();

export const savedRepoSchema = inspectedRepoSchema
  .extend({
    committed: z.boolean(),
    commitSha: z.string().nullable(),
    pushed: z.array(z.string()),
  })
  .strict();

export const hostContract = defineRpcContract({
  inspectRepos: {
    input: z
      .object({
        repos: z.array(gitRepoRefSchema),
        publishHosts: z.array(z.string().min(1)),
      })
      .strict(),
    output: z.object({ repos: z.array(inspectedRepoSchema) }).strict(),
  },
  saveRepos: {
    input: z
      .object({
        repos: z.array(gitRepoRefSchema),
        message: z.string().min(1).max(200),
        protectedBranches: z.array(z.string().min(1)),
        publishHosts: z.array(z.string().min(1)),
      })
      .strict(),
    output: z.object({ repos: z.array(savedRepoSchema) }).strict(),
  },
});

export const planRepoSchema = inspectedRepoSchema
  .extend({
    environmentId: z.string(),
    hostId: z.string(),
    isWorktree: z.boolean(),
    blockedReason: z.string().nullable(),
  })
  .strict();

export const archiveSavePlanSchema = z
  .object({
    threadId: z.string(),
    title: z.string().nullable(),
    needsCheckoutConfirm: z.boolean(),
    blocked: z.boolean(),
    repos: z.array(planRepoSchema),
  })
  .strict();

export const archiveSaveResultSchema = z
  .object({
    threadId: z.string(),
    archived: z.boolean(),
    repos: z.array(
      savedRepoSchema
        .extend({
          environmentId: z.string(),
          hostId: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

export const rpcContract = defineRpcContract({
  inspect: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: archiveSavePlanSchema,
  },
  run: {
    input: z
      .object({
        threadId: z.string().min(1),
        archive: z.boolean(),
        confirmCheckout: z.boolean(),
      })
      .strict(),
    output: archiveSaveResultSchema,
  },
});
