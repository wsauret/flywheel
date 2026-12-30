import { createComponent } from "solid-js"

import { RuntimeLaneLost } from "../../../../src/protocol/client/runtime/connection-failures.js"
import type { UsageAccountsResult, UsageHistoryResult, UsageMetadataResult, UsageMutationResult, UsageSpendResult } from "../../../../src/protocol/modules/subscription-usage.js"
import type { RuntimeAuthView } from "../../../../src/protocol/auth/auth-status-protocol-types.js"
import { currentHeld } from "../../../../tests/helpers/current-held.js"
import { authView } from "../../test-support/session-connection-fixture.js"
import { fakeLanes } from "../../../../tests/helpers/fake-lanes.js"
import { mountClientSheet } from "../../test-support/budget-render-fixture.js"
import { nodes, textContent } from "../../test-support/render-ownership-host-fixture.js"
import { UsageSheet } from "./sheet.js"

/** A read lost with its lane, built from the sheet's own copy of the class, which the build bundles with it. */
export function laneLost(): Error {
  return new RuntimeLaneLost(new Error("lane closed"))
}

/** The runtime's answer to a provider check that it ran. */
export const checked: UsageMutationResult = { ok: true, usage: { profileId: "profile", authorityIncarnation: "authority", revision: 4, generation: 2, asOf: 0 } }

function profileAuth(id: string): RuntimeAuthView {
  const auth = authView([])
  return { ...auth, profile: { ...auth.profile, id } }
}

/** What the fake runtime answers each usage call with. A check is `usage.open` or `usage.refresh`; each answer can
 *  hold, reject, or refuse. */
export interface UsageAnswers {
  readonly accounts: () => Promise<UsageAccountsResult>
  readonly metadata?: () => Promise<UsageMetadataResult>
  readonly spend?: () => Promise<UsageSpendResult>
  readonly history?: () => Promise<UsageHistoryResult>
  readonly check?: (type: "usage.open" | "usage.refresh") => Promise<UsageMutationResult>
}

/** Mounts the production Usage sheet over `answers`, on lanes the test opens. */
export function mountUsageSheet(answers: UsageAnswers) {
  const lanes = fakeLanes()
  const check = answers.check ?? (async () => checked)
  let asked = 0
  const unscripted = async (): Promise<never> => { throw new Error("No scripted spend reading") }
  const mounted = mountClientSheet(() => createComponent(UsageSheet, {}), {
    queries: { "usage.metadata": () => (answers.metadata ?? unscripted)(), "usage.accounts": () => answers.accounts(), "usage.spend": () => (answers.spend ?? unscripted)(), "usage.history": () => (answers.history ?? unscripted)() },
    mutations: { "usage.open": () => check("usage.open"), "usage.refresh": () => check("usage.refresh") },
  }, lanes.client, { confirm: async () => { asked += 1; return false } })
  const options = (label: string) => {
    const segment = mounted.elements().find((node) => node.properties.role === "radiogroup" && node.properties["aria-label"] === label)
    return segment === undefined ? [] : nodes(segment).filter((node) => node.tag === "button")
  }
  return {
    ...mounted,
    refresh: () => mounted.clickButton(["Refresh"]),
    /** How many questions the sheet asked. */
    asked: () => asked,
    /** The shown chat uses the auth profile `id`. The default profile, which Usage reads, stays. */
    profile(id: string) {
      mounted.publish({ authStatus: currentHeld({ snapshotPosition: 1, auth: profileAuth(id) }) })
    },
    /** The default profile is `id`, whose paid use of the account `sourceId` is on. */
    defaultProfile(id: string, sourceId: string) {
      const consent: RuntimeAuthView["subscriptionSpendConsent"] = { kind: "available", profileId: id, usageGeneration: 0, authorityIncarnation: "test", authorityRevision: 0, accounts: [{ providerId: "chatgpt", accountCorrelationId: sourceId, label: "Work", providerDisplayName: "ChatGPT", providerStatus: "ok", modes: [{ mode: "prepaid", envelopeId: "prepaid", evidence: { kind: "prepaid", availability: "funded" }, decision: "accepted" }] }] }
      mounted.publish({ defaultAuthStatus: { kind: "ready", value: { snapshotPosition: 1, auth: { ...profileAuth(id), subscriptionSpendConsent: consent } } } })
    },
    /** Opens a new lane, as the connection does once it is back. */
    openLane: () => lanes.open(),
    /** Chooses `option` on the segment labelled `label`. */
    choose(label: string, option: string) {
      const button = options(label).find((node) => textContent(node) === option)
      const click = button?.properties.onClick
      if (typeof click !== "function") throw new TypeError(`No ${option} option on ${label}`)
      click()
    },
    /** The option that the segment labelled `label` marks as chosen. */
    chosen: (label: string) => {
      const button = options(label).find((node) => node.properties["aria-checked"] === true)
      return button === undefined ? undefined : textContent(button)
    },
    /** The line beside the view switch, and whether it reads as a warning. */
    status: () => {
      const node = mounted.elements().find((candidate) => candidate.properties.class === "usage-status")
      const classList = node?.properties.classList
      return { text: node === undefined ? undefined : textContent(node), warn: typeof classList === "object" && classList !== null && "warn" in classList && classList.warn === true }
    },
  }
}
