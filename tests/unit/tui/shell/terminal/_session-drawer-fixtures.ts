import type { AnyBlock } from "../../../../../src/infra/substrate/events/output-blocks.js"
import { hydrateDerivedOutputRange } from "../../../../../src/orchestration/app-service/projections/output/transcript-queries.js"
import { indexOutputBlocks } from "../../../../../src/orchestration/session/conversation/transcript/branch-history-builder.js"
import type { RuntimeConfigValues } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import type { OutputRangeRequest } from "../../../../../src/protocol/transcript/transcript-protocol-types.js"
import type { AccountProjects } from "../../../../../src/protocol/client/projects/account-projects-reader.js"
import { catalogRow } from "../../../../helpers/session-catalog.js"
import { configValues } from "../../modals/settings/_settings-modal-fixtures.js"
import { accountFeed, ALPHA, BETA, chatLine, GAMMA, handed, type terminals, type TestTerminal, waitUntil, whole } from "./_terminal-shell-fixtures.js"

/** The columns of the list beside the chat. */
export const LIST_COLUMNS = 61
/** The first column of the list at the right of a terminal of 120 columns. */
export const LIST_LEFT = 120 - LIST_COLUMNS

/** What a chat holds: one line that names its project and itself. */
export function rangeOf(project: string, sessionId: string, request: OutputRangeRequest, content = `The words of ${project} ${sessionId}.`) {
  const blocks: AnyBlock[] = [{ kind: "text", id: "t", timestamp: 1, content }]
  return hydrateDerivedOutputRange({ ...indexOutputBlocks(blocks), consistencyToken: "v1" }, request)
}

export function drawerTerminals(terminal: ReturnType<typeof terminals>) {
  /** A terminal with chats in front, behind, and in a project that is asleep. Every message box is empty unless `drafts` keeps them. */
  return async function drawerTerminal(options: { readonly settings?: Partial<RuntimeConfigValues>; readonly drafts?: boolean; readonly account?: AccountProjects; readonly prepare?: Parameters<typeof terminal>[0] } = {}) {
    const fed = accountFeed()
    const launch = options.drafts ? handed : { ...handed, places: handed.places.map((place) => ({ ...place, drafts: {} })) }
    const t = await terminal(({ alpha, beta }) => {
      alpha.setSessions([catalogRow("same", "Alpha chat"), catalogRow("older", "Older alpha chat")])
      for (const [name, { queries }] of [["alpha", alpha], ["beta", beta]] as const) {
        queries.configSnapshot = () => ({ config: { status: { kind: "valid" }, revision: 1, warnings: [], diagnostics: [], values: configValues({ theme: "flywheel", ...options.settings }) }, snapshotPosition: 0 })
        queries.outputRange = ({ sessionId, request }) => rangeOf(name, sessionId, request)
        queries.outputWindow = async ({ sessionId, request }) => ({ range: await rangeOf(name, sessionId, request.range), totalBlocks: 1, visibleMessageCount: 1, snapshotPosition: 0 })
      }
      options.prepare?.({ alpha, beta })
    }, launch, fed.feed, options.account)
    fed.send(
      ...whole(ALPHA, { state: { kind: "open" }, attended: true }, chatLine(ALPHA, "same", { title: "Alpha chat", lastActiveAt: 9 }), chatLine(ALPHA, "older", { title: "Older alpha chat", lastActiveAt: 8 })),
      ...whole(BETA, { state: { kind: "open" }, attended: true, lastUsedAt: 5 }, chatLine(BETA, "same", { title: "Beta chat", lastActiveAt: 7 })),
      ...whole(GAMMA, {}, chatLine(GAMMA, "g", { title: "Gamma chat", lastActiveAt: 3 })),
      { kind: "ready" },
    )
    await t.settle()
    const lines = () => t.screen().split("\n")
    const settled = async (): Promise<void> => { for (let round = 0; round < 40; round++) { await t.settle(); if (!t.renderer.isRunning) break } }
    return { ...t, fed, lines, settled, press: (name: string) => { t.mockInput.pressKey(name, { ctrl: true }) },
      async open() { t.mockInput.pressKey("s", { ctrl: true }); await waitUntil(t, "Search"); await settled() } }
  }
}

/** The first column of the list, or undefined while none shows. A margin, the mark of the search, and its caret stand before the word. */
export const listAt = (t: TestTerminal): number | undefined => { const at = Math.max(...t.screen().split("\n").map((line) => line.indexOf("Search"))); return at < 0 ? undefined : at - 3 }

type DrawerTerminal = Awaited<ReturnType<ReturnType<typeof drawerTerminals>>>
export const downTo = async (t: DrawerTerminal, steps: number, text: string): Promise<void> => {
  for (let step = 0; step < steps; step++) t.mockInput.pressArrow("down")
  await waitUntil(t, text)
}
/** The screen of each frame from now on. */
export const framesOf = (t: TestTerminal): string[] => {
  const frames: string[] = []
  t.renderer.on("frame", () => { frames.push(t.screen()) })
  return frames
}
