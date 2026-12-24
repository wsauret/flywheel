import type { AsyncEventReadSurface, CorruptEventRowError, StoredFact } from "../../../../infra/substrate/store/event-store-types.js"
import { createEventProjection } from "../../../../infra/substrate/projection/event-projection.js"
import { heldProjection } from "../../../../infra/substrate/projection/projection-registry.js"
import { emptyExperimentState, recordExperimentBaseline, recordExperimentRun, recordProxyReference, startExperimentSegment } from "./state-reconstruction.js"
import type { ExperimentMetric, ExperimentRun, ExperimentSegmentAnalysis, ExperimentState } from "./types.js"
import {
  parseExperimentFact,
  type ExperimentInitializedFact,
  type ExperimentWorktreeCreatedFact,
} from "./facts.js"

export const EXPERIMENT_FACT_TYPES = [
  "experiment.mode.changed",
  "experiment.initialized",
  "experiment.baseline.measured",
  "experiment.proxy.measured",
  "experiment.run.recorded",
  "experiment.resumed",
  "experiment.worktree.created",
] as const

type ExperimentConfiguration = ExperimentInitializedFact["payload"]
type ExperimentWorktree = ExperimentWorktreeCreatedFact["payload"]

interface ExperimentMode {
  readonly active: boolean
  readonly workDir: string | null
}

export interface ExperimentSnapshot {
  readonly mode: ExperimentMode
  /** Every worktree that `/experiment design` created in this session, oldest first. */
  readonly worktrees: readonly ExperimentWorktree[]
  /** The newest designed worktree while experiment mode has not changed since
   *  `/experiment design` created it: the charter method may start its loop
   *  once, without `/experiment start`. Any mode change, `/experiment off`
   *  included, consumes it. */
  readonly pendingDesign: ExperimentWorktree | null
  readonly configuration: ExperimentConfiguration | null
  /** False from a start of experiment mode until init_experiment records the
   *  segment of that start. The configuration is an earlier start's until then. */
  readonly initializedSinceStart: boolean
  readonly segments: readonly ExperimentConfiguration[]
  readonly runs: readonly ExperimentRun[]
  /** The canonical segment identifier recorded by the current initialization. */
  readonly currentSegment: number
  readonly secondaryMetrics: readonly ExperimentMetric[]
  readonly resumedTurns: number
  /** The current segment's baseline, reference, noise floor, best,
   *  confidence, and proxy standing. */
  readonly analysis: ExperimentSegmentAnalysis
  readonly protectedPaths: readonly string[]
  readonly sealedPaths: readonly string[]
  /** Advances with each change of the mode or the configuration, the only
   *  inputs of the charter policy and the experiment prompt fragment. Equal
   *  revisions of one session mean equal inputs. */
  readonly guardRevision: number
}

/** The analysis advances as each fact lands, and every array that a snapshot
 *  holds is replaced rather than changed, so a snapshot is O(1) and keeps the
 *  values it was taken with. */
interface ExperimentProjectionState {
  available: boolean
  mode: ExperimentMode
  worktrees: readonly ExperimentWorktree[]
  pendingDesign: ExperimentWorktree | null
  initializedSinceStart: boolean
  configurations: readonly ExperimentConfiguration[]
  analysis: ExperimentState
  resumedTurns: number
  guardRevision: number
}

export interface ExperimentProjection {
  snapshot(): ExperimentSnapshot | undefined
  replay(): Promise<ExperimentSnapshot | undefined>
  apply(event: StoredFact): Promise<ExperimentSnapshot | undefined>
}

/** Every chat runner constructs one of these, so the held projection is
 *  resolved on the first read rather than at construction: a runner that never
 *  touches experiments never replays the aggregate. */
export function createExperimentProjection(reader: AsyncEventReadSurface, sessionId: string): ExperimentProjection {
  const projection = () => heldProjection(reader, `experiment:${sessionId}`, () => createEventProjection(reader, {
    name: `experiment:${sessionId}`,
    aggregateId: `session:${sessionId}`,
    factTypes: EXPERIMENT_FACT_TYPES,
    initialState,
    reduce,
    reduceCorruptRow,
  }))
  return {
    snapshot: () => snapshot(projection().getState()),
    replay: async () => snapshot(await projection().replay()),
    apply: async (event) => snapshot(await projection().apply(event)),
  }
}

function initialState(): ExperimentProjectionState {
  return {
    available: true,
    mode: { active: false, workDir: null },
    worktrees: [],
    pendingDesign: null,
    initializedSinceStart: false,
    configurations: [],
    analysis: emptyExperimentState(),
    resumedTurns: 0,
    guardRevision: 0,
  }
}

function reduce(state: ExperimentProjectionState, event: StoredFact): ExperimentProjectionState {
  if (!state.available) return state

  let fact
  try {
    fact = parseExperimentFact({
      type: event.type,
      version: event.version,
      actor: event.actor,
      payload: event.payload,
    })
  } catch {
    state.available = false
    return state
  }

  switch (fact.type) {
    case "experiment.mode.changed":
      state.mode = { ...fact.payload }
      state.pendingDesign = null
      state.initializedSinceStart = false
      state.guardRevision += 1
      break
    case "experiment.initialized": {
      const configuration = {
        ...fact.payload,
        protectedPaths: [...fact.payload.protectedPaths],
        sealedPaths: [...fact.payload.sealedPaths],
      }
      state.configurations = [...state.configurations, configuration]
      state.initializedSinceStart = true
      startExperimentSegment(state.analysis, configuration.segment, configuration.direction)
      state.guardRevision += 1
      break
    }
    case "experiment.baseline.measured":
      recordExperimentBaseline(state.analysis, fact.payload.segment, { commit: fact.payload.commit, samples: [...fact.payload.samples] })
      break
    case "experiment.proxy.measured":
      recordProxyReference(state.analysis, fact.payload.segment, fact.payload.commit, fact.payload.identity, fact.payload.value)
      break
    case "experiment.run.recorded":
      recordExperimentRun(state.analysis, {
        ...fact.payload,
        metrics: { ...fact.payload.metrics },
        ...(fact.payload.proxy === undefined ? {} : { proxy: { ...fact.payload.proxy } }),
        timestamp: event.timestamp,
      })
      break
    case "experiment.resumed":
      state.resumedTurns += 1
      break
    case "experiment.worktree.created":
      state.pendingDesign = { ...fact.payload }
      state.worktrees = [...state.worktrees, state.pendingDesign]
      break
  }
  return state
}

function reduceCorruptRow(state: ExperimentProjectionState, _corrupt: CorruptEventRowError): ExperimentProjectionState {
  state.available = false
  return state
}

function snapshot(state: ExperimentProjectionState): ExperimentSnapshot | undefined {
  if (!state.available) return undefined
  const { analysis } = state
  const configuration = state.configurations.at(-1) ?? null
  return {
    mode: state.mode,
    worktrees: state.worktrees,
    pendingDesign: state.pendingDesign,
    configuration,
    initializedSinceStart: state.initializedSinceStart,
    segments: state.configurations,
    runs: analysis.results,
    currentSegment: analysis.segment.segment,
    secondaryMetrics: analysis.secondaryMetrics,
    resumedTurns: state.resumedTurns,
    analysis: analysis.segment,
    protectedPaths: configuration?.protectedPaths ?? [],
    sealedPaths: configuration?.sealedPaths ?? [],
    guardRevision: state.guardRevision,
  }
}
