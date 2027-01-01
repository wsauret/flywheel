import { createChatGptWebSearch } from "../agent-runtime/web-search/chatgpt.js";
import type { FirstPartyModule, WebBackendContribution } from "../module-contract/module-catalog.js";

const backend = {
  id: "chatgpt",
  create: ({ authDir, connection, credentialSlotClassifier }) => createChatGptWebSearch(authDir, credentialSlotClassifier, undefined, connection),
} as const satisfies WebBackendContribution;

export const webChatgptModule = {
  id: "web-chatgpt",
  dependencies: ["web"],
  contributions: [
    { domain: "webBackends", id: "chatgpt", value: backend },
    { domain: "settings", id: "web-chatgpt", value: { control: "binary", topic: "Tools & permissions", heading: "Web search", shortcutRank: 210, label: "ChatGPT web search", description: "Let agents search the web through ChatGPT." } },
  ],
} as const satisfies FirstPartyModule;
