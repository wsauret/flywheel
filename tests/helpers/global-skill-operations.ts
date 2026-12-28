/** Fixtures for global skill recovery tests. Plans, publications, and records
 *  go through the production planner, publisher, and strict manifest codec. */

import { asAsyncEventReadSurface, asAsyncEventWriter, type LocalSqliteEventStore } from "../../src/infra/substrate/store/event-store-types.js";
import type { ProjectDirectories } from "../../src/infra/platform/files/directory-authorities.js";
import { createSqliteEventStore } from "../../src/infra/substrate/store/sqlite-event-store.js";
import { publishGlobalSkillMutation } from "../../src/orchestration/modules/learning/skills/global-skill-mutation.js";
import { planSkillMutation } from "../../src/orchestration/modules/learning/skills/skill-mutation-plan.js";
import {
  advanceOperationManifest,
  OPENING_POINT,
  operationIdentity,
  readOperationManifest,
  writeOperationManifest,
  type OperationManifest,
} from "../../src/orchestration/modules/learning/skills/skill-operation-manifest.js";
import type { SkillMutation, SkillMutationPlan, SkillStoreConfig, SkillStoreResult, SkillWriteOrigin } from "../../src/orchestration/modules/learning/skills/skill-store-types.js";
import { createSessionFactWriter, type SessionFactWriter } from "../../src/orchestration/session/persistence/session-fact-writer.js";
import { publishSkillRevision } from "../../src/workflows/skills/skill-schema.js";
import { loadSkillDefinitions, ownedSkillStoreDirs } from "../../src/workflows/skills/skills.js";
import { projectFolders } from "./directories.js";

type InterruptedOperationState = "claimed" | "staged" | "hidden" | "published";

function interruptedManifestAt(claimed: OperationManifest, state: InterruptedOperationState): OperationManifest {
  if (state === "claimed") return claimed;
  const staged = advanceOperationManifest(claimed, "staged");
  if (state === "staged") return staged;
  const hidden = advanceOperationManifest(staged, "hidden");
  return state === "hidden" ? hidden : advanceOperationManifest(hidden, "published");
}

export interface GlobalSkillHarnessInput {
  /** Directory authorities the harness selects the two owned stores from. */
  readonly directories: ProjectDirectories;
  readonly dbPath: string;
  readonly sessionId: string;
}

export interface GlobalSkillHarness {
  readonly config: SkillStoreConfig;
  readonly globalRoot: string;
  readonly projectRoot: string;
  readonly store: LocalSqliteEventStore;
  readonly writer: SessionFactWriter;
  plan(mutation: SkillMutation): SkillMutationPlan;
  /** Publish one plan as the tool call `toolUseId` does. */
  publish(plan: SkillMutationPlan, toolUseId: string): Promise<SkillStoreResult>;
  /** The identity of the operation one call opens for one proposal. */
  operationId(proposalId: string, toolUseId: string): string;
  /** The decoded and fully verified manifest, or a failure naming the reason. */
  manifest(operationId: string): OperationManifest;
  /** Open the operation of one call and leave its manifest in the in-flight
   *  state a crash would have left. */
  interrupt(mutation: SkillMutation, toolUseId: string, state: InterruptedOperationState): OperationManifest;
  /** The states of the operation audit trail, in recorded order. */
  auditedTransitions(): readonly string[];
  close(): void;
}

export function createGlobalSkillHarness(input: GlobalSkillHarnessInput): GlobalSkillHarness {
  const dirs = ownedSkillStoreDirs(input.directories);
  const registry = () => {
    const load = loadSkillDefinitions({
      roots: [
        { authority: "external", dir: dirs.project, reach: "project", owned: true },
        { authority: "external", dir: dirs.user, reach: "global", owned: true },
      ],
    });
    return publishSkillRevision(1, load.skills);
  };
  const config: SkillStoreConfig = { ...projectFolders(input.directories.projectRoot), userDataRoot: input.directories.userDataRoot, registry };
  const origin: SkillWriteOrigin = { kind: "agent", sessionId: input.sessionId };
  const store = createSqliteEventStore(input.dbPath);
  const writer = createSessionFactWriter({ sessionId: input.sessionId, writer: asAsyncEventWriter(store) });

  function plan(mutation: SkillMutation): SkillMutationPlan {
    const planned = planSkillMutation(config, origin, mutation);
    if (planned.kind === "refused") throw new Error(planned.error);
    return planned.plan;
  }

  function operationId(proposalId: string, toolUseId: string): string {
    return operationIdentity({ sessionId: input.sessionId, interactionId: toolUseId }, proposalId);
  }

  return {
    config,
    globalRoot: dirs.user,
    projectRoot: dirs.project,
    store,
    writer,
    plan,
    publish: (prepared, toolUseId) => publishGlobalSkillMutation({
      config, origin, plan: prepared, sessionId: input.sessionId, toolUseId,
      store: asAsyncEventReadSurface(store), writer, openAudit: () => undefined,
    }),
    operationId,
    manifest(id) {
      const read = readOperationManifest(dirs.user, id);
      if (read.kind === "ok") return read.manifest;
      throw new Error(`manifest ${id} is ${read.kind}${read.kind === "unusable" ? `: ${read.reason}` : ""}`);
    },
    interrupt(mutation, toolUseId, state) {
      const prepared = plan(mutation);
      const now = Date.now();
      const interrupted = interruptedManifestAt({
        version: 2,
        ...OPENING_POINT,
        operationId: operationId(prepared.proposalId, toolUseId),
        createdAt: now,
        updatedAt: now,
        globalStoreDir: dirs.user,
        projectStoreDir: dirs.project,
        origin: { sessionId: input.sessionId, interactionId: toolUseId },
        plan: prepared,
      }, state);
      writeOperationManifest(dirs.user, interrupted);
      return interrupted;
    },
    auditedTransitions() {
      return [...store.read({ aggregateId: `session:${input.sessionId}`, types: ["skill.operation.transitioned"] })]
        .map((event) => String(event.payload.state));
    },
    close() {
      writer.dispose();
      store.close();
    },
  };
}
