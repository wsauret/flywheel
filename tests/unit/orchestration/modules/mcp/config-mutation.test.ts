import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Schema, Redacted } from "effect";
import { createRuntimeConfigOwner } from "../../../../../src/orchestration/config/runtime-config-owner.js";
import { addMcpServers, mcpExpectedToken, mcpMutationMessage, removeMcpServer, setMcpClient, setMcpDescription, setMcpEnabled } from "../../../../../src/orchestration/modules/mcp/config-mutation.js";
import { McpConfigSchema, mcpConfigSection, resolveMcpConfig } from "../../../../../src/orchestration/modules/mcp/config.js";
import { configSection } from "../../../../../src/orchestration/config/schema/config-section.js";
import { createMcpCredentialStore } from "../../../../../src/orchestration/modules/mcp/oauth/credentials.js";
import { projectSettingsFile } from "../../../../../src/infra/platform/files/paths.js";
import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js";
import { openProject } from "../../../../../src/infra/projects/project-records.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();
interface EnvironmentValues { readonly [key: string]: string }
const currentMcpConfig = (owner: Awaited<ReturnType<typeof createRuntimeConfigOwner>>) => configSection(owner.snapshot().config, mcpConfigSection);
const source = '# retained\nshow_intro = false\n[projects."/other"]\nauto_delete_session_days = 30 # retained sibling\n[mcp.servers.work]\nurl = "https://example.test/mcp"\n[mcp.servers.other]\ncommand = "keep" # keep\n[mcp.projects."/a".servers.work]\nenabled = false\n[mcp.projects."/b".servers.work]\nenabled = true\n[mcp.projects."/c".servers.work]\ncommand = "local"\n';

