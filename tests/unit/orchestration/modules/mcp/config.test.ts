import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Redacted, Result, Schema } from "effect";
import { projectSettingsFile } from "../../../../../src/infra/platform/files/paths.js";
import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js";
import { loadConfig } from "../../../../../src/orchestration/config/loader.js";
import { configSection } from "../../../../../src/orchestration/config/schema/config-section.js";
import {
  McpServerConfigSchema,
  McpConfigSchema,
  resolveMcpConfig,
  mcpConfigSection,
  resolveMcpTemplate,
} from "../../../../../src/orchestration/modules/mcp/config.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

function decodes(value: unknown): boolean {
  return Result.isSuccess(Schema.decodeUnknownResult(McpServerConfigSchema)(value));
}

describe("MCP config", () => {
  it("reads old global TOML without rewriting it and refuses malformed project choices", () => {
    const directory = temporaryDirectory("flywheel-mcp-config-");
    const file = join(directory, "flywheel.toml");
    const old = '[mcp.servers.old]\ncommand = "bun"\nenabled = false\n';
    writeFileSync(file, old);
    const config = configSection(loadConfig(file).config, mcpConfigSection);
    expect(config.projects).toEqual({});
    expect(resolveMcpConfig(config, "/a").servers.old?.enabled).toBe(false);
    expect(readFileSync(file, "utf8")).toBe(old);
    for (const [entry, message] of [
      ['enabled = true', "global MCP server"],
      ['enabled = "yes"', "enabled-only boolean"],
      ['enabled = true\nextra = 1', "enabled-only boolean"],
      ['enabled = true\nclient = "claude"', "enabled-only boolean"],
      ['command = "bun"\nurl = "https://example.test"', "exactly one MCP transport"],
    ]) {
      const source = `[mcp.projects."/a".servers.orphan]\n${entry}\n`;
      writeFileSync(file, source);
      expect(() => loadConfig(file)).toThrow(message);
      expect(readFileSync(file, "utf8")).toBe(source);
    }
  });

  it("resolves private project definitions and enabled overrides without merging connection fields", () => {
    const config = Schema.decodeUnknownSync(McpConfigSchema)({
      servers: { shared: { url: "https://global.test", headers: { "X-Account": "global" }, oauth: { client_id: "global" } }, off: { command: "old", args: ["serve"], env: { MODE: "global" }, enabled: false } },
      projects: { "/a": { servers: { shared: { url: "https://local.test" }, off: { enabled: true }, only: { command: "local" } } } },
    });
    const a = resolveMcpConfig(config, "/a");
    expect(a.servers.shared).toEqual({ url: "https://local.test", headers: {}, enabled: true });
    expect(a.servers.off).toEqual({ command: "old", args: ["serve"], env: { MODE: "global" }, enabled: true });
    expect(a.metadata.shared).toMatchObject({ definitionScope: "project", hasGlobalFallback: true });
    expect(a.metadata.off).toMatchObject({ definitionScope: "global", enabledScope: "project" });
    expect(resolveMcpConfig(config, "/b").servers.only).toBeUndefined();
    expect(resolveMcpConfig(config, "/b").servers.shared?.oauth?.client_id).toBe("global");
    const overridden = resolveMcpConfig({ ...config, projects: { "/a": { servers: { shared: { enabled: false } } } } }, "/a");
    expect(overridden.servers.shared).toEqual({ ...config.servers.shared!, enabled: false });
  });

  it("takes the person's text for a server from the project first, never for a project's own definition from the global text", () => {
    const config = Schema.decodeUnknownSync(McpConfigSchema)({
      servers: { shared: { command: "a" }, off: { command: "b" }, own: { command: "c" }, plain: { command: "d" } },
      descriptions: { shared: "Global shared", off: "Global off", own: "Global own" },
      projects: { "/a": { servers: { off: { enabled: false }, own: { command: "local" } }, descriptions: { shared: "Project shared" } } },
    });
    const texts = (root: string) => Object.entries(resolveMcpConfig(config, root).metadata).map(([name, source]) => [name, source.description]);
    expect(texts("/a")).toEqual([["shared", "Project shared"], ["off", "Global off"], ["own", undefined], ["plain", undefined]]);
    expect(texts("/b")).toEqual([["shared", "Global shared"], ["off", "Global off"], ["own", "Global own"], ["plain", undefined]]);
  });

  it("ignores an enabled override of a server that is gone in a project's own file, with one warning, and refuses every other fault there", () => {
    const userDataRoot = temporaryDirectory("flywheel-mcp-config-");
    const file = join(userDataRoot, "flywheel.toml");
    const settingsDir = projectEntryDir(userDataRoot, "a-1");
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    writeFileSync(file, '[mcp.servers.real]\ncommand = "bun"\n');
    const load = (entry: string) => {
      writeFileSync(projectSettingsFile(settingsDir), `auth_profile = "work"\n[mcp.servers.gone]\n${entry}\n`);
      const { config, warnings } = loadConfig(file, {}, userDataRoot, { projectRoot: "/a", settingsDir });
      return { servers: Object.keys(resolveMcpConfig(configSection(config, mcpConfigSection), "/a").servers), profile: config.auth.project_profiles["/a"], warnings };
    };
    const ignored = load("enabled = true");
    expect(ignored).toMatchObject({ servers: ["real"], profile: "work" });
    expect(ignored.warnings).toHaveLength(1);
    expect(ignored.warnings[0]).toContain('mcp.projects."/a".servers.gone');
    for (const [entry, message] of [
      ["", "enabled-only boolean"],
      ["enabled = true\nextra = 1", "enabled-only boolean"],
      ['command = "bun"\nurl = "https://example.test"', "exactly one MCP transport"],
    ] as const) {
      const faulty = load(entry);
      expect(faulty.profile).toBeUndefined();
      expect(faulty.warnings).toHaveLength(1);
      expect(faulty.warnings[0]).toContain(message);
    }
  });

  it("ignores the text of a name that no definition has, with one warning, and keeps the file and every server", () => {
    const file = join(temporaryDirectory("flywheel-mcp-config-"), "flywheel.toml");
    const source = `[mcp.servers.work]
command = "bun"
[mcp.descriptions]
work = "Tickets"
gone = "private words"
[mcp.projects."/a".descriptions]
work = "Project tickets"
lost = "private words"
`;
    writeFileSync(file, source);
    const loaded = loadConfig(file);
    const config = configSection(loaded.config, mcpConfigSection);
    expect(resolveMcpConfig(config, "/a").metadata.work?.description).toBe("Project tickets");
    expect(Object.keys(resolveMcpConfig(config, "/a").metadata)).toEqual(["work"]);
    expect(loaded.warnings).toHaveLength(2);
    expect(loaded.warnings[0]).toContain("mcp.descriptions.gone");
    expect(loaded.warnings[1]).toContain('mcp.projects."/a".descriptions.lost');
    expect(loaded.warnings.join(" ")).not.toContain("private words");
    expect(readFileSync(file, "utf8")).toBe(source);
  });

  it("normalizes stdio and HTTP servers", () => {
    const stdio = Schema.decodeUnknownSync(McpServerConfigSchema)({ command: "bun" });
    expect(stdio).toEqual({ command: "bun", args: [], env: {}, enabled: true });
    const oauth = { client_id: "123.456", callback_port: 3118, scope: "search:read.public" };
    expect(Schema.decodeUnknownSync(McpServerConfigSchema)({ url: "https://example.test/mcp", oauth }))
      .toEqual({ url: "https://example.test/mcp", headers: {}, oauth, enabled: true });
  });

  it("preserves authored dictionary names and rejects inherited names as orphan overrides", () => {
    const file = join(temporaryDirectory("flywheel-mcp-config-"), "flywheel.toml");
    for (const name of ["__proto__", "toString", "constructor"]) {
      expect(Object.keys(resolveMcpConfig(Schema.decodeUnknownSync(McpConfigSchema)({}), name).servers)).toEqual([]);
      writeFileSync(file, `[mcp.projects."${name}".servers."${name}"]\ncommand = "local"\n`);
      const config = configSection(loadConfig(file).config, mcpConfigSection);
      const resolved = resolveMcpConfig(config, name);
      expect(Object.keys(resolved.servers)).toEqual([name]);
      expect(resolved.servers[name]).toMatchObject({ command: "local" });
      expect(Object.keys(resolved.metadata)).toEqual([name]);
      expect(resolved.metadata[name]).toMatchObject({ definitionScope: "project", hasGlobalFallback: false });
      expect(Object.keys(resolveMcpConfig(config, "/missing").servers)).toEqual([]);
      writeFileSync(file, `[mcp.servers."${name}"]\ncommand = "global"\n[mcp.projects."${name}".servers."${name}"]\nenabled = false\n`);
      expect(resolveMcpConfig(configSection(loadConfig(file).config, mcpConfigSection), name).servers[name])
        .toMatchObject({ command: "global", enabled: false });
      writeFileSync(file, `[mcp.servers.real]\ncommand = "global"\n[mcp.projects."/a".servers."${name}"]\nenabled = true\n`);
      expect(() => loadConfig(file)).toThrow("global MCP server");
    }
  });

  it("rejects missing, duplicate, and cross-transport fields", () => {
    expect(decodes({})).toBe(false);
    expect(decodes({ command: "bun", url: "https://example.test" })).toBe(false);
    expect(decodes({ command: "bun", headers: { Authorization: "x" } })).toBe(false);
    expect(decodes({ url: "https://example.test", args: ["serve"] })).toBe(false);
    expect(decodes({ command: "bun", oauth: { client_id: "client" } })).toBe(false);
    expect(decodes({ url: "https://example.test", oauth: { callback_port: 70000 } })).toBe(false);
    expect(decodes({ url: "https://example.test", client: "claude" })).toBe(true);
    expect(decodes({ url: "https://example.test", client: "other" })).toBe(false);
    expect(decodes({ command: "bun", client: "claude" })).toBe(false);
  });

  it("reports targeted loader errors for conflicting transport fields", () => {
    const file = join(temporaryDirectory("flywheel-mcp-config-"), "flywheel.toml");
    writeFileSync(file, 'mcp.servers.test = { command = "bun", url = "https://example.test" }\n');
    expect(() => loadConfig(file)).toThrow("expected exactly one MCP transport");
    writeFileSync(file, 'mcp.servers.test = { command = "bun", headers = { Authorization = "x" } }\n');
    expect(() => loadConfig(file)).toThrow("stdio server");
    writeFileSync(file, 'mcp.servers.test = { url = "https://example.test", env = { TOKEN = "x" } }\n');
    expect(() => loadConfig(file)).toThrow("HTTP server");
  });

  it("resolves templates only against the supplied environment and redacts the value", () => {
    const value = resolveMcpTemplate(["Bearer $", "{TOKEN}"].join(""), { TOKEN: "secret" });
    expect(Redacted.value(value)).toBe("Bearer secret");
    expect(String(value)).not.toContain("secret");
    expect(() => resolveMcpTemplate(["$", "{MISSING}"].join(""), {})).toThrow("MCP environment variable is not set: MISSING");
  });

  it("uses the default of a :- template when the variable is not set or is empty, and redacts only real values", () => {
    const template = `https://mcp.example/\${MCPPATH:-mcp}/\${TOKEN}`;
    const substitutions: Redacted.Redacted<string>[] = [];
    expect(Redacted.value(resolveMcpTemplate(template, { TOKEN: "t" }, substitutions))).toBe("https://mcp.example/mcp/t");
    expect(substitutions.map(Redacted.value)).toEqual(["t"]);
    expect(Redacted.value(resolveMcpTemplate(template, { MCPPATH: "", TOKEN: "t" }))).toBe("https://mcp.example/mcp/t");
    expect(Redacted.value(resolveMcpTemplate(template, { MCPPATH: "v2", TOKEN: "t" }))).toBe("https://mcp.example/v2/t");
    expect(Redacted.value(resolveMcpTemplate(`\${EMPTY:-}`, {}))).toBe("");
  });
});
