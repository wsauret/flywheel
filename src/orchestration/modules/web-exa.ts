import { singletonApiKeyCredential } from "../../infra/providers/auth/auth-context.js";
import { unsetVariableReason } from "../../infra/providers/auth/resolve-key.js";
import { EXA_WEB_PROVIDER_DEFINITION } from "../../infra/providers/auth/web-providers.js";
import { createExaWebSearch } from "../agent-runtime/web-search/exa.js";
import { WebSearchError } from "../agent-runtime/web-search/types.js";
import type { WebBackendContribution, FirstPartyModule } from "../module-contract/module-catalog.js";

const backend = {
  id: "exa",
  create: ({ getAuth, connection }) => createExaWebSearch(() => {
    const credential = singletonApiKeyCredential(connection ? connection.auth : getAuth(), EXA_WEB_PROVIDER_DEFINITION.id);
    if (credential?.type !== "api_key_variable") return credential?.key;
    return async () => {
      const key = await credential.read();
      if (key === undefined) throw new WebSearchError(unsetVariableReason(credential.variable));
      return key;
    };
  }),
} as const satisfies WebBackendContribution;

export const webExaModule = {
  id: "web-exa",
  dependencies: ["web"],
  contributions: [
    { domain: "webBackends", id: "exa", value: backend },
    { domain: "webAuthProviders", id: "exa", value: { ...EXA_WEB_PROVIDER_DEFINITION, group: "web" } },
    { domain: "settings", id: "web-exa", value: { control: "binary", topic: "Tools & permissions", shortcutRank: 210, label: "Exa web search", description: "Let agents search the web through Exa." } },
  ],
} as const satisfies FirstPartyModule;
