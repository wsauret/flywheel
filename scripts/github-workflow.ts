import { errorMessage } from "../src/infra/diagnostics/error-message.js";
import { OFFICIAL_RELEASE_REPOSITORY } from "./release-contract.js";

/** Runs one GitHub CLI command and returns its stdout. Throws when it fails. */
export type GitHubCli = (args: readonly string[]) => string;

export const github: GitHubCli = (args) => {
  const result = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "inherit", windowsHide: true });
  if (result.exitCode !== 0) throw new Error(`gh ${args.join(" ")} failed`);
  return result.stdout.toString();
};

/** The options that name the official repository, which holds every workflow that a release starts. */
export const OFFICIAL_REPOSITORY_OPTIONS = ["--repo", OFFICIAL_RELEASE_REPOSITORY] as const;

/** Starts `workflow` of the official repository on main and waits for its end. Throws when it does not start or does
 *  not succeed; a run whose guard skips every job does not succeed either. */
export function runWorkflow(workflow: string, inputs: { readonly [name: string]: string }, gh: GitHubCli) {
  const fields = Object.entries(inputs).flatMap(([name, value]) => ["-f", `${name}=${value}`]);
  const url = gh(["workflow", "run", workflow, "--ref", "main", ...fields, ...OFFICIAL_REPOSITORY_OPTIONS]).trim();
  const prefix = `https://github.com/${OFFICIAL_RELEASE_REPOSITORY}/actions/runs/`;
  const id = url.slice(prefix.length);
  if (!url.startsWith(prefix) || !/^\d+$/.test(id)) throw new Error(`Expected the run URL of ${workflow} from gh workflow run`);
  console.log(`Waiting for ${url}`);
  try {
    gh(["run", "watch", id, "--exit-status", ...OFFICIAL_REPOSITORY_OPTIONS]);
  } catch (error) {
    throw new Error(`${url} did not succeed: ${errorMessage(error)}`, { cause: error });
  }
  return { id, url };
}
