/** The release machine's side of the VS Code Marketplace (ARCH-DISTRIBUTION-002, ARCH-DISTRIBUTION-032).
 *
 *  The Marketplace trusts only the workflow `vscode-marketplace.yml`, so this machine starts that workflow and waits
 *  for it. `vscode/scripts/marketplace.ts` is what the workflow runs.
 *
 *  Usage:
 *    bun run publish:extension          # prove that the workflow can obtain the credential; uploads nothing
 *    bun run publish:extension v0.1.8   # upload the extension of that public release; safe to repeat
 */

import { errorMessage } from "../src/infra/diagnostics/error-message.js";
import { github, runWorkflow, type GitHubCli } from "./github-workflow.js";

const WORKFLOW = "vscode-marketplace.yml";

/** Proves that the workflow can obtain the Marketplace credential. Uploads nothing, and throws when it cannot. */
export function checkMarketplaceCredential(gh: GitHubCli = github): void {
  runWorkflow(WORKFLOW, {}, gh);
}

/** Uploads the extension of the public release `tag` and returns when the Marketplace serves it. Returns what the
 *  person must know and do when that is not confirmed. */
export function publishExtension(tag: string, gh: GitHubCli = github): string | undefined {
  try {
    runWorkflow(WORKFLOW, { tag }, gh);
    return undefined;
  } catch (error) {
    return `Flywheel ${tag} is public, but the Marketplace is not confirmed to serve its VS Code extension: ${errorMessage(error)}\nretry only the extension, which never uploads one version twice: bun run publish:extension ${tag}`;
  }
}

/** What a rollback to `tag` leaves behind: the Marketplace has no way back to an earlier version. */
export function rollbackExtensionWarning(tag: string): string {
  return `the VS Code Marketplace keeps the newer extension, which can refuse to connect to ${tag}; publish a new release to bring both together again`;
}

if (import.meta.main) {
  const [tag, ...extra] = process.argv.slice(2);
  if (extra.length > 0) throw new Error("state at most one release tag");
  if (tag === undefined) {
    checkMarketplaceCredential();
    console.log("publish-extension: the workflow obtained the Marketplace credential; nothing was uploaded");
  } else {
    const failure = publishExtension(tag);
    if (failure !== undefined) {
      console.error(`publish-extension: ${failure}`);
      process.exit(1);
    }
    console.log(`publish-extension: the Marketplace serves the extension of ${tag}`);
  }
}
