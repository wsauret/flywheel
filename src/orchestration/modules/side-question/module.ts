import { SIDE_QUESTION_COMMAND, SIDE_QUESTION_COMMAND_NAME, SIDE_QUESTION_SURFACE, sideQuestionProtocol } from "../../../protocol/modules/side-question.js"
import { moduleProtocol } from "../../app-service/module-protocol-host.js"
import type { FirstPartyModule } from "../../module-contract/module-catalog.js"
import { sideQuestionHost } from "./host.js"
import { createChatSideQuestions } from "./request.js"
import { createSideQuestionProtocol } from "./protocol.js"

export const sideQuestionModule = {
  id: "side-question",
  dependencies: [],
  protocol: moduleProtocol({ contract: sideQuestionProtocol, create: createSideQuestionProtocol }),
  contributions: [
    { domain: "chatHosts", id: "side-question", value: { handle: sideQuestionHost, create: createChatSideQuestions } },
    { domain: "commands", id: SIDE_QUESTION_COMMAND, value: {
      id: SIDE_QUESTION_COMMAND,
      title: SIDE_QUESTION_COMMAND_NAME,
      description: "Ask something on the side without interrupting",
      aliases: [],
      execute: async (host, argument) => {
        const session = host.session
        const current = await session?.host(sideQuestionHost)
        if (!session || !current) return { kind: "unavailable", message: "Side questions need an open session" }
        if (argument?.trim()) await current.ask(argument)
        return { kind: "open", surface: SIDE_QUESTION_SURFACE, sessionId: session.id }
      },
    } },
    { domain: "settings", id: "side-question", value: { control: "binary", topic: "Sessions & storage", heading: "Work in a session", shortcutRank: 190, label: "Side questions", keywords: "without interrupting", description: "Ask a question with /btw while the session keeps working." } },
  ],
} as const satisfies FirstPartyModule
