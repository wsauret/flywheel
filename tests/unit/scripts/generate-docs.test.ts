import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkGeneratedDocs, writeGeneratedDocs } from "../../../scripts/generate-docs.js";
import { constraintSummary, renderConfigurationDocs } from "../../../scripts/render-config-docs.js";
import { renderCliReference, renderCommandReference } from "../../../scripts/render-reference-docs.js";
import { commandSyntax, rootHelp } from "../../../src/cli/root-help.js";
import { configReference } from "../../../src/orchestration/config/schema/config-reference.js";
import { installedConfigSchema } from "../../../src/orchestration/config/schema/schema.js";
import { SHIPPED_MODULES } from "../../../scripts/shipped-modules.js";
import { DEVELOPMENT_MODULES } from "../../../src/orchestration/development-modules.js";
import { createKeymap } from "../../../src/tui/terminal/keymap/keymap.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

describe("generated user documentation", () => {
  test("renders each setting's metadata and decodable example in its own branch", () => {
    const reference = configReference();
    const rendered = renderConfigurationDocs(reference);
    const decode = Schema.decodeUnknownSync(installedConfigSchema());
    for (const entry of reference.entries) {
      const heading = `### \`${entry.path}\``;
      const sections = rendered.split(heading).slice(1).map((section) => section.split("\n### ")[0] ?? "");
      const section = entry.branch === undefined ? sections[0] : sections.find((candidate) => candidate.includes(`- Branch: ${entry.branch}`));
      expect(section, heading).toContain("- Application: ");
      expect(section, heading).toContain(`- Type: \`${entry.type}\``);
      expect(section, heading).toContain(entry.description);
      expect(section, heading).toContain(entry.defaultState.kind === "unset" ? "- Default: unset" : `- Default: \`${JSON.stringify(entry.defaultState.value)}\``);
      const summary = entry.openVocabulary === undefined && !Array.isArray(entry.constraints?.enum) ? constraintSummary(entry.constraints) : undefined;
      if (entry.openVocabulary !== undefined) expect(section, heading).toContain(`- Shape: ${entry.openVocabulary}`);
      else if (Array.isArray(entry.constraints?.enum)) expect(section, heading).toContain("- Allowed values:");
      else if (summary !== undefined) expect(section, heading).toContain(`- Constraints: ${summary}`);
      const code = section?.match(/```toml\n([\s\S]*?)\n```/)?.[1] ?? "";
      expect(code).toBe(entry.snippet);
      if (entry.ownership === "runtime-owned") expect(code.startsWith("# ")).toBe(true);
      else {
        expect(entry.example).toBe(code);
        expect(() => decode(Bun.TOML.parse(code))).not.toThrow();
      }
    }
    const keybindings = reference.entries.find((entry) => entry.path.startsWith("keybindings"))?.example ?? "";
    const overrides = decode(Bun.TOML.parse(keybindings)).keybindings;
    expect(Object.keys(overrides).length).toBeGreaterThan(0);
    expect(createKeymap(overrides).issues).toEqual([]);

    expect(rendered).toContain("- Constraints: integer, at least 0");
    const persistentSection = rendered.split("### `allow_persistent_processes`")[1]?.split("\n### ")[0] ?? "";
    expect(persistentSection).toContain("`next-request`");
    expect(persistentSection).toContain("`use-time-revalidate`");
    const reviewSection = rendered.split("### `skills.review_interval_iterations`")[1]?.split("\n### ")[0] ?? "";
    expect(reviewSection).toContain("`next-request`");
    expect(reviewSection).not.toContain("`next-use`");
    const maintenanceSection = rendered.split("### `skills.stale_after_days`")[1]?.split("\n### ")[0] ?? "";
    expect(maintenanceSection).toContain("`next-use`");
    expect(maintenanceSection).not.toContain("`next-request`");
    expect(rendered).not.toContain("- Ownership:");
    expect(rendered).not.toContain("- Sensitivity:");
  });

  test("checker reports missing and drifted pages without mutation, and a write makes every page current", async () => {
    const root = temporaryDirectory("generated-docs-");
    expect((await checkGeneratedDocs(root)).map(({ status }) => status)).toEqual(["missing", "missing", "missing", "missing"]);
    expect(readdirSync(root)).toEqual([]);
    await writeGeneratedDocs(root);
    const written = readdirSync(root).toSorted().map((file) => readFileSync(join(root, file)));
    const configuration = readFileSync(join(root, "configuration.md"), "utf8");
    expect(configuration).not.toContain("\r");
    expect(configuration).toMatch(/[^\n]\n$/);
    await writeGeneratedDocs(root);
    expect(readdirSync(root).toSorted().map((file) => readFileSync(join(root, file)))).toEqual(written);
    expect((await checkGeneratedDocs(root)).every(({ status }) => status === "current")).toBe(true);
    writeFileSync(join(root, "keys.md"), `${readFileSync(join(root, "keys.md"), "utf8")}x`);
    const before = readFileSync(join(root, "keys.md"));
    expect(await checkGeneratedDocs(root)).toContainEqual({ file: "keys.md", status: "different" });
    expect(readFileSync(join(root, "keys.md"))).toEqual(before);
  });

  test("the CLI reference lists every option, every shipped command, and no development noun", async () => {
    const rendered = await renderCliReference();
    const { kernel, contributed, options } = await rootHelp(SHIPPED_MODULES);
    const visible = (text: string): string => text.replaceAll(/(<[^<>\s]+>)/g, "`$1`");
    for (const { flags, description } of options) expect(rendered).toContain(`| \`${flags}\` | ${visible(description)}`);
    for (const { noun, verbs } of [...kernel, ...contributed]) {
      for (const verb of verbs) expect(rendered).toContain(`| \`flywheel ${commandSyntax(noun, verb).replaceAll("|", "\\|")}\` | ${visible(verb.description)} |`);
    }
    const developmentNouns = DEVELOPMENT_MODULES.flatMap((module) => module.contributions.flatMap((contribution) => contribution.domain === "cli" ? [contribution.id] : []));
    expect(developmentNouns.length).toBeGreaterThan(0);
    for (const noun of developmentNouns) expect(rendered).not.toContain(`flywheel ${noun}`);
  });

  test("renders command placeholders as code, not HTML", () => {
    const command = { id: "experiment", title: "Experiment", description: "Design <goal>", aliases: [], opens: "experiment" };
    const page = renderCommandReference([{ id: "experiments", dependencies: [], contributions: [{ domain: "commands", id: command.id, value: command }] }]);
    expect(page).toContain("| Design `<goal>` |");
  });

  test("rejects missing metadata", () => {
    const reference = configReference();
    const entry = reference.entries[0];
    if (entry === undefined) throw new Error("Expected configuration reference entries");
    const invalidReference = { ...reference, entries: [{ ...entry, description: "" }] };
    expect(() => renderConfigurationDocs(invalidReference)).toThrow("Missing description");
  });
});
