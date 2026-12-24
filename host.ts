import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.js";
import { GitError, inspectRepos, saveRepos } from "./git-ops.js";

function asHostError(error: unknown): never {
  if (error instanceof GitError) {
    throw new Error(`${error.code}: ${error.message}`);
  }
  throw error;
}

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    inspectRepos: async ({ repos }, context) => {
      try {
        return { repos: await inspectRepos(repos, context.signal) };
      } catch (error) {
        asHostError(error);
      }
    },
    saveRepos: async ({ repos, message, protectedBranches }, context) => {
      try {
        return {
          repos: await saveRepos(
            repos,
            message,
            protectedBranches,
            context.signal,
          ),
        };
      } catch (error) {
        asHostError(error);
      }
    },
  },
});
