import { createSignal, type Accessor } from "solid-js"

import type { BackgroundTab } from "../../../../src/protocol/client/work/background-index.js"

/** The tab that the agents list shows, which the browser remembers (PI-INTERACTION-311). */
export interface AgentsTab {
  readonly shown: Accessor<BackgroundTab>
  readonly choose: (tab: BackgroundTab) => void
}

/** Releases before the tabs kept a filter under this key. Its values, which are no tab, open Agents. */
const TAB_KEY = "flywheel.background.filter"

/** A host with no storage, or one that denies it, keeps the tab for the life of the page. */
export function createAgentsTab(): AgentsTab {
  const [shown, setShown] = createSignal<BackgroundTab>(readTab())
  return {
    shown,
    choose(tab) {
      setShown(tab)
      try {
        localStorage.setItem(TAB_KEY, tab)
      } catch {
        // Storage denied: the choice lasts for this page and no longer.
      }
    },
  }
}

function readTab(): BackgroundTab {
  try {
    return localStorage.getItem(TAB_KEY) === "commands" ? "commands" : "agents"
  } catch {
    return "agents"
  }
}
