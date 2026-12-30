import type { AuthServerEntry } from "../../auth/auth-status-protocol-types.js"
import { API_KEY_VARIABLE_NOTE } from "./provider-account-copy.js"
import { firstReadWords } from "../../runtime/reading.js"

/** The words for adding and removing a server, shared by every client that offers it. */
export const SERVER_COPY = {
  action: "Add server",
  lead: "Address of a server that speaks the OpenAI API: your own, such as Ollama, LM Studio, llama.cpp, or vLLM, or a hosted endpoint. When the server asks for an API key, Flywheel asks you for it.",
  placeholder: "http://localhost:11434",
  searching: firstReadWords("Looking for a server on the usual ports", "..."),
  found: "Found a server on a usual port.",
  checking: "Checking the server...",
  keyLead: (address: string, profile: string) => `Paste the API key for ${address}. Flywheel keeps it in the ${profile} profile, not in flywheel.toml. ${API_KEY_VARIABLE_NOTE}`,
  keyPlaceholder: "API key",
  /** The result line after an add: the entry's id and how many models the server listed. */
  added: (id: string, modelCount: number) => `Added ${id}: ${modelCount} ${modelCount === 1 ? "model" : "models"}`,
  removeTitle: (label: string) => `Remove ${label}?`,
  removeDetail: ({ section, id }: Pick<AuthServerEntry, "section" | "id">) => `Flywheel removes [${section}.${id}] from flywheel.toml. The server itself is not changed.`,
  removeConfirm: "Remove",
} as const

/** The API that a server's row names. Chat Completions is what a person expects of a server, so only the other one
 *  is worth a word. */
export function serverApiNote(server: Pick<AuthServerEntry, "api"> | undefined): string | undefined {
  return server?.api === "responses" ? "Responses API" : undefined
}
