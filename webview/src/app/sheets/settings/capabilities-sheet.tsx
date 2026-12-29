import { currentOf } from "../../../../../src/protocol/client/runtime/reading/reading.js"
import { Show } from "solid-js"

import { useClient } from "../../client-context.js"
import { SettingTopics } from "./setting-rows.js"
import { Sheet, SheetLoading } from "../sheet.js"

/** The module selection, from the same live settings as the full sheet. */
export function CapabilitiesSheet() {
  const client = useClient()
  const settings = () => currentOf(client.state().panelSettings)?.value

  return (
    <Sheet title="Capabilities" onClose={client.closeSheet}>
      <Show when={settings()} fallback={<SheetLoading />}>
        {(current) => <SettingTopics client={client} current={current} capabilitiesOnly />}
      </Show>
    </Sheet>
  )
}
