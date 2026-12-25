import { authDir } from "../../../../infra/platform/files/paths.js";
import { moduleRuntimeHandle } from "../../../../infra/definitions/modules/module-runtime.js";
import type { LauncherScope } from "../../../../infra/process-supervisor.js";
import type { KernelToolDeps } from "../../../agent-runtime/tools/kernel-tool-deps.js";
import type { ToolDeclaration } from "../../../module-contract/module-seams.js";
import { cliLaunch, type ClaudeAgentSdkSeams } from "../cli-launch.js";
import { profileClaudeAccounts } from "../login/cli-login.js";
import { CLAUDE_AGENT_SDK_MODULE_ID } from "../names.js";
import { ArtifactLoginHeld } from "./artifact-results.js";
import { createArtifactTool, type ArtifactLogin, type ArtifactOwner } from "./artifact-tool.js";

/** What one runner's artifact tool keeps: the launch authority that its engines start under, and for each artifact url
 *  the login that answered for it and the version that the chat last published or fetched. */
interface ArtifactRuntime {
  readonly launcher: LauncherScope;
  readonly owners: Map<string, ArtifactOwner>;
}

export const artifactRuntime = moduleRuntimeHandle<ArtifactRuntime>(CLAUDE_AGENT_SDK_MODULE_ID);

/** The runtime of a runner that holds launch authority; a runner without one starts no engine, so it has none. */
export function createArtifactRuntime(launcher: LauncherScope | undefined): ArtifactRuntime | undefined {
  return launcher === undefined ? undefined : { launcher, owners: new Map() };
}

/** The Claude sign-ins of the request's auth profile, in the profile's order, each with the engine launch that
 *  serves it, or why there is none. A setup token can only make model requests, so it publishes no artifact. The read is
 *  of the profile's login folders, as the provider's own account list reads them, so a sign-in that the person adds or
 *  ends counts at the next request. */
function profileLogins(kernel: Pick<KernelToolDeps, "userDataRoot" | "runtimeConfig">, launcher: LauncherScope, seams: ClaudeAgentSdkSeams): readonly ArtifactLogin[] | { readonly reason: string } {
  const accounts = profileClaudeAccounts(authDir(kernel.userDataRoot, kernel.runtimeConfig.profileId), seams.account?.().home);
  const logins = accounts.filter(({ token }) => token === undefined).flatMap((account) => {
    const launch = cliLaunch({ type: "external", configDir: account.configDir }, launcher, seams);
    return launch.kind === "ready" ? [{ accountId: account.accountId, ...(account.billing === undefined ? {} : { billing: account.billing }), config: launch.config }] : [];
  });
  if (logins.length > 0) return logins;
  return { reason: accounts.some(({ token }) => token !== undefined) ? "a Claude setup token cannot publish artifacts, and the auth profile has no other Claude sign-in" : "the auth profile has no Claude sign-in" };
}

/** The artifact tool's policy and its one registration. The tool is omitted, with the reason, for a runner that can
 *  start no engine and for a profile with no Claude sign-in other than a setup token (PI-CAP-024). */
export function artifactToolDeclaration(seams: ClaudeAgentSdkSeams) {
  return {
    category: "opt-in",
    action: "shell_exec",
    cloneInheritance: "inherit",
    learningReviewExecutable: false,
    semanticBundle: null,
    personaBaseline: false,
    registryOrder: 24,
    registrations: {
      artifact: {
        capabilities: [],
        create: ({ kernel, modules }) => {
          const runtime = modules.get(artifactRuntime);
          if (runtime === undefined) return { reason: "this runner holds no launch authority for the Claude engine" };
          const logins = profileLogins(kernel, runtime.launcher, seams);
          if ("reason" in logins) return logins;
          return { tool: createArtifactTool({
            logins,
            owners: runtime.owners,
            // The engine loads the Agent SDK and the usage owner, which stay off the module's load path until an action runs.
            run: async (login, action, signal) => {
              const [{ runArtifactEngine }, { artifactUsage }] = await Promise.all([import("./artifact-engine.js"), import("./artifact-usage.js")]);
              const usage = artifactUsage(kernel.runtimeConfig.profileId, login);
              if (usage.heldUntilMs !== undefined) throw new ArtifactLoginHeld(`Flywheel holds this Claude sign-in until ${new Date(usage.heldUntilMs).toISOString()}: it reached a usage limit, or extra usage served a request while paid use is off.`);
              return runArtifactEngine(login.config, usage.guard, action, signal);
            },
          }) };
        },
      },
    },
  } as const satisfies ToolDeclaration<never>;
}

/** The chat guidance that the module states while the tool is exposed: artifacts are an offer, never automatic. It
 *  names the claude-artifact skill only while the skill tool is exposed too (PI-CAP-021). */
export function artifactPromptFragment(skillExposed: boolean): string {
  return [
    "## Claude artifacts",
    "",
    `The artifact tool publishes a page as a private artifact on claude.ai, on the person's Claude sign-in, and reads and answers the comments that viewers leave on it.${skillExposed ? " When the person asks for an artifact, or asks to build or change a page there, load the claude-artifact skill first and follow it." : ""}`,
    "Reach claude.ai artifacts only through the artifact tool, which runs inside Flywheel on the person's Claude sign-in and starts no browser.",
    "When a design settles or a research report finishes, and a visual or interactive page would serve the person better than text, offer once to build it as an artifact. Never publish without the person asking for it.",
  ].join("\n");
}
