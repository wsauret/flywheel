import { CONTEXT_VIEW_COMMAND, CONTEXT_VIEW_COMMAND_NAME, CONTEXT_VIEW_SURFACE, contextViewProtocol } from "../../../protocol/modules/context-view.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { createContextViewReader } from "./reader.js"

/** The view of what a chat sends (PI-INTERACTION-253, ARCH-CONTEXT-052). The kernel owns the record of each request and
 *  its reconstruction; this module names the parts of the rebuilt request and serves them to every client. */
export const contextViewModule = {
  id: "context-view",
  dependencies: [],
  protocol: moduleProtocol({
    contract: contextViewProtocol,
    create: () => ({ serve: {}, mutate: {}, dispose() {} }),
    background: createContextViewReader,
  }),
  contributions: [
    { domain: "commands", id: CONTEXT_VIEW_COMMAND, value: {
      id: CONTEXT_VIEW_COMMAND,
      title: CONTEXT_VIEW_COMMAND_NAME,
      description: "Show what the session sends to the model, part by part, with the size and the text of each part",
      aliases: [],
      opens: CONTEXT_VIEW_SURFACE,
    } },
    { domain: "settings", id: "context-view", value: { control: "binary", topic: "Sessions & storage", shortcutRank: 235, label: "Context view", description: "Show each part of what a session sends to the model" } },
  ],
} as const satisfies FirstPartyModule
