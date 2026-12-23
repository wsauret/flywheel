/** Staged global publication and recovery. An operation is authorized by its
 * originating tool call. */
import type { AsyncEventReadSurface, AsyncEventStateReadSurface } from "../../../../infra/substrate/store/event-store-types.js";
import { Log } from "../../../../infra/diagnostics/log.js";
import type { ProjectDirectories } from "../../../../infra/platform/files/directory-authorities.js";
import { skillStoreRoots } from "../../../../workflows/skills/skills.js";
import { reconcilePendingAudits, settlePendingAudit, type AuditWriter, type PendingAudit } from "./learning-journal.js";
import { runOperation } from "./global-skill-mutation-protocol.js";
import { planLockPaths, storeRootDirs } from "./skill-mutation-plan.js";
import {
  activeOperationIds, isTerminalState, OPENING_POINT, operationIdentity,
  quarantineManifest, readOperationManifest, writeOperationManifest, type OperationManifest,
} from "./skill-operation-manifest.js";
import { tryWithPackageLocksSync, withPackageLocks } from "../../../../infra/process/locks/package-directory-lock.js";
import { refuseBackgroundGlobalWrite, refuseUncontainedSkillStores, resultOfPlan } from "./skill-store.js";
import type { SkillMutationPlan, SkillStoreConfig, SkillStoreResult, SkillWriteOrigin } from "./skill-store-types.js";

const log = Log.create({ service: "global-skill-mutation" });

export interface PublishGlobalMutationInput {
  readonly config: SkillStoreConfig;
  readonly origin: SkillWriteOrigin;
  readonly plan: SkillMutationPlan;
  readonly sessionId: string;
  readonly toolUseId: string;
  readonly store?: AsyncEventStateReadSurface;
  readonly projectionReader?: AsyncEventReadSurface;
  readonly writer: AuditWriter;
  readonly openAudit: () => PendingAudit | undefined;
}

/** Publish an interactive mutation under package locks. The retained manifest
 * makes interrupted publication recoverable without another user decision. */
export async function publishGlobalSkillMutation(input: PublishGlobalMutationInput): Promise<SkillStoreResult> {
  const uncontained = refuseUncontainedSkillStores(input.config);
  if (uncontained) return { kind: "refused", error: uncontained };
  const plan = input.plan;
  if (plan.reach !== "global") return { kind: "refused", error: "This operation requires a global skill plan." };
  if (input.origin.kind === "review" || input.origin.kind === "pruner") {
    return { kind: "refused", error: refuseBackgroundGlobalWrite(input.origin.kind, plan.name) };
  }
  const roots = storeRootDirs(input.config);
  const globalRoot = roots.user;
  reconcileGlobalSkillOperations(globalRoot);
  const auditReader = input.projectionReader ?? input.store;
  if (auditReader) {
    await reconcilePendingAudits({ storeDir: globalRoot, workspace: input.config.projectRoot, reader: auditReader, writer: input.writer });
  }
  const origin = { sessionId: input.sessionId, interactionId: input.toolUseId };
  const operationId = operationIdentity(origin, plan.proposalId);
  const run = await withPackageLocks(planLockPaths(plan), async () => {
    const read = readOperationManifest(globalRoot, operationId);
    if (read.kind === "unusable") {
      quarantineManifest(globalRoot, operationId, read.reason);
      return { outcome: { kind: "refused" as const, error: `The global skill operation is unreadable (${read.reason}); nothing was applied.` }, pending: [] };
    }
    if (read.kind === "ok") {
      const current = read.manifest;
      if (isTerminalState(current.state)) return { outcome: { kind: "replayed" as const, manifest: current }, pending: [] };
      return runOperation(globalRoot, current);
    }
    const now = Date.now();
    const manifest: OperationManifest = {
      version: 2, ...OPENING_POINT, operationId,
      createdAt: now, updatedAt: now, globalStoreDir: roots.user,
      projectStoreDir: roots.project, origin, plan,
    };
    input.openAudit();
    writeOperationManifest(globalRoot, manifest);
    return runOperation(globalRoot, manifest);
  });
  for (const pending of run.pending) {
    if (!await settlePendingAudit(pending, input.writer)) break;
  }
  if (run.outcome.kind === "refused") return { kind: "refused", error: run.outcome.error };
  if (run.outcome.kind === "replayed") {
    const manifest = run.outcome.manifest;
    if (manifest.state === "refused") return { kind: "refused", error: manifest.outcomeDetail ?? `The change to "${manifest.plan.name}" was refused.` };
    const applied = resultOfPlan(manifest.plan);
    return applied.kind === "written" ? { ...applied, replayed: true } : applied;
  }
  return resultOfPlan(plan);
}

/** Finish the operations an earlier process left in flight. */
export function reconcileGlobalSkillOperations(globalRoot: string): void {
  for (const operationId of activeOperationIds(globalRoot)) {
    const read = readOperationManifest(globalRoot, operationId);
    if (read.kind === "absent") continue;
    if (read.kind === "unusable") {
      quarantineManifest(globalRoot, operationId, read.reason);
      continue;
    }
    log.info("resuming interrupted global skill operation", { operationId, state: read.manifest.state });
    const ran = tryWithPackageLocksSync(planLockPaths(read.manifest.plan), () => {
      const fresh = readOperationManifest(globalRoot, operationId);
      if (fresh.kind === "ok" && !isTerminalState(fresh.manifest.state)) runOperation(globalRoot, fresh.manifest);
    });
    if (!ran) log.info("global skill operation is held by another owner", { operationId });
  }
}

/** Settle every owned global store before a registry admits its packages. */
export function reconcileGlobalSkillStores(directories: ProjectDirectories): void {
  for (const root of skillStoreRoots(directories)) {
    if (root.owned && root.reach === "global") reconcileGlobalSkillOperations(root.dir);
  }
}
