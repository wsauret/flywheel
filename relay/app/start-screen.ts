import { readNotificationAddress } from "../../src/protocol/modules/remote/notification-address.js"
import { createStartWatch, type StartState, type StartStep } from "./start-watch.js"
import "./bootstrap.css"

/** The page's inline script: it wires the loading screen that `index.html`
 *  holds to the start watch. The build puts it and the page's styles into
 *  the document, so the first paint and the recovery wait on no other
 *  request. It must stay small. */

const NETWORK_PROBE_MS = 15_000
const COLORS_KEY = "flywheel.phone.start-colors"
/** The theme tokens that the loading screen reads. */
const COLORS = ["--fw-bg", "--fw-fg", "--fw-fg-muted", "--fw-accent", "--fw-accent-fg"]

const WORDS = {
  opening: "Opening\u2026",
  retrying: "Flywheel is having trouble opening. Trying again\u2026",
  failed: "Flywheel is having trouble opening. It will try again soon.",
} satisfies { readonly [State in StartState]: string }

// The styles show it only while the start is in trouble (PI-REMOTE-058).
const STEPS = {
  script: "Waiting for the page's script",
  storage: "Waiting for this device's storage",
  network: "Waiting for the machine or relay",
  draw: "Waiting for the client to draw",
} satisfies { readonly [Step in StartStep]: string }

function part(selector: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(selector)
  if (!found) throw new Error(`the hosted page has no ${selector}`)
  return found
}

const root = part("#root")
const start = part("#start")
const words = part("#start p")
const stepWords = part("#start .start-step")

/** Draws the loading screen in the colours that the client last wore. */
function wearKeptColors(): void {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(COLORS_KEY) ?? "null")
    if (!Array.isArray(kept)) return
    for (const [index, token] of COLORS.entries()) start.style.setProperty(token, String(kept[index] ?? ""))
  } catch {
    // No kept colours: the screen follows the system setting.
  }
}

/** Keeps the colours that the client wears now. The page takes them from the
 *  client's root, because the palettes ship with the client. A client in the
 *  system's colours, or one without that root, sets none. */
function keepColors(): void {
  const client = root.querySelector<HTMLElement>(".client:not(.stage)")
  if (!client) return
  const worn = COLORS.map((token) => client.style.getPropertyValue(token))
  try {
    if (worn.every((color) => color !== "")) localStorage.setItem(COLORS_KEY, JSON.stringify(worn))
    else localStorage.removeItem(COLORS_KEY)
  } catch {
    // The next load starts in the system's colours.
  }
}

// The client takes a notification's address from the URL before it draws.
// Another try needs it again.
const launch = location.hash
function restoreLaunch(): void {
  if (location.hash === "" && readNotificationAddress(launch) !== undefined) history.replaceState(history.state, "", `${location.pathname}${launch}`)
}

wearKeptColors()
const watch = createStartWatch({
  // Read through the window at each use: the property itself can throw.
  storage: {
    getItem: (key) => sessionStorage.getItem(key),
    setItem: (key, value) => sessionStorage.setItem(key, value),
    removeItem: (key) => sessionStorage.removeItem(key),
  },
  now: () => Date.now(),
  after: (ms, run) => {
    const timer = setTimeout(run, ms)
    return () => clearTimeout(timer)
  },
  inFront: () => document.visibilityState === "visible",
  show: (state, step) => {
    start.dataset.state = state
    words.textContent = WORDS[state]
    stepWords.textContent = STEPS[step]
  },
  remove: () => start.remove(),
  reachable: async () => {
    const response = await fetch(location.pathname, { cache: "no-store", signal: AbortSignal.timeout(NETWORK_PROBE_MS) })
    if (!response.ok) throw new Error(`the page's host answered ${response.status}`)
  },
  reload: () => {
    restoreLaunch()
    location.reload()
  },
})
window.flywheelStart = watch

part("#start button").addEventListener("click", watch.retry)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") return watch.cameToFront()
  watch.leftFront()
  keepColors()
})
const drawing = new MutationObserver(() => {
  if (!root.hasChildNodes()) return
  drawing.disconnect()
  watch.finish()
})
drawing.observe(root, { childList: true })