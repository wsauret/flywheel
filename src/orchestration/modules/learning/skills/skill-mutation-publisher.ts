/** Journal-before-publication boundary for managed skill mutations. */
import { projectSkillsDir } from "../../../../infra/platform/files/paths.js";
import { randomUUID } from "node:crypto";
import type { FactRecorder } from "../../../../infra/substrate/facts/fact-recorder.js";
import type { AsyncEventReadSurface, AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import { skillWrittenFact, type SkillWrittenFact } from "../../../../workflows/skills/skill-facts.js";
import { discardPendingAudit, openPendingAudit, settlePendingAudit, type AuditWriter, type PendingAudit } from "./learning-journal.js";
import { publishGlobalSkillMutation } from "./global-skill-mutation.js";
import { packageDigestAt } from "./skill-package-planning.js";
import { planSkillMutation, planStaleness } from "./skill-mutation-plan.js";
import { applyPlannedMutation, refuseUncontainedSkillStores } from "./skill-store.js";
import type { SkillMutationPlan, SkillStoreConfig, SkillStoreResult, SkillWriteOrigin } from "./skill-store-types.js";

export type SkillMutationPublication =
  | { readonly kind: "settled"; readonly result: Extract<SkillStoreResult, { kind: "written" }> }
  | { readonly kind: "published_unsettled"; readonly result: Extract<SkillStoreResult, { kind: "written" }>; readonly pending: PendingAudit }
  | { readonly kind: "stale"; readonly error: string }
  | { readonly kind: "refused"; readonly error: string };

export interface PublishSkillMutationInput {
  readonly config: SkillStoreConfig;
  readonly origin: SkillWriteOrigin;
  readonly plan: SkillMutationPlan;
  readonly writer?: Pick<FactRecorder<SkillWrittenFact>, "record">;
  readonly guard?: () => boolean | Promise<boolean>;
  readonly currentRevision?: () => ReturnType<SkillStoreConfig["registry"]>;
  readonly global?: { readonly sessionId: string; readonly toolUseId: string; readonly store?: AsyncEventStateReadSurface; readonly projectionReader?: AsyncEventReadSurface; readonly writer: AuditWriter };
}

/** Publishes one admitted plan only after its exact audit intent is durable. */
export async function publishSkillMutation(input: PublishSkillMutationInput): Promise<SkillMutationPublication> {
  if (!input.writer) return { kind: "refused", error: `Skill "${input.plan.name}" cannot publish without a durable attribution writer.` };
  if (input.plan.reach === "global" && !input.global) return { kind: "refused", error: "A global skill change requires a durable session writer and tool call id." };
  let pending: PendingAudit | undefined;
  const openAudit = (): PendingAudit | undefined => {
    if (!input.writer) return undefined;
    if (pending) return pending;
    const outcome = input.plan.outcome;
    const destination = outcome.destination.dir;
    const intended = outcome.kind === "archive" || outcome.kind === "restore"
      ? {
          kind: "archive" as const,
          source: outcome.source.dir,
          sourceSha256: input.plan.basePackageSha256 ?? outcome.package.identity.sha256,
          destination,
          destinationPrevious: packageDigestAt(destination) ?? null,
          destinationSha256: outcome.package.identity.sha256,
        }
      : {
          kind: "package" as const,
          dir: destination,
          sha256: outcome.package.identity.sha256,
          previous: packageDigestAt(destination) ?? null,
        };
    pending = openPendingAudit({
      storeDir: input.plan.root === "project" ? projectSkillsDir(input.config.stateDir) : `${input.config.userDataRoot}/skills`,
      workspace: input.config.projectRoot,
      fact: skillWrittenFact({
        name: input.plan.name,
        action: input.plan.action,
        reach: input.plan.reach,
        origin: factOrigin(input.origin),
        writeId: randomUUID(),
        proposalId: input.plan.proposalId,
        contentHash: input.plan.contentHash,
        packageIdentity: input.plan.outcome.package.identity,
        description: input.plan.description,
      }),
      intended,
    });
    return pending;
  };

  const result = input.plan.reach === "global" && input.global
    ? await publishGlobalSkillMutation({ config: input.config, origin: input.origin, plan: input.plan, ...input.global, openAudit })
    : await applyPlannedMutation(input.plan, input.guard, { currentRevision: input.currentRevision, openAudit });
  if (result.kind === "refused") {
    if (pending) discardPendingAudit(pending);
    return planStaleness(input.plan) ? { kind: "stale", error: result.error } : { kind: "refused", error: result.error };
  }
  if (!pending || !input.writer || result.replayed) return { kind: "settled", result };
  return await settlePendingAudit(pending, input.writer)
    ? { kind: "settled", result }
    : { kind: "published_unsettled", result, pending };
}

/** Reverse an archive for the person, from the project store. The recorded write
 *  counts as activity of the skill, so the lifecycle pass does not archive it
 *  again at once. A global package is refused, because only an interactive tool
 *  call may change the global store. */
export async function restoreSkill(config: SkillStoreConfig, name: string, writer: Pick<FactRecorder<SkillWrittenFact>, "record">): Promise<SkillMutationPublication> {
  const uncontained = refuseUncontainedSkillStores(config);
  if (uncontained) return { kind: "refused", error: uncontained };
  const origin = { kind: "user" } as const;
  const planned = planSkillMutation(config, origin, { kind: "restore", name });
  if (planned.kind === "refused") return planned;
  if (planned.plan.reach === "global") {
    return { kind: "refused", error: `Skill "${name}" is archived in the global store, and this command restores only project skills. To restore it, ask the agent in a Flywheel session to restore the global skill "${name}": it calls skill_manage with action "restore" and reach "global".` };
  }
  return publishSkillMutation({ config, origin, plan: planned.plan, writer });
}

function factOrigin(origin: SkillWriteOrigin): SkillWrittenFact["payload"]["origin"] {
  return origin.kind === "review" ? { kind: "review", reviewRunId: origin.reviewRunId } : origin;
}
