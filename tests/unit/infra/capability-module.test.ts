import { describe, expect, test } from "bun:test";
import { composeModules, type ModuleDescriptor } from "../../../src/infra/definitions/module-descriptor.js";

interface Contributions {
  readonly tools: { readonly name: string };
  readonly prompts: { readonly text: string };
}
interface Observers { readonly turn: (event: string) => void }
interface Gates { readonly execution: (input: string) => boolean }

type Module = ModuleDescriptor<Contributions, Observers, Gates>;

const core = {
  id: "core",
  dependencies: [],
  contributions: [
    { domain: "tools", id: "read", value: { name: "read" } },
    { domain: "prompts", id: "core", value: { text: "core" } },
  ],
  observers: [{ seam: "turn", observer: (_event: string) => undefined }],
} as const satisfies Module;

const extension = {
  id: "extension",
  dependencies: ["core"],
  contributions: [{ domain: "tools", id: "write", value: { name: "write" } }],
  gates: [{ seam: "execution", gate: (_input: string) => true }],
} as const satisfies Module;

describe("capability module composition", () => {
  test("is independent of catalog order and sorts domains and ids", () => {
    const plain = { id: "plain", dependencies: [], contributions: [] } as const satisfies Module;
    const forward = composeModules([core, extension, plain]);
    const reverse = composeModules([plain, extension, core]);
    expect(reverse).toEqual(forward);
    expect(forward.enabledModuleIds).toEqual(["core", "extension", "plain"]);
    expect(forward.gates).toEqual(extension.gates);
    expect(forward.observers).toEqual(core.observers);
    expect(forward.contributions.map(({ domain, id }) => `${String(domain)}:${id}`)).toEqual(["prompts:core", "tools:read", "tools:write"]);
  });

  test("keeps a disabled module installed but excludes its contributions and gates from execution", () => {
    const result = composeModules([core, extension], { disabledModuleIds: ["extension"] });
    expect(result.enabledModuleIds).toEqual(["core"]);
    expect(result.installedContributions.map(({ id }) => id)).toEqual(["core", "read", "write"]);
    expect(result.contributions.map(({ id }) => id)).toEqual(["core", "read"]);
    expect(result.gates).toEqual([]);
  });

  test("a module whose dependency is off is off in the effective selection", () => {
    const result = composeModules([core, extension], { disabledModuleIds: ["core"] });
    expect(result.enabledModuleIds).toEqual([]);
    expect(result.gates).toEqual([]);
  });

  test("validates dependencies and cycles in disabled modules", () => {
    const unknownDependency = { ...extension, dependencies: ["missing"] } as const satisfies Module;
    expect(() => composeModules([core, unknownDependency], { disabledModuleIds: ["extension"] })).toThrow("extension requires unknown module missing");

    const cyclic = [
      { ...core, id: "a", dependencies: ["b"] },
      { ...extension, id: "b", dependencies: ["a"] },
    ] as const satisfies readonly Module[];
    expect(() => composeModules(cyclic, { disabledModuleIds: ["a", "b"] })).toThrow("Capability module dependency cycle: a -> b -> a");
  });

  test("rejects duplicate module, contribution, and gate identities", () => {
    expect(() => composeModules([core, core])).toThrow("Duplicate capability module id: core");
    expect(() => composeModules([core, { ...extension, contributions: [{ domain: "tools", id: "read", value: { name: "other" } }] }])).toThrow("Duplicate tools contribution id: read");
    expect(() => composeModules([extension, { ...core, gates: [{ seam: "execution", gate: (_input: string) => false }] }])).toThrow("Duplicate gate for seam: execution");
  });

  test("warns instead of rejecting explicitly degraded contribution domains", () => {
    const result = composeModules([core], { disabledModuleIds: ["core"], warnWhenEmpty: ["tools", "prompts"] });
    expect(result.warnings).toEqual(["No prompts contributions are enabled", "No tools contributions are enabled"]);
  });
});
