import { HashMap } from "effect"
import type { AsyncEventStateReadSurface } from "../../../infra/substrate/store/event-store-types.js"
import type { RuntimeBackgroundSummaryResult } from "../../../protocol/rpc/runtime-protocol-schemas.js"
import { buildDurableSessionCatalog, sessionCatalogStatsFromSummary, sessionMetadataCatalogFromState } from "../../session/metadata/catalog/session-catalog-read.js"
import { projectSessionCatalogRow } from "../../session/control/session-catalog-row.js"
import { createSessionMetadataProjection, sessionMetadataStateOf } from "../../session/metadata/session-metadata-projection.js"
import type { SessionSummaryIndex, SessionSummaryRead, TotalsWanted } from "../../session/metadata/catalog/summary-index/session-summary-index.js"
import { readExecutionDirectoryMoves } from "../../session/metadata/session-execution-directory.js"

export interface RuntimeBackgroundSnapshotProjector {
  /** Returns metadata immediately and omits every scalar total until the index is current. */
  readImmediate(sessionIds?: readonly string[]): Promise<RuntimeBackgroundSummaryResult>
  /** Resolves once every requested row has exact totals. `wanted` says what it waits for while the index rebuilds. */
  waitForTotals(sessionIds: readonly string[] | undefined, wanted: TotalsWanted): Promise<RuntimeBackgroundSummaryResult>
}

/** Builds cold catalog rows from metadata plus the one rebuildable summary
 * index. Metadata replay and summary replay remain independently scoped so a
 * stale index never delays a passive catalog read. */
export function createRuntimeBackgroundSnapshotProjector(
  reader: AsyncEventStateReadSurface,
  summaries: Pick<SessionSummaryIndex, "readImmediate" | "waitForTotals">,
  projectRoot: string,
): RuntimeBackgroundSnapshotProjector {
  const metadata = createSessionMetadataProjection(reader)

  async function project(
    read: (sessionIds: readonly string[]) => Promise<SessionSummaryRead>,
    requested?: readonly string[],
  ): Promise<RuntimeBackgroundSummaryResult> {
    const state = await metadata.replay()
    // A scoped request reads its own sessions from the fold, so a refresh of
    // a few sessions costs those sessions, not the workspace's.
    const selected = requested === undefined
      ? state
      : { bySession: HashMap.fromIterable(requested.map((sessionId) => [sessionId, sessionMetadataStateOf(state, sessionId)] as const)) }
    const selectedMetadata = await sessionMetadataCatalogFromState(selected, reader)
    const ids = selectedMetadata.entries.map((entry) => entry.id)
    const summary = await read(ids)
    const list = buildDurableSessionCatalog(
      selectedMetadata,
      await sessionCatalogStatsFromSummary(summary, ids, reader),
      projectRoot,
      await readExecutionDirectoryMoves(reader),
    )
    const generationSpeeds: { [sessionId: string]: number } = {}
    for (const [sessionId, entry] of summary.summaries) {
      if (entry.averageGenerationTokensPerSecond !== undefined) generationSpeeds[sessionId] = entry.averageGenerationTokensPerSecond
    }
    return {
      rows: list.sessions.map((session) => projectSessionCatalogRow(session)),
      errors: list.errors,
      totalsLoading: summary.status === "loading",
      generationSpeeds,
    }
  }

  return {
    readImmediate: (sessionIds) => project((ids) => summaries.readImmediate(ids), sessionIds),
    waitForTotals: (sessionIds, wanted) => project((ids) => summaries.waitForTotals(ids, wanted), sessionIds),
  }
}
