/** Skill usage telemetry derives from durable load, tool-input, and managed-write
 *  facts. A prefix snapshot and an in-process high-water mark keep
 *  repeated reads proportional to new activity. Consumers are the maintenance
 *  CLI, lifecycle pruner, and learning review context. */

import { capturedFacts, type AsyncEventWriter, type AsyncEventStateReadSurface, type StoredFact } from "../../../../infra/substrate/store/event-store-types.js";
import type { CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import type { LearningScope } from "../../../../infra/definitions/learning/learning-scope.js";
import { createOrderedLane, type OrderedLane } from "../../../../infra/async/ordered-lane.js";
import { createEventProjection, parseProjectionFact } from "../../../../infra/substrate/projection/event-projection.js";
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js";
import { skillLoadsSnapshottedFact, type SkillLoadedFact, type SkillLoadsSnapshottedFact, type SkillWrittenFact } from "../../../../workflows/skills/skill-facts.js";
import type { SessionFactWriter } from "../../../session/persistence/session-fact-writer.js";
import { parseSessionFact } from "../../../session/persistence/session-fact-registry.js";

export interface SkillLoadStats {
  loads: number;
  lastLoadedAt: number;
}

export interface SkillLoadRecord {
  sessionId: string;
  timestamp: number;
  modelRequestId?: string;
}

export interface SkillWriteRecord {
  sessionId: string;
  timestamp: number;
  action: string;
  /** Reach of the store the write landed in. */
  reach: LearningScope;
  /** Origin identity: "user", "session:<id>", or "review:<runId>". */
  origin: string;
  contentHash: string;
  /** Whole-package identity after the write. */
  packageSha256: string;
}

const SKILL_MAINTENANCE_AGGREGATE = "session:skill-pruner";
const SKILL_LOAD_SNAPSHOT_TYPE = "skill.loads.snapshotted";

// The tool input inside the fact is model-authored, so the reads here are the
// external-boundary kind: typeof guards, skip on mismatch, never throw.
interface ParsedTelemetryFields {
  readonly [key: string]: unknown;
}

function isParsedTelemetryFields(value: unknown): value is ParsedTelemetryFields {
  return typeof value === "object" && value !== null;
}

function field(value: unknown, key: string) {
  return isParsedTelemetryFields(value) ? value[key] : undefined;
}

function skillLoadId(event: StoredFact): string | undefined {
  if (field(event.payload, "toolName") !== "skill") return undefined;
  const input = field(event.payload, "input");
  if (field(input, "action") !== "load") return undefined;
  const skillId = field(input, "skill_id");
  return typeof skillId === "string" && skillId ? skillId : undefined;
}

interface SkillLoadProjection {
  readonly stats: Map<string, SkillLoadStats>;
  readonly throughPosition: number;
}

interface SkillLoadCatchUp {
  projection?: SkillLoadProjection;
  readonly folds: OrderedLane;
}

const skillLoadProjectionCache = new WeakMap<AsyncEventStateReadSurface, SkillLoadCatchUp>();

async function latestSkillLoadProjection(store: AsyncEventStateReadSurface, cached?: SkillLoadProjection): Promise<SkillLoadProjection> {
  if (cached) return { stats: new Map(cached.stats), throughPosition: cached.throughPosition };
  const snapshot = (await store.readLatestByAggregateAndTypes(SKILL_MAINTENANCE_AGGREGATE, [SKILL_LOAD_SNAPSHOT_TYPE]))[0];
  if (!snapshot) return { stats: new Map(), throughPosition: 0 };
  const fact = parseSessionFact<SkillLoadsSnapshottedFact>(factEnvelope(snapshot));
  if (fact.payload.throughPosition >= snapshot.position) throw new Error("skill load snapshot claims events at or after its own position");
  const stats = new Map(fact.payload.stats.map(({ skillId, loads, lastLoadedAt }) => [skillId, { loads, lastLoadedAt }]));
  if (stats.size !== fact.payload.stats.length) throw new Error("skill load snapshot contains duplicate skill ids");
  return { stats, throughPosition: fact.payload.throughPosition };
}

function projectSkillLoadStats(store: AsyncEventStateReadSurface): Promise<SkillLoadProjection> {
  let owner = skillLoadProjectionCache.get(store);
  if (!owner) {
    owner = { folds: createOrderedLane() };
    skillLoadProjectionCache.set(store, owner);
  }
  const cache = owner;
  return cache.folds.run(async () => {
    const projection = await latestSkillLoadProjection(store, cache.projection);
    const upper = await store.capturePosition();
    const loadedBySession = new Map<string, string[]>();
    for await (const event of capturedFacts(store, { types: ["tool.input.completed", "session.forked"] }, { upperPosition: upper, afterPosition: projection.throughPosition })) {
      if (event.type === "session.forked") {
        // The calls that a fork holds before this fact are copies of its source's calls. A pass that ends in the
        // moment between the two keeps counting them, which costs a few loads in a count and moves no last load.
        for (const skillId of loadedBySession.get(event.sessionId) ?? []) {
          const entry = projection.stats.get(skillId);
          if (entry) projection.stats.set(skillId, { ...entry, loads: entry.loads - 1 });
        }
        continue;
      }
      const skillId = skillLoadId(event);
      if (!skillId) continue;
      const loaded = loadedBySession.get(event.sessionId);
      if (loaded) loaded.push(skillId);
      else loadedBySession.set(event.sessionId, [skillId]);
      const entry = projection.stats.get(skillId);
      projection.stats.set(skillId, {
        loads: (entry?.loads ?? 0) + 1,
        lastLoadedAt: entry ? Math.max(entry.lastLoadedAt, event.timestamp) : event.timestamp,
      });
    }
    const completed = { stats: projection.stats, throughPosition: Math.max(projection.throughPosition, upper) };
    // A failed fold publishes nothing.
    cache.projection = { stats: new Map(completed.stats), throughPosition: completed.throughPosition };
    return completed;
  });
}

/** Load counts per skill from the latest snapshot plus its unseen fact suffix. The loads that a chat made after that
 *  snapshot leave the counts when the deleted chat is erased (ARCH-SUBSTRATE-050); `skill.loaded` rows cannot replace
 *  them, because a learning review writes those for its own loads too. */
export async function collectSkillLoadStats(store: AsyncEventStateReadSurface): Promise<Map<string, SkillLoadStats>> {
  return (await projectSkillLoadStats(store)).stats;
}

/** Publish the current load projection and discard older replace-only snapshots. */
export async function refreshSkillLoadStatsSnapshot(
  store: AsyncEventStateReadSurface,
  writer: SessionFactWriter,
  maintenance: Pick<AsyncEventWriter, "pruneSupersededEvents">,
): Promise<Map<string, SkillLoadStats>> {
  const projection = await projectSkillLoadStats(store);
  const throughPosition = projection.throughPosition;
  const stats = [...projection.stats.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([skillId, value]) => ({ skillId, ...value }));
  const stored = await writer.record(skillLoadsSnapshottedFact({ throughPosition, stats }));
  if (!stored) throw new Error("skill load snapshot writer was disposed before the snapshot landed");
  await maintenance.pruneSupersededEvents(SKILL_MAINTENANCE_AGGREGATE, SKILL_LOAD_SNAPSHOT_TYPE);
  return projection.stats;
}

/** The lifecycle pass's two activity inputs from one store.
 *
 *  `activity` is the opening snapshot the pass plans against. `latestActivity`
 *  is the recheck the pruner runs under the package lock, so it advances from
 *  committed activity rather than closing over the snapshot: a session that loads a skill
 *  while the pass is walking the library must keep that skill off the archive
 *  list. Both callers of the pruner take the pair from here, so the recheck
 *  cannot be wired to a fixed map at one of them. */
export async function skillActivitySource(store: AsyncEventStateReadSurface, loads?: ReadonlyMap<string, SkillLoadStats>) {
  const projection = skillActivityProjection(store);
  const activity = new Map(await projection.replay());
  for (const [skillId, stats] of loads ?? []) activity.set(skillId, Math.max(activity.get(skillId) ?? 0, stats.lastLoadedAt));
  return {
    activity,
    latestActivity: async (skillId: string) => (await projection.replay()).get(skillId),
  };
}

function advanceSkillActivity(activity: Map<string, number>, event: StoredFact) {
  let skillId: string | undefined;
  if (event.type === "tool.input.completed") {
    skillId = skillLoadId(event);
  } else if (event.type === "skill.loaded") {
    skillId = parseProjectionFact(event, parseSessionFact<SkillLoadedFact>).payload.name;
  } else {
    const { payload } = parseProjectionFact(event, parseSessionFact<SkillWrittenFact>);
    if (payload.origin.kind !== "pruner") skillId = payload.name;
  }
  if (skillId) activity.set(skillId, Math.max(activity.get(skillId) ?? 0, event.timestamp));
  return activity;
}

function skillActivityProjection(store: AsyncEventStateReadSurface) {
  return heldProjection(store, "learning-skill-activity", () => createEventProjection(store, {
    factTypes: ["tool.input.completed", "skill.loaded", "skill.written"],
    initialState: () => new Map<string, number>(),
    seed: async () => {
      const { stats, throughPosition } = await latestSkillLoadProjection(store);
      const state = new Map([...stats].map(([id, entry]) => [id, entry.lastLoadedAt]));
      // Only tool inputs are snapshotted. Complete the same prefix with the
      // direct loads and writes that survive session erasure, then advance all three together.
      for await (const event of capturedFacts(store, { types: ["skill.loaded", "skill.written"] }, { upperPosition: throughPosition })) {
        advanceSkillActivity(state, event);
      }
      return { state, position: throughPosition };
    },
    reduce: advanceSkillActivity,
  }));
}

/** How far apart the tool input and the `skill.loaded` row of one load can land, in either order. */
const LOAD_PAIR_WINDOW_MS = 60_000;

/** One skill's loads with session and request identities, newest first. A load of an erased chat and a learning review's
 *  own load have no tool input, so their `skill.loaded` row stands for them, without a request identity. */
export async function collectSkillLoadRecords(store: AsyncEventStateReadSurface, skillId: string): Promise<SkillLoadRecord[]> {
  let records: SkillLoadRecord[] = [];
  const loaded: StoredFact[] = [];
  const unpairedInputs = new Map<string, number[]>();
  for await (const event of capturedFacts(store, { types: ["tool.input.completed", "skill.loaded", "session.forked"] })) {
    if (event.type === "session.forked") {
      // The calls that a fork holds before this fact are copies of its source's calls.
      records = records.filter(({ sessionId }) => sessionId !== event.sessionId);
      unpairedInputs.delete(event.sessionId);
      continue;
    }
    if (event.type === "skill.loaded") {
      if (parseProjectionFact(event, parseSessionFact<SkillLoadedFact>).payload.name === skillId) loaded.push(event);
      continue;
    }
    if (skillLoadId(event) !== skillId) continue;
    const inputs = unpairedInputs.get(event.sessionId);
    if (inputs) inputs.push(event.timestamp);
    else unpairedInputs.set(event.sessionId, [event.timestamp]);
    const modelRequestId = field(event.payload, "modelRequestId");
    records.push({
      sessionId: event.sessionId,
      timestamp: event.timestamp,
      ...(typeof modelRequestId === "string" ? { modelRequestId } : {}),
    });
  }
  for (const { sessionId, timestamp } of loaded) {
    const inputs = unpairedInputs.get(sessionId) ?? [];
    const gaps = inputs.map((at) => Math.abs(at - timestamp));
    const nearest = gaps.indexOf(Math.min(...gaps));
    if ((gaps[nearest] ?? Infinity) <= LOAD_PAIR_WINDOW_MS) inputs.splice(nearest, 1);
    else records.push({ sessionId, timestamp });
  }
  return records.sort((a, b) => b.timestamp - a.timestamp);
}

function originIdentity(origin: SkillWrittenFact["payload"]["origin"]): string {
  switch (origin.kind) {
    case "user": return "user";
    case "pruner": return "pruner";
    case "agent": return `session:${origin.sessionId}`;
    case "review": return `review:${origin.reviewRunId}`;
  }
}

function factEnvelope(event: StoredFact) {
  return { type: event.type, version: event.version, actor: event.actor, payload: event.payload };
}

/** One skill's managed writes with origin identities, newest first. These are
 *  Flywheel-owned facts, so they are decoded through the registry: a payload
 *  the current schema does not accept is a store defect, not a value to guess
 *  at. */
export async function collectSkillWriteRecords(store: AsyncEventStateReadSurface, name: string): Promise<SkillWriteRecord[]> {
  const records: SkillWriteRecord[] = [];
  for await (const event of capturedFacts(store,{ types: ["skill.written"] })) {
    const { payload } = parseSessionFact<SkillWrittenFact>(factEnvelope(event));
    if (payload.name !== name) continue;
    records.push({
      sessionId: event.sessionId,
      timestamp: event.timestamp,
      action: payload.action,
      reach: payload.reach,
      origin: originIdentity(payload.origin),
      contentHash: payload.contentHash,
      packageSha256: payload.identity.packageIdentity.sha256,
    });
  }
  return records.sort((a, b) => b.timestamp - a.timestamp);
}

const TELEMETRY_LIMIT = 15;

/** The review's load-count context block: most-loaded skills first, so the
 *  review prefers patching the skills sessions actually reach for. Undefined
 *  when the workspace has no recorded loads, so quiet workspaces add nothing
 *  to the review prompt. */
function renderSkillLoadStats(stats: ReadonlyMap<string, SkillLoadStats>): string | undefined {
  if (stats.size === 0) return undefined;
  const ranked = [...stats.entries()]
    .sort(([, a], [, b]) => b.loads - a.loads || b.lastLoadedAt - a.lastLoadedAt)
    .slice(0, TELEMETRY_LIMIT);
  const lines = ranked.map(([skillId, { loads }]) => `- ${skillId}: ${loads} load${loads === 1 ? "" : "s"}`);
  return `## Skill load counts (workspace, most loaded first)\n\n${lines.join("\n")}`;
}

/** The message that one learning review fork receives: `instruction`, then the load-count block while the review
 *  holds `skill_manage`. A review that cannot patch a skill reads no load history, because the block names work it
 *  cannot do. The catch-up yields to the task queue between history pages, so a long skill history does not hold
 *  the executor. */
export async function reviewForkInstruction(instruction: string, capabilities: CapabilityCheck, store: AsyncEventStateReadSurface): Promise<string> {
  const telemetry = capabilities("skill_manage") ? renderSkillLoadStats(await collectSkillLoadStats(store)) : undefined;
  return telemetry ? `${instruction}\n\n${telemetry}` : instruction;
}
