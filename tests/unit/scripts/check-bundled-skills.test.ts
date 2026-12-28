import { describe, expect, test } from "bun:test";
import { fileTemporaryDirectory, projectFolders } from "../../helpers/directories.js";
import { agentAssetMarkerFindings, knownCapabilityTerm } from "../../../scripts/check-bundled-skills.js";
import { bundledAgentAsset, type AgentAssetName } from "../../../src/infra/definitions/agent-assets/system-prompt.js";
import { installedDefinitionBundles } from "../../../src/orchestration/module-contract/module-catalog.js";
import { installedPersonaToolEntries } from "../../../src/orchestration/agent-runtime/tools/dispatch/tool-catalog.js";
import { createProjectDefinitionRegistry } from "../../../src/workflows/definitions/definition-registry.js";

const root = fileTemporaryDirectory("flywheel-bundled-skills-test-");
const known = knownCapabilityTerm(createProjectDefinitionRegistry({ ...projectFolders(root), userDataRoot: root, accountHome: root, skillRoots: [], bundles: installedDefinitionBundles(), personaToolEntries: installedPersonaToolEntries() }));

/** The bundled assets with `name` changed by `mutate`. */
const mutated = (name: AgentAssetName, mutate: (text: string) => string) => (asset: AgentAssetName) => asset === name ? mutate(bundledAgentAsset(asset)) : bundledAgentAsset(asset);

describe("agent asset capability markers", () => {
  for (const name of ["system-prompt.md", "engineering-doctrine.md"] as const) {
    test(`reject an unknown term and an unclosed block in ${name}`, () => {
      expect(agentAssetMarkerFindings(known, mutated(name, (text) => text.replace("&bash}}", "&bsah}}")))).toEqual([
        `bundled-agent-asset: ${name}: capability marker names unknown term "bsah"`,
      ]);
      const unclosed = agentAssetMarkerFindings(known, mutated(name, (text) => text.slice(0, text.lastIndexOf("{{end}}"))));
      expect(unclosed).toHaveLength(1);
      expect(unclosed[0]).toMatch(new RegExp(`^bundled-agent-asset: ${name.replace(".", "\\.")}: Capability block opened at line \\d+ has no \\{\\{end\\}\\}$`));
    });
  }
});
