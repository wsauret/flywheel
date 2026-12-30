import { createSignal } from "solid-js"
import { DEFAULT_HEADER, DEFAULT_HEADER_TABS, changeHeaderChoice } from "../../../src/protocol/client/session/header/header-choice.js"
import type { HeaderRow } from "../../../src/protocol/client/session/header/header-composition.js"
import type { SessionRow } from "../../../src/protocol/runtime/app-service-types.js"
import type { BudgetView } from "../../../src/protocol/session/budget-protocol-types.js"
import { createHeaderDisplay } from "../../../src/tui/hooks/state/create-header-display.js"
import { createModuleDomainIntakes } from "../../../src/tui/hooks/state/domains/create-module-domain-intakes.js"
import type { SettingsStore } from "../../../src/tui/hooks/state/create-settings-store.js"
import { fakeLanes } from "../../helpers/fake-lanes.js"

type HeaderDisplayDeps = Parameters<typeof createHeaderDisplay>[0]
type HeaderSettings = HeaderDisplayDeps["settings"]
type ReadyBudget = Extract<BudgetView, { readonly totalsLoading: false }>

export function readyBudget(overrides: Partial<ReadyBudget> = {}): ReadyBudget {
  return { totalsLoading: false, tokens: 100, cost: 0, billedCost: 0, priceUnavailable: false, contextPercent: 24, contextPromptTokens: 64_800, ...overrides }
}

/** Saved header settings in memory. `writes` records each saved edit. */
export function headerSettings(initial: { readonly choice?: readonly string[]; readonly tabs?: number } = {}) {
  const [saved, setSaved] = createSignal<ReturnType<SettingsStore["header"]>>({ choice: initial.choice ?? DEFAULT_HEADER, tabs: initial.tabs ?? DEFAULT_HEADER_TABS })
  const writes: unknown[] = []
  const settings: HeaderSettings = {
    header: saved,
    changeHeader: async (change) => {
      writes.push(change)
      setSaved((held) => held && { ...held, choice: changeHeaderChoice(held.choice, change) })
      return { ok: true }
    },
    updateHeaderTabs: async (tabs) => {
      writes.push(tabs)
      setSaved((held) => held && { ...held, tabs })
      return { ok: true }
    },
  }
  return { settings, saved, setSaved, writes }
}

/** A client whose every request is counted and never answered. */
export function countedClient() {
  let requests = 0
  const count = () => { requests += 1; return new Promise<never>(() => {}) }
  return { client: { query: count, dispatch: count, subscribe: () => () => {}, ...fakeLanes().client }, requests: () => requests }
}

/** The production header over the given parts of a session. Create it under a Solid owner. */
export function headerDisplay(options: {
  readonly signals?: Partial<HeaderDisplayDeps["signals"]>
  readonly settings?: HeaderSettings
  readonly columns?: () => number
  readonly openTabs?: () => number
  readonly showToast?: HeaderDisplayDeps["showToast"]
  readonly client?: Parameters<typeof createModuleDomainIntakes>[0]["appService"]
} = {}) {
  const client = options.client ?? countedClient().client
  return createHeaderDisplay({
    signals: {
      budgetView: () => readyBudget(),
      elapsed: () => 0,
      foregroundId: () => "session-1",
      foregroundSummary: () => null,
      outputView: () => undefined,
      sessionState: () => "active",
      display: { compactionThreshold: 270_000 },
      moduleSelection: () => undefined,
      modules: createModuleDomainIntakes({ appService: client, hydration: client }),
      projectRoot: () => "/project",
      runtimeHealth: () => ({ kind: "healthy" }),
      sessionRow: () => undefined,
      branch: () => "pd-704",
      branchUpdating: () => false,
      ...options.signals,
    },
    settings: options.settings ?? headerSettings().settings,
    columns: options.columns ?? (() => 158),
    openTabs: options.openTabs ?? (() => 1),
    showToast: options.showToast ?? (() => {}),
  })
}

/** The text of the readings as one line, for comparison with the approved previews. */
export function readingsText(rows: readonly HeaderRow[]): string {
  return rows.filter(({ parts }) => parts.length > 0).map(({ parts }) => parts.map(({ text }) => text).join(" ")).join(" · ")
}

export function chatRow(overrides: Partial<Extract<SessionRow, { readonly totalsLoading: false; readonly kind: "chat" }>> = {}): SessionRow {
  return {
    id: "session-1", kind: "chat", title: "Existing chat", executionCwd: "/project", lifecycleState: "active", notices: [], inputMode: { kind: "chat" },
    lastUpdated: "2026-09-05T06:58:52.057Z", totalsLoading: false, durationMs: 0, contextPercent: 0, contextPromptTokens: 0, totalCost: 0, totalBilledCost: 0,
    priceUnavailable: false, totalTokens: 0, ...overrides,
  }
}
