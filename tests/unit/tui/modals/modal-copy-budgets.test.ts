import { currentHeld } from "../../../helpers/current-held.js"
import { usageFooterRows } from "../../../../src/tui/modules/subscription-usage/footer.js"
import { describe, expect, it } from "bun:test"
import { displayWidth } from "../../../../src/tui/terminal/text.js"
import { SETTING_SECTIONS } from "../../../../src/protocol/settings/setting-catalog.js"
import { settingCatalogRows } from "../../../helpers/setting-catalog-rows.js"
import { DEFAULT_ROLES } from "../../../../src/orchestration/config/roles.js"
import { SHIPPED_MODULES } from "../../../../scripts/shipped-modules.js"
import { DEVELOPMENT_MODULES } from "../../../../src/orchestration/development-modules.js"
import { composeHeader } from "../../../../src/protocol/client/session/header/header-composition.js"
import { moduleDomainReader } from "../../../../src/protocol/client/modules/module-domain.js"
import type { GithubStatusView } from "../../../../src/protocol/modules/github-status.js"
import {
  AUTH_CONTROL_COPY,
  AUTH_LIST_ACTION_COPY,
  MODAL_CONTROL_COPY,
  MODAL_FRAME_WIDTHS,
  modalCopyLimit,
  SUBSCRIPTION_SPEND_CONSENT_COPY,
} from "../../../../src/tui/components/modal/modal-copy.js"
import { modalHelpRows } from "../../../../src/tui/modals/model/model-modal-chrome.js"
import type { ModelModalState, ModelModalView } from "../../../../src/tui/modals/model/model-modal-types.js"
import { scopeContextLine } from "../../../../src/tui/modals/model/model-modal-scope.js"

type ModalName = keyof typeof MODAL_FRAME_WIDTHS
type AuthoredCopy = readonly [modal: ModalName, text: string, frameWidth?: number]

function modelState(view: ModelModalView, overrides: Partial<ModelModalState> = {}): ModelModalState {
  return {
    view,
    scope: "session",
    contentScope: "session",
    scopeToggleAvailable: true,
    assignmentItems: [],
    modelOptions: [],
    highestInputPrice: 0,
    query: "",
    pendingEfforts: new Map(),
    cursor: 0, navigationRevision: 0,
    reading: currentHeld<unknown>(null),
    confirmReset: false,
    ...overrides,
  }
}

const standardControls: AuthoredCopy[] = [
  ...MODAL_CONTROL_COPY.background.map((text) => ["background", text] as const),
  ...MODAL_CONTROL_COPY.commands.map((text) => ["commands", text] as const),
  ...Object.values(MODAL_CONTROL_COPY.header).map((text) => ["header", text] as const),
  ...MODAL_CONTROL_COPY.instructions.map((text) => ["instructions", text] as const),
  ...MODAL_CONTROL_COPY.help.map((text) => ["help", text] as const),
  ...MODAL_CONTROL_COPY.profile.map((text) => ["profile", text] as const),
  ...Object.values(MODAL_CONTROL_COPY.projects).map((text) => ["projects", text] as const),
  ...Object.values(MODAL_CONTROL_COPY.settings).map((text) => ["settings", text] as const),
  ...MODAL_CONTROL_COPY.status.map((text) => ["status", text] as const),
  ...MODAL_CONTROL_COPY.theme.map((text) => ["theme", text] as const),
  ...Object.values(AUTH_CONTROL_COPY).map((text) => ["auth", text] as const),
  ...AUTH_LIST_ACTION_COPY.map((text) => ["auth", text] as const),
]

const settingDescriptions: AuthoredCopy[] = [
  ...settingCatalogRows().map((row) => ["settings", row.description] as const),
  ...SETTING_SECTIONS.map((section) => ["settings", section.description] as const),
]

const moduleDescriptions: AuthoredCopy[] = [...SHIPPED_MODULES, ...DEVELOPMENT_MODULES].flatMap((module) => module.contributions.flatMap((contribution) =>
  contribution.domain === "settings" ? contribution.value.description.split("\n").map((line) => ["settings", line] as const) : [],
))