describe("scoped MCP mutations", () => {
  test("removes globals and dependent overrides atomically while retaining full definitions, unrelated bytes and credentials", async () => {
    const root = temporaryDirectory("mcp-mutation-");
    const file = join(root, "flywheel.toml");
    writeFileSync(file, source);
    const store = createMcpCredentialStore(root);
    await store.save("work", "https://example.test/mcp", { tokens: { accessToken: Redacted.make("fixture"), tokenType: "Bearer" } });
    const credentialBytes = readFileSync(join(root, "mcp-credentials.json"));
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    let publications = 0;
    const stop = owner.subscribeAll(() => { publications++; });
    try {
      const expected = mcpExpectedToken(currentMcpConfig(owner), "/a", "work");
      const result = await removeMcpServer(owner, { projectRoot: "/a", server: "work", scope: "global", expected }, { userDataRoot: dirname(file) });
      expect(result.ok).toBe(true);
      expect(publications).toBe(1);
      const reopened = await createRuntimeConfigOwner({ configPath: file, watch: false });
      try {
        const config = currentMcpConfig(reopened);
        expect(config.servers.work).toBeUndefined();
        expect(config.projects["/a"]?.servers.work).toBeUndefined();
        expect(config.projects["/b"]?.servers.work).toBeUndefined();
        expect(config.projects["/c"]?.servers.work).toMatchObject({ command: "local" });
        expect(readFileSync(file, "utf8")).toContain('command = "keep" # keep');
        expect(readFileSync(file, "utf8")).toContain('auto_delete_session_days = 30 # retained sibling');
        expect(readFileSync(join(root, "mcp-credentials.json"))).toEqual(credentialBytes);
        expect(createMcpCredentialStore(root).get("work", "https://example.test/mcp")).toBeDefined();
      } finally { await reopened.dispose(); }
    } finally { await stop(); await owner.dispose(); }
  });

  test("authors only project state, preserves siblings, restores fallback and refuses stale selected edits", async () => {
    const root = temporaryDirectory("mcp-mutation-");
    const file = join(root, "flywheel.toml");
    writeFileSync(file, source);
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    const token = () => mcpExpectedToken(currentMcpConfig(owner), "/c", "work");
    try {
      expect((await setMcpEnabled(owner, { projectRoot: "/c", server: "work", scope: "project", enabled: false, expected: token() })).ok).toBe(true);
      expect(resolveMcpConfig(currentMcpConfig(owner), "/b").servers.work?.enabled).toBe(true);
      expect((await removeMcpServer(owner, { projectRoot: "/c", server: "work", scope: "project", expected: token() }, { userDataRoot: root })).ok).toBe(true);
      expect(resolveMcpConfig(currentMcpConfig(owner), "/c").servers.work).toMatchObject({ url: "https://example.test/mcp" });
      const stale = token();
      writeFileSync(file, readFileSync(file, "utf8").replace('https://example.test/mcp', 'https://changed.test/mcp'));
      const admitted = readFileSync(file);
      expect(await removeMcpServer(owner, { projectRoot: "/c", server: "work", scope: "global", expected: stale }, { userDataRoot: dirname(file) })).toMatchObject({ ok: false, kind: "stale" });
      expect(readFileSync(file)).toEqual(admitted);
    } finally { await owner.dispose(); }
  });

  test("stores a client choice only when it differs from the server's default client", async () => {
    const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
    writeFileSync(file, '[mcp.servers.slack]\nurl = "https://mcp.slack.com/mcp"\n');
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    const set = (client: "flywheel" | "claude") => setMcpClient(owner, { projectRoot: "/a", server: "slack", scope: "global", client, expected: mcpExpectedToken(currentMcpConfig(owner), "/a", "slack") }, {});
    try {
      expect((await set("flywheel")).ok).toBe(true);
      expect(currentMcpConfig(owner).servers.slack).toMatchObject({ client: "flywheel" });
      expect((await set("claude")).ok).toBe(true);
      expect(currentMcpConfig(owner).servers.slack?.client).toBeUndefined();
      expect(readFileSync(file, "utf8")).not.toContain("client");
    } finally { await owner.dispose(); }
  });

  test("describes a server outside its definition in either scope, removes an empty text, and refuses an unknown server", async () => {
    const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
    writeFileSync(file, source);
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    const describeIn = (projectRoot: string, scope: "global" | "project", description: string, server = "work") => setMcpDescription(owner, { projectRoot, server, scope, description, expected: mcpExpectedToken(currentMcpConfig(owner), projectRoot, server) });
    const texts = () => ["/a", "/b", "/c"].map((root) => resolveMcpConfig(currentMcpConfig(owner), root).metadata.work?.description);
    try {
      const definitions = currentMcpConfig(owner).servers;
      const stale = mcpExpectedToken(currentMcpConfig(owner), "/a", "work");
      expect((await describeIn("/a", "global", 'Orders "and" refunds')).ok).toBe(true);
      expect(await removeMcpServer(owner, { projectRoot: "/a", server: "work", scope: "global", expected: stale }, { userDataRoot: dirname(file) })).toMatchObject({ ok: false, kind: "stale" });
      expect((await describeIn("/b", "project", "Orders here")).ok).toBe(true);
      expect((await describeIn("/c", "project", "Local orders")).ok).toBe(true);
      expect(texts()).toEqual(['Orders "and" refunds', "Orders here", "Local orders"]);
      expect(currentMcpConfig(owner).servers).toEqual(definitions);
      const reopened = await createRuntimeConfigOwner({ configPath: file, watch: false });
      try { expect(currentMcpConfig(reopened)).toEqual(currentMcpConfig(owner)); } finally { await reopened.dispose(); }
      expect((await describeIn("/a", "global", "Nothing", "missing")).ok).toBe(false);
      expect((await describeIn("/a", "project", "Nothing", "missing")).ok).toBe(false);
      expect((await describeIn("/a", "global", "  ")).ok).toBe(true);
      expect((await describeIn("/b", "project", "")).ok).toBe(true);
      expect((await describeIn("/c", "project", "")).ok).toBe(true);
      expect(readFileSync(file, "utf8")).toBe(source);
    } finally { await owner.dispose(); }
  });

  test("removing a server removes its text in that scope and in each project that only used the global definition", async () => {
    const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
    writeFileSync(file, `${source}[mcp.descriptions]\nwork = "Global"\nother = "Kept"\n[mcp.projects."/b".descriptions]\nwork = "Override"\n[mcp.projects."/c".descriptions]\nwork = "Local"\n[mcp.projects."/d".descriptions]\nwork = "Here"\n`);
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    const remove = (scope: "global" | "project") => removeMcpServer(owner, { projectRoot: "/c", server: "work", scope, expected: mcpExpectedToken(currentMcpConfig(owner), "/c", "work") }, { userDataRoot: dirname(file) });
    const texts = () => [currentMcpConfig(owner).descriptions, ...["/b", "/c", "/d"].map((root) => currentMcpConfig(owner).projects[root]?.descriptions ?? {})];
    try {
      expect((await remove("global")).ok).toBe(true);
      expect(texts()).toEqual([{ other: "Kept" }, {}, { work: "Local" }, {}]);
      expect((await remove("project")).ok).toBe(true);
      expect(texts()).toEqual([{ other: "Kept" }, {}, {}, {}]);
      expect(owner.snapshot().warnings.filter((warning) => warning.includes("descriptions"))).toEqual([]);
    } finally { await owner.dispose(); }
  });

  test("adds local shadows and imports all-or-nothing through inline, dotted and table sources", async () => {
    for (const initial of ['mcp = {servers = {work = {command = "global"}}}\n', 'mcp.servers.work.command = "global"\n', '[mcp.servers.work]\ncommand = "global"\n']) {
      const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
      writeFileSync(file, initial);
      const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
      try {
        const server = { command: "local", args: [], env: {}, enabled: true };
        expect((await addMcpServers(owner, [{ projectRoot: "/a", scope: "project", servers: { work: server } }])).ok).toBe(true);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/a").servers.work?.command).toBe("local");
        expect(resolveMcpConfig(currentMcpConfig(owner), "/b").servers.work?.command).toBe("global");
        const before = readFileSync(file);
        expect(await addMcpServers(owner, [{ projectRoot: "/a", scope: "project", servers: { new: server } }, { projectRoot: "/a", scope: "project", servers: { work: server } }])).toMatchObject({ ok: false, kind: "stale" });
        expect(readFileSync(file)).toEqual(before);
        expect((await setMcpEnabled(owner, { projectRoot: "/b", server: "work", scope: "project", enabled: false, expected: mcpExpectedToken(currentMcpConfig(owner), "/b", "work") })).ok).toBe(true);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/b").servers.work?.enabled).toBe(false);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/a").servers.work?.enabled).toBe(true);
        expect((await setMcpEnabled(owner, { projectRoot: "/a", server: "work", scope: "global", enabled: false, expected: mcpExpectedToken(currentMcpConfig(owner), "/a", "work") })).ok).toBe(true);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/a").servers.work?.enabled).toBe(true);
        expect((await removeMcpServer(owner, { projectRoot: "/b", server: "work", scope: "project", expected: mcpExpectedToken(currentMcpConfig(owner), "/b", "work") }, { userDataRoot: dirname(file) })).ok).toBe(true);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/b").metadata.work?.enabledScope).toBe("global");
        expect((await removeMcpServer(owner, { projectRoot: "/a", server: "work", scope: "global", expected: mcpExpectedToken(currentMcpConfig(owner), "/a", "work") }, { userDataRoot: dirname(file) })).ok).toBe(true);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/a").servers.work?.command).toBe("local");
        expect(resolveMcpConfig(currentMcpConfig(owner), "/b").servers.work).toBeUndefined();
      } finally { await owner.dispose(); }
    }
  });

  test("edits a project with its own settings file in that file, and additions for another project stay in the account's file", async () => {
    const userDataRoot = join(temporaryDirectory("mcp-mutation-"), ".flywheel");
    const settingsDir = projectEntryDir(userDataRoot, "a-1");
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    const [file, own] = [join(userDataRoot, "flywheel.toml"), projectSettingsFile(settingsDir)];
    writeFileSync(file, source);
    const open = () => createRuntimeConfigOwner({ userDataRoot, project: { projectRoot: "/a", settingsDir }, env: {}, watch: false });
    const owner = await open();
    const stated = () => Bun.TOML.parse(readFileSync(own, "utf8"));
    const request = (scope: "global" | "project", server: string) => ({ projectRoot: "/a", server, scope, expected: mcpExpectedToken(currentMcpConfig(owner), "/a", server) });
    const server = { command: "local", args: [], env: {}, enabled: true };
    try {
      // The leftover table of /a in the account's file has no effect.
      expect(resolveMcpConfig(currentMcpConfig(owner), "/a").servers.work?.enabled).toBe(true);
      expect((await setMcpEnabled(owner, { ...request("project", "work"), enabled: false })).ok).toBe(true);
      expect((await setMcpDescription(owner, { ...request("project", "work"), description: "Orders" })).ok).toBe(true);
      expect((await setMcpEnabled(owner, { ...request("project", "docs"), connector: true, expected: mcpExpectedToken(currentMcpConfig(owner), "/a", "docs", "connectors"), enabled: false })).ok).toBe(true);
      expect(stated()).toEqual({ mcp: { servers: { work: { enabled: false } }, descriptions: { work: "Orders" }, connectors: { docs: { enabled: false } } } });
      expect(readFileSync(file, "utf8")).toBe(source);

      expect((await addMcpServers(owner, [{ projectRoot: "/a", scope: "project", servers: { tool: server } }, { projectRoot: "/d", scope: "project", servers: { tool: server } }, { projectRoot: "/a", scope: "global", servers: { shared: server } }])).ok).toBe(true);
      expect(stated()).toMatchObject({ mcp: { servers: { tool: { command: "local" } } } });
      expect(Bun.TOML.parse(readFileSync(file, "utf8"))).toMatchObject({ mcp: { servers: { shared: { command: "local" } }, projects: { "/d": { servers: { tool: { command: "local" } } } } } });
      const files = [file, own].map((path) => readFileSync(path, "utf8"));
      expect(await addMcpServers(owner, [{ projectRoot: "/a", scope: "project", servers: { fresh: server } }, { projectRoot: "/a", scope: "global", servers: { shared: server } }])).toMatchObject({ ok: false, kind: "stale" });
      expect([file, own].map((path) => readFileSync(path, "utf8"))).toEqual(files);

      expect((await removeMcpServer(owner, request("project", "tool"), { userDataRoot })).ok).toBe(true);
      expect(stated()).toEqual({ mcp: { servers: { work: { enabled: false } }, descriptions: { work: "Orders" }, connectors: { docs: { enabled: false } } } });
    } finally { await owner.dispose(); }
  });

  /** An account in which each named project has a settings file of its own with the given text. */
  const accountOf = (settings: { readonly [project: string]: string }) => {
    const parent = realpathSync(temporaryDirectory("mcp-mutation-"));
    const userDataRoot = join(parent, ".flywheel");
    const projects = Object.fromEntries(Object.entries(settings).map(([name, text]) => {
      const projectRoot = join(parent, name);
      mkdirSync(projectRoot);
      const settingsDir = projectEntryDir(userDataRoot, openProject(userDataRoot, projectRoot).id);
      writeFileSync(projectSettingsFile(settingsDir), text);
      return [name, { projectRoot, settingsDir, file: projectSettingsFile(settingsDir) }];
    }));
    const file = join(userDataRoot, "flywheel.toml");
    writeFileSync(file, source);
    return { file, projects, open: (name: string) => createRuntimeConfigOwner({ userDataRoot, project: projects[name]!, env: {}, watch: false }),
      remove: (owner: Awaited<ReturnType<typeof createRuntimeConfigOwner>>, expected?: string) => {
        const { projectRoot } = owner.project!;
        return removeMcpServer(owner, { projectRoot, server: "work", scope: "global", expected: expected ?? mcpExpectedToken(currentMcpConfig(owner), projectRoot, "work") }, { userDataRoot });
      } };
  };
  const OVERRIDE = 'auth_profile = "own" # kept\n[mcp.servers.work]\nenabled = false\n[mcp.descriptions]\nwork = "Orders"\n';

  test("removing a global server removes what depends on it from each project's own settings file, so a later server of that name is on everywhere", async () => {
    const definition = '[mcp.servers.work]\ncommand = "local"\n[mcp.descriptions]\nwork = "Local"\n';
    const unrelated = 'mcp = { servers = { other = { enabled = false } } } # as written\n';
    const account = accountOf({ current: OVERRIDE, another: OVERRIDE, defines: definition, unrelated });
    const owner = await account.open("current");
    let publications = 0;
    const stop = owner.subscribeAll(() => { publications++; });
    const text = (name: string) => readFileSync(account.projects[name]!.file, "utf8");
    try {
      expect((await account.remove(owner)).ok).toBe(true);
      expect(publications).toBe(1);
      for (const name of ["current", "another"]) {
        expect(text(name)).toContain('auth_profile = "own" # kept');
        expect(text(name)).not.toContain("work");
      }
      expect(text("defines")).toBe(definition);
      expect(text("unrelated")).toBe(unrelated);
      expect(readFileSync(account.file, "utf8")).not.toContain('"/b"');

      expect((await addMcpServers(owner, [{ projectRoot: "/unused", scope: "global", servers: { work: { command: "new", args: [], env: {}, enabled: true } } }])).ok).toBe(true);
      const resolved = await Promise.all(Object.keys(account.projects).map(async (name) => {
        const reopened = await account.open(name);
        try { return resolveMcpConfig(currentMcpConfig(reopened), reopened.project!.projectRoot).servers.work; } finally { await reopened.dispose(); }
      }));
      expect(resolved).toMatchObject([{ command: "new", enabled: true }, { command: "new", enabled: true }, { command: "local" }, { command: "new", enabled: true }]);
    } finally { await stop(); await owner.dispose(); }
  });

  test("a stale review or a faulty settings file of another project refuses a global removal and changes no file", async () => {
    const account = accountOf({ current: OVERRIDE, another: OVERRIDE });
    const owner = await account.open("current");
    const files = [account.file, ...Object.values(account.projects).map(({ file }) => file)];
    const texts = () => files.map((file) => readFileSync(file, "utf8"));
    try {
      const reviewed = mcpExpectedToken(currentMcpConfig(owner), owner.project!.projectRoot, "work");
      writeFileSync(account.file, source.replace("https://example.test/mcp", "https://changed.test/mcp"));
      const changed = texts();
      expect(await account.remove(owner, reviewed)).toMatchObject({ ok: false, kind: "stale" });
      expect(texts()).toEqual(changed);

      await owner.refresh();
      writeFileSync(account.projects.another!.file, "private_marker = = 1\n");
      const faulty = texts();
      const refused = await account.remove(owner);
      expect(refused).toMatchObject({ ok: false, kind: "parse-or-decode-failed" });
      expect(mcpMutationMessage(refused)).toContain(account.projects.another!.file);
      expect(mcpMutationMessage(refused)).not.toContain("private_marker");
      expect(texts()).toEqual(faulty);
    } finally { await owner.dispose(); }
  });

  test("refuses malformed current bytes without exposing source content or publishing a candidate", async () => {
    const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
    writeFileSync(file, source);
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    let publications = 0;
    const stop = owner.subscribeAll(() => { publications++; });
    try {
      const expected = mcpExpectedToken(currentMcpConfig(owner), "/a", "work");
      const invalid = 'mcp = { private_auth_marker = [ }';
      writeFileSync(file, invalid);
      const result = await removeMcpServer(owner, { projectRoot: "/a", server: "work", scope: "global", expected }, { userDataRoot: dirname(file) });
      expect(result).toMatchObject({ ok: false, kind: "parse-or-decode-failed" });
      expect(mcpMutationMessage(result)).not.toContain("private_auth_marker");
      expect(readFileSync(file, "utf8")).toBe(invalid);
      expect(publications).toBe(0);
    } finally { await stop(); await owner.dispose(); }
  });

  test("adds and mutates authored dictionary names without admitting inherited definitions", async () => {
    for (const name of ["__proto__", "toString", "constructor"]) {
      const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
      writeFileSync(file, "# retained\n");
      const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
      const token = (projectRoot = name) => mcpExpectedToken(currentMcpConfig(owner), projectRoot, name);
      const request = (scope: "global" | "project", projectRoot = name) => ({ projectRoot, server: name, scope, expected: token(projectRoot) });
      const server = { command: "local", args: [], env: {}, enabled: true };
      try {
        const empty = Schema.decodeUnknownSync(McpConfigSchema)({});
        expect(token()).toBe(mcpExpectedToken(empty, "/missing", "missing"));
        const before = readFileSync(file);
        for (const scope of ["global", "project"] as const) {
          expect((await setMcpEnabled(owner, { ...request(scope), enabled: false })).ok).toBe(false);
          expect((await removeMcpServer(owner, request(scope), { userDataRoot: dirname(file) })).ok).toBe(false);
        }
        expect(readFileSync(file)).toEqual(before);
        expect((await addMcpServers(owner, [{ projectRoot: name, scope: "global", servers: Object.fromEntries([[name, server]]) }])).ok).toBe(true);
        expect((await setMcpEnabled(owner, { ...request("project"), enabled: false })).ok).toBe(true);
        expect(resolveMcpConfig(currentMcpConfig(owner), name).servers[name]).toMatchObject({ command: "local", enabled: false });
        expect((await addMcpServers(owner, [{ projectRoot: "/full", scope: "project", servers: Object.fromEntries([[name, server]]) }])).ok).toBe(true);
        expect((await addMcpServers(owner, [{ projectRoot: "/full", scope: "project", servers: Object.fromEntries([[name, server]]) }])).ok).toBe(false);
        expect((await removeMcpServer(owner, request("global"), { userDataRoot: dirname(file) })).ok).toBe(true);
        expect(Object.hasOwn(currentMcpConfig(owner).projects[name]?.servers ?? {}, name)).toBe(false);
        expect(resolveMcpConfig(currentMcpConfig(owner), "/full").servers[name]).toMatchObject({ command: "local" });
        expect((await setMcpEnabled(owner, { ...request("project", "/full"), enabled: false })).ok).toBe(true);
        expect((await removeMcpServer(owner, request("project", "/full"), { userDataRoot: dirname(file) })).ok).toBe(true);
        expect(Object.keys(resolveMcpConfig(currentMcpConfig(owner), "/full").servers)).toEqual([]);
        expect(readFileSync(file, "utf8")).toContain("# retained");
      } finally { await owner.dispose(); }
    }
  });

  test("reports a saved application failure without disclosing subscriber details or claiming rollback", async () => {
    const file = join(temporaryDirectory("mcp-mutation-"), "flywheel.toml");
    writeFileSync(file, source);
    const owner = await createRuntimeConfigOwner({ configPath: file, watch: false });
    const stop = owner.subscribe(mcpConfigSection, () => { throw new Error("private_connection_detail"); });
    try {
      const result = await setMcpEnabled(owner, { projectRoot: "/a", server: "work", scope: "project", enabled: true, expected: mcpExpectedToken(currentMcpConfig(owner), "/a", "work") });
      expect(result).toMatchObject({ ok: true, subscriberOutcome: { kind: "committed-but-degraded" } });
      expect(resolveMcpConfig(currentMcpConfig(owner), "/a").servers.work?.enabled).toBe(true);
      expect(mcpMutationMessage(result)).toContain("were saved");
      expect(mcpMutationMessage(result)).toContain("could not fully update");
      expect(mcpMutationMessage(result)).not.toContain("private_connection_detail");
    } finally { await stop(); await owner.dispose(); }
  });

  test("normalizes record key order but retains argument order and fallback state in expectations", () => {
    const config = (env: EnvironmentValues, args: string[] = ["a", "b"]) => Schema.decodeUnknownSync(McpConfigSchema)({ servers: { work: { command: "bun", args, env } } });
    const first = config({ "é": "one", "é": "two", "😀": "three", "\ue000": "four" });
    const second = config({ "\ue000": "four", "😀": "three", "é": "two", "é": "one" });
    expect(mcpExpectedToken(first, "/a", "work")).toBe(mcpExpectedToken(second, "/a", "work"));
    expect(mcpExpectedToken(first, "/a", "work")).not.toBe(mcpExpectedToken(config({ "é": "one", "é": "two", "😀": "three", "\ue000": "four" }, ["b", "a"]), "/a", "work"));
    expect(mcpExpectedToken({ ...first, projects: { "/a": { servers: { work: { enabled: true } } } } }, "/a", "work")).not.toBe(mcpExpectedToken(first, "/a", "work"));
    expect(mcpExpectedToken({ ...first, servers: { ...first.servers, unrelated: second.servers.work! } }, "/a", "work")).toBe(mcpExpectedToken(first, "/a", "work"));
  });
});
