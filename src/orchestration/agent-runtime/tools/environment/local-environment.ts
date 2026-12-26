import { realpath, stat } from "node:fs/promises";
import { refreshGitStatus } from "../../../../infra/environment/env-detection.js";
import { canonicalDirectory, resolveExecutionDirectoryInput } from "../../../../infra/platform/files/directory-authorities.js";
import { resolveCanonicalMutationPath } from "../../../../infra/process/locks/file-mutation-queue.js";
import { environmentFacts } from "../../llm/history/runtime-reminders.js";
import { toolPathOf } from "../files/tool-paths.js";
import { readImage } from "../read/read.js";
import type { ExecutionEnvironment } from "./execution-environment.js";

/** The project's computer as an agent's execution environment. */
export const LOCAL_ENVIRONMENT: ExecutionEnvironment = {
  async facts(cwd) {
    await refreshGitStatus(cwd);
    return environmentFacts(cwd);
  },
  snapshot: (scope, home) => home(scope),
  directory: async (from, requested, label) => canonicalDirectory(resolveExecutionDirectoryInput(from, requested), label),
  mutationPath: resolveCanonicalMutationPath,
  files: {
    canonicalPath: (path) => realpath(path),
    pathExists: (path) => stat(path).then(() => true, () => false),
    fileExists: (path) => stat(path).then((entry) => entry.isFile(), () => false),
    async readText(path, maxBytes) {
      const file = Bun.file(path);
      if (maxBytes !== undefined && file.size > maxBytes) {
        throw new Error(`${path} is ${file.size} bytes; maximum is ${maxBytes} bytes`);
      }
      return file.text();
    },
  },
  loadImage: async (path, context) => readImage(await toolPathOf(context, path), context.executionCwd),
  tool: (_registrationId, tool) => tool,
  streamingEditValidation: (home) => home,
  workCopy: undefined,
};

/** The environment that `holder` carries, or the project's computer when it carries none: the person's chat, a side
 *  call, a headless run, and every agent whose launch gave it no other. */
export function executionEnvironmentOf(holder: { readonly executionEnvironment?: ExecutionEnvironment }): ExecutionEnvironment {
  return holder.executionEnvironment ?? LOCAL_ENVIRONMENT;
}
