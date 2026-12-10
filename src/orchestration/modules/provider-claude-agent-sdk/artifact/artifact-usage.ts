import type { ProviderAvailabilityOwner } from "../../../agent-runtime/llm/routing/provider-availability-types.js";
import { getSharedProviderAvailability } from "../../../agent-runtime/llm/routing/shared-provider-availability.js";
import { processUsageReadings } from "../account-usage.js";
import { extraUsageOf } from "../bridge/extra-usage-guard.js";
import { cliLogin } from "../login/cli-login.js";
import { CLAUDE_AGENT_SDK_PROVIDER_ID } from "../names.js";
import type { ArtifactUsageGuard } from "./artifact-engine.js";
import type { ArtifactLogin } from "./artifact-tool.js";

/** Where one login stands for an artifact engine: whether Flywheel holds it back now, and until when, and the usage
 *  guard of the engine's requests. */
interface ArtifactUsage {
  /** The end of the login's hold, in epoch ms, or undefined when the login may serve requests. */
  readonly heldUntilMs: number | undefined;
  readonly guard: ArtifactUsageGuard;
}

/**
 * The usage standing of `login` in the auth profile `profileId` (PI-MODEL-078). It reads and marks the same account
 * row as the login's chat route: its included spend mode, or the metered one of a usage-only account. An artifact
 * engine has no paid-use admission, so extra usage is refused on every account with included usage, also when paid
 * use is on for the chat route. A stop of the guard and a spent plan limit mark the row, which holds the login for
 * its chat route too.
 */
export function artifactUsage(profileId: string, login: ArtifactLogin, owner: ProviderAvailabilityOwner = getSharedProviderAvailability()): ArtifactUsage {
  const candidate = { kind: "subscription", providerId: CLAUDE_AGENT_SDK_PROVIDER_ID, instanceId: login.accountId, spendMode: login.billing === "metered" ? "direct_api" : "included" } as const;
  const availability = owner.forCandidates(profileId, [candidate]);
  availability.refreshProjection();
  const standing = availability.genericQuotaStanding(candidate);
  const { configDir } = login.config;
  return {
    heldUntilMs: standing.kind === "suppressed" ? standing.exhaustion.resetsAtMs : undefined,
    guard: {
      extraUsage: extraUsageOf(candidate.spendMode),
      // As on the chat route: a token login's reports state the extra-usage state, and a usage-based login's do not.
      reportsExtraUsage: login.config.engineToken !== undefined || cliLogin(configDir)?.reportsExtraUsage === true,
      markQuotaExhausted: (resetsAtMs, cause) => cause === "extra-usage-stop" ? availability.markExtraUsageStop(candidate, resetsAtMs) : availability.markQuotaExhausted(candidate, resetsAtMs),
      // The artifact tool reaches no notify seam. The stop's error tells the chat, and the marked row holds the login.
      onStop: () => {},
      recordUsage: (windows) => { processUsageReadings.record({ configDir, accountId: login.accountId }, windows, Date.now()); },
    },
  };
}
