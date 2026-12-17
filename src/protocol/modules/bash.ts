import { Schema } from "effect"
import { exactStruct } from "../../infra/guards/exact-struct.js"
import { defineProtocolModule, defineProtocolMutation } from "../protocol-module.js"
import { personShellProblem } from "../session/person-shell-command.js"

/** A person supplies only the chat and command. The project host owns all launch options. */
export const bashProtocol = defineProtocolModule({
  id: "bash",
  domains: [],
  mutations: [
    defineProtocolMutation({
      type: "bash.run",
      requestSchema: exactStruct,
      asker: "person",
      blankChat: "adopt",
      fields: {
        sessionId: Schema.NonEmptyString,
        command: Schema.String.check(Schema.makeFilter(command => personShellProblem(command) ?? true)),
      },
      result: Schema.Union([
        Schema.Struct({ ok: Schema.Literal(true) }),
        Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
      ]),
    }),
  ],
})
