import { createMemo } from "solid-js"

import { useClient } from "../../client-context.js"
import { SettingTopics } from "./setting-rows.js"
import { ReadingView, Sheet } from "../sheet.js"

/** The module selection, from the same live settings as the full sheet. */
export function CapabilitiesSheet() {
  const client = useClient()
  // A memo, because each publication of the page replaces its state.
  const settings = createMemo(() => client.state().panelSettings)

  return (
    <Sheet title="Capabilities" fill onClose={client.closeSheet}>
      <ReadingView of={settings()} what="the settings" scope={client.state().sessionId} onRetry={() => { void client.actions.rereadShown() }}>
        {(current) => <SettingTopics client={client} current={current} capabilitiesOnly />}
      </ReadingView>
    </Sheet>
  )
}
