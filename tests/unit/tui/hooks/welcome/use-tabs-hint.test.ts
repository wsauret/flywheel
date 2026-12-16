import { expect, it, mock } from "bun:test"
import { createSignal } from "solid-js"
import type { RuntimeConfigView } from "../../../../../src/protocol/settings/runtime-config-protocol-types.js"
import { useTabsHint } from "../../../../../src/tui/hooks/welcome/use-tabs-hint.js"
import { configValues } from "../../modals/settings/_settings-modal-fixtures.js"
import type { FrontendMutation, MutationResult } from "../../../../../src/protocol/runtime/app-service-types.js"
import { runtimeDispatch } from "../../../../helpers/runtime-dispatch.js"

type ConfigMutation = Extract<FrontendMutation, { type: "config.mutate" }>

function view(dismissed: boolean): RuntimeConfigView {
  return { revision: 1, values: { ...configValues(), tabsHintDismissed: dismissed }, status: { kind: "valid" }, warnings: [], diagnostics: [] }
}

it("keeps the hint visible after a stale dismissal until the saved setting arrives", async () => {
  const [current, setCurrent] = createSignal<RuntimeConfigView | undefined>()
  const write = mock(async (_command: ConfigMutation): Promise<MutationResult<ConfigMutation>> => ({ kind: "committed", revision: 2 }))
  write.mockImplementationOnce(async (): Promise<MutationResult<ConfigMutation>> => ({ kind: "stale", message: "The configuration changed before this update. Try again." }))
  const showToast = mock(() => {})
  const hint = useTabsHint({ view: current, settlePublication: async () => true }, { dispatch: runtimeDispatch({ "config.mutate": write }) }, showToast)

  expect(hint.dismissed()).toBe(true)
  setCurrent(view(false))
  expect(hint.dismissed()).toBe(false)
  await hint.dismiss()
  expect(showToast).toHaveBeenCalledWith({ message: "Tabs hint dismissal failed: The configuration changed before this update. Try again.", variant: "error" })
  expect(hint.dismissed()).toBe(false)

  await hint.dismiss()
  expect(write).toHaveBeenLastCalledWith({
    type: "config.mutate",
    setting: { id: "tabsHintDismissed", expected: { kind: "value", value: false }, desired: true },
  })
  expect(showToast).toHaveBeenCalledTimes(1)
  setCurrent({ ...view(true), revision: 2 })
  expect(hint.dismissed()).toBe(true)
})
