import { render } from "solid-js/web"

import { BrandTile } from "../src/app/controls/icons.js"
import { AddProjectSheet } from "../src/app/sessions/rows/add-project.js"
import { localOffers, projectAddress } from "./account.js"

/** Show the shared picker before a project exists. The hub owns admission
 *  and disposes the sheet on close or navigation. */
export function mountHubPicker(
  root: HTMLElement,
  post: (path: string, init: RequestInit) => Promise<Response>,
  close: () => void,
): () => void {
  const offers = localOffers((body, client) => post("/offers", {
    body: JSON.stringify(body), headers: { "X-Flywheel-Client": client },
  }))
  async function open(project: string, signal: AbortSignal) {
    const url = await projectAddress(await post(`/projects/${encodeURIComponent(project)}/new`, { signal }))
    if (signal.aborted) return false
    location.assign(url.href)
    return true
  }
  return render(() => <div class="client"><AddProjectSheet offers={offers} onAdded={open} onClose={close} /></div>, root)
}

/** Why this page cannot reach the project: it holds no token, or the one it
 *  holds no longer opens the runtime at this origin. */
export type GateReason = "missing" | "refused"

/** The page a browser sees when it has no way into the project: the brand,
 *  one sentence on what happened, and the one command that opens the project
 *  with a fresh link. It replaces the client wholesale, because until the
 *  page holds a token there is nothing behind it a person could use. */
function Gate(props: { readonly reason: GateReason }) {
  return (
    <div class="client">
      <div class="pane">
        <div class="stage stage-starting" role="status" aria-label="Flywheel needs its link">
          <BrandTile size={96} />
          <div class="stage-title">Flywheel</div>
          <p class="stage-body">
            {props.reason === "missing"
              ? "This browser does not have access to this project."
              : "This link no longer opens the project."}
            {" "}Run <code>flywheel web</code> in the project's folder to open it.
          </p>
        </div>
      </div>
    </div>
  )
}

/** Shows the gate in `root`, replacing whatever was there. */
export function showGate(root: HTMLElement, reason: GateReason): void {
  root.replaceChildren()
  render(() => <Gate reason={reason} />, root)
}
