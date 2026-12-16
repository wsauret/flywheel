import { describe, expect, it } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { loadStandalonePersonaRegistry } from "../../../../../src/workflows/agents/registry.js";
import { repoDefinitions } from "../../../../helpers/project-definitions.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

const temporary = temporaryDirectories();

function writePersona(root: string, name: string, skills = ""): void {
  writeFileSync(join(root, `${name}.md`), `---
name: ${name}
description: Audits code.
role: reviewer
tools: ["read"]
${skills}
---
Role body.`);
}

describe("loadStandalonePersonaRegistry", () => {
  it("preserves declared and absent skills while skipping only the malformed persona", () => {
    const root = temporary("flywheel-agent-loader-");
    writePersona(root, "auditor", 'requiredSkills: ["implementation-planning", "code-review"]');
    writePersona(root, "reader");
    writePersona(root, "invalid", 'requiredSkills: "auditing"');

    const registry = loadStandalonePersonaRegistry(root, repoDefinitions().skills());
    expect(registry.get("auditor")).toMatchObject({ kind: "persona", requiredSkills: ["implementation-planning", "code-review"] });
    const reader = registry.get("reader");
    expect(reader?.kind).toBe("persona");
    expect(reader).not.toHaveProperty("requiredSkills");
    expect(registry.has("invalid")).toBe(false);
  });

  it("fails the load when a persona requires an uninstalled skill", () => {
    const root = temporary("flywheel-agent-loader-");
    writePersona(root, "auditor", 'requiredSkills: ["implementation-planning", "not-installed"]');
    expect(() => loadStandalonePersonaRegistry(root, repoDefinitions().skills())).toThrow(
      'Persona "auditor" requires uninstalled skill(s): not-installed',
    );
  });
});
