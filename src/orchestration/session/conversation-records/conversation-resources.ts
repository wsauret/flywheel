import { dirname, join } from "node:path";
import { sessionScratchDir } from "../../../infra/platform/files/paths.js";

/** The disposable scratch directory of a conversation, without creating it. A conversation that was imported from a
 *  workflow keeps the scratch directory of that workflow. */
export function conversationScratchDir(sessionDir: string | undefined, imported?: { readonly workflowId: string }): string | undefined {
  if (!sessionDir) return undefined;
  return sessionScratchDir(imported ? join(dirname(sessionDir), imported.workflowId) : sessionDir);
}