const modelDescriptions: AuthoredCopy[] = [
  ...Object.values(DEFAULT_ROLES).map((role) => ["model", role.description] as const),
  ["model", scopeContextLine("defaults", true)],
  ["model", scopeContextLine("defaults", false)],
]

const modelHelpRows: AuthoredCopy[] = [52, MODAL_FRAME_WIDTHS.model].flatMap((width) => [
  modelState({ kind: "assignments" }),
  modelState({ kind: "assignments" }, { confirmReset: true, scope: "defaults" }),
  modelState({ kind: "models" }),
  modelState({ kind: "models" }, { modelOptions: [{ slot: { kind: "role", roleId: "chat" }, model: "gpt-x", label: "gpt-x", selectable: true, efforts: ["low"], effort: "low", providers: [], fast: {} }] }),
].flatMap((state) => modalHelpRows(state, width).map((text) => ["model", text, width] as const)))

const usageRows: AuthoredCopy[] = (["accounts", "history", "spend"] as const).flatMap((view) =>
  usageFooterRows({ view }).map((text) => ["usage", text] as const))

/** The header editor's row of a merged pull request with a six-digit number,
 *  whose words are the longest. They start in one column, two cells after the
 *  longest name. */
const headerEditorRows: AuthoredCopy[] = (() => {
  const status: GithubStatusView = { directories: { "/repo": { branch: "feature", reading: { kind: "commit", pullRequest: { number: 350_113, state: "merged", review: "changes-requested" }, checks: null } } } }
  const { others } = composeHeader({ choice: [], enabled: undefined, editing: false, views: { surface: "terminal", project: "repo", statistics: undefined, directory: "/repo", branch: "feature", read: moduleDomainReader((domain) => domain.domain === "github_status" ? status : undefined) } })
  const longest = others.map(({ label }) => label).toSorted((left, right) => displayWidth(right) - displayWidth(left))[0]
  return others.filter(({ id }) => id === "pull-request").map(({ words }) => ["header", `› [x] ${longest}  ${words}`] as const)
})()

const subscriptionSpendConsentCopy = [
  SUBSCRIPTION_SPEND_CONSENT_COPY.prepaidWarning,
  ...Object.values(SUBSCRIPTION_SPEND_CONSENT_COPY.mutationFeedback),
].map((text) => ["auth", text] as const)

describe("modal authored copy budgets", () => {
  it("keeps every production-authored description and control row within its modal content width", () => {
    const offenders = [...standardControls, ...settingDescriptions, ...moduleDescriptions, ...modelDescriptions, ...modelHelpRows, ...usageRows, ...headerEditorRows, ...subscriptionSpendConsentCopy].flatMap(([modal, text, frameWidth]) => {
      const limit = modalCopyLimit(frameWidth ?? MODAL_FRAME_WIDTHS[modal])
      const width = displayWidth(text)
      return width > limit ? [`${modal}: ${width}/${limit} cells: ${JSON.stringify(text)}`] : []
    })
    expect(offenders).toEqual([])
  })

  it("names the back arrow with one glyph in every control row", () => {
    const asciiBack = [...standardControls, ...modelHelpRows].filter(([, text]) => text.includes("<- back"))
    expect(asciiBack).toEqual([])
    expect(modelHelpRows.some(([, text]) => text.includes("bksp back"))).toBe(true)
  })

  it("keeps two footer rows and offers range controls only for Spend and History", () => {
    const accounts = usageFooterRows({ view: "accounts" })
    const spend = usageFooterRows({ view: "spend" })
    const history = usageFooterRows({ view: "history" })
    expect(accounts).toHaveLength(2)
    expect(spend).toHaveLength(2)
    expect(history).toHaveLength(2)
    expect(accounts.join(" ")).not.toContain("range")
    expect(spend.join(" ")).toContain("←→ range")
    expect(history.join(" ")).toContain("←→ range")
  })
})

