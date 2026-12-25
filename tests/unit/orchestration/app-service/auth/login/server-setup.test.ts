import { describe, expect, it } from "bun:test";
import { Redacted } from "effect";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { unsetVariableReason } from "../../../../../../src/infra/providers/auth/resolve-key.js";
import type { CatalogDiscovery } from "../../../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js";
import type { EndpointRouteAnswer } from "../../../../../../src/orchestration/agent-runtime/llm/custom-provider-modules.js";
import { createServerSetup, type ServerCredential } from "../../../../../../src/orchestration/app-service/auth/login/server-setup.js";
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

/** An authored file whose every byte outside the provider tables must survive an add and a remove. */
const AUTHORED = '# my settings\ntheme = "dark"   # keep this comment\n\n[custom_providers.groq]\nbase_url = "https://api.groq.com/openai/v1"\nmodels = ["llama"]\n';

const rows = (...ids: string[]): CatalogDiscovery => ({ kind: "rows", rows: ids.map((id) => ({ id, object: "model" })) });
const refused: CatalogDiscovery = { kind: "failed", reason: "transport" };
/** What each base URL's model list answers. */
const answer = (byBaseUrl: { readonly [baseUrl: string]: CatalogDiscovery }): ReadonlyMap<string, CatalogDiscovery> => new Map(Object.entries(byBaseUrl));

const KEY = "sk-right";
const credential = (key: string): ServerCredential => ({ apiKey: Redacted.make(key), profileId: "work" });

interface FixtureOptions {
  /** What each route of the server answers to an empty request. Absent, the server has the Chat Completions route. */
  readonly routes?: { readonly "chat-completions"?: EndpointRouteAnswer; readonly responses?: EndpointRouteAnswer };
  /** The server lists its models only with `KEY`. */
  readonly locked?: true;
  /** Why the login stores no key. */
  readonly storeFailure?: string;
}

/** A setup over a real config file and a fake network: `answers` maps a base URL to what its model list returns,
 *  and any other base URL refuses the connection. */
async function fixture(source: string | Buffer, answers: ReadonlyMap<string, CatalogDiscovery> = new Map(), options: FixtureOptions = {}) {
  const root = temporaryDirectory("server-setup-");
  mkdirSync(join(root, ".flywheel"));
  const configPath = join(root, ".flywheel", "flywheel.toml");
  writeFileSync(configPath, source);
  const owner = await createRuntimeConfigOwner({ configPath, env: {}, watch: false });
  const probed: string[] = [];
  const routed: string[] = [];
  const profile = (displayName: string) => ({ displayName, directory: join(root, "auth", displayName) });
  const profiles = [profile("Personal"), profile("Work")];
  for (const { directory } of profiles) mkdirSync(directory, { recursive: true });
  const saveKeys = (displayName: string, text: string) => writeFileSync(join(profile(displayName).directory, "auth.json"), text);
  const stored: { readonly providerId: string; readonly key: string; readonly profileId: string | undefined; readonly file: string }[] = [];
  const setup = createServerSetup({
    config: owner,
    listModels: async (baseUrl, signal, headers) => {
      probed.push(baseUrl);
      if (signal.aborted) throw signal.reason;
      const answered = answers.get(baseUrl) ?? refused;
      return options.locked === true && answered.kind === "rows" && headers?.Authorization !== `Bearer ${KEY}` ? { kind: "auth-invalid", status: 401 } : answered;
    },
    probeRoute: async (_baseUrl, api, _signal, headers) => {
      routed.push(`${api} ${headers?.Authorization ?? "without a key"}`);
      return options.routes?.[api] ?? (api === "chat-completions" ? "present" : "missing");
    },
    // The login shell knows a variable that the person set just now only when it is asked again.
    resolveKey: async (key, asked) => key === "!fails" || key === "$UNSET_KEY" || (key === "$CORP_KEY" && asked?.again !== true) ? undefined : Redacted.make(key === "!helper" || key === "$CORP_KEY" ? KEY : key),
    saveKey: async (providerId, { apiKey, profileId }) => {
      if (options.storeFailure !== undefined) return options.storeFailure;
      stored.push({ providerId, key: Redacted.value(apiKey), profileId, file: readFileSync(configPath, "utf8") });
      saveKeys("Work", JSON.stringify({ [providerId]: { type: "api_key", key: Redacted.value(apiKey) } }));
      return undefined;
    },
    profiles: () => profiles,
  });
  return { setup, owner, probed, routed, stored, saveKeys, file: () => readFileSync(configPath, "utf8"), bytes: () => readFileSync(configPath), [Symbol.asyncDispose]: () => owner.dispose() };
}

describe("server setup", () => {
  it("adds a bare address at /v1, restores the file on removal and refuses an unknown id", async () => {
    const authored = `${AUTHORED}\n[local_providers.vllm]\nbase_url = "http://gpu:8000/v1"\n`;
    await using test = await fixture(authored, answer({ "http://localhost:11434/v1": rows("inkling-2-mini:latest", "qwen3:8b") }));
    const result = await test.setup.add("  localhost:11434  ");
    expect(result).toEqual({ ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest", "qwen3:8b"] });
    expect(test.file()).toBe(`${authored}\n[local_providers.ollama]\nbase_url = "http://localhost:11434/v1"\n`);
    expect(test.owner.snapshot().config.local_providers).toEqual({ vllm: { base_url: "http://gpu:8000/v1" }, ollama: { base_url: "http://localhost:11434/v1" } });

    expect(await test.setup.remove("ollama")).toEqual({ ok: true });
    expect(test.file()).toBe(authored);
    expect(await test.setup.remove("vllm")).toEqual({ ok: true });
    expect(test.file()).toBe(AUTHORED);
    expect(test.owner.snapshot().config.local_providers).toEqual({});

    expect(await test.setup.remove("ollama")).toEqual({ ok: false, error: "flywheel.toml has no server \"ollama\"." });
    expect(await test.setup.remove("groq", "local_providers")).toEqual({ ok: false, error: "flywheel.toml has no server \"groq\"." });
    expect(test.file()).toBe(AUTHORED);
  });

  it("uses the address itself when only it answers, and keeps an explicit path", async () => {
    await using test = await fixture("", answer({ "http://10.0.0.5:9000/v1": { kind: "failed", reason: "http" }, "http://10.0.0.5:9000": rows("m"), "https://gpu.lan:8443/openai/v1": rows() }));
    expect(await test.setup.add("http://10.0.0.5:9000/")).toMatchObject({ ok: true, id: "local", baseUrl: "http://10.0.0.5:9000" });
    expect(await test.setup.add("https://gpu.lan:8443/openai/v1/")).toMatchObject({ ok: true, id: "gpu", baseUrl: "https://gpu.lan:8443/openai/v1", models: [] });
    expect(test.probed).toEqual(["http://10.0.0.5:9000/v1", "http://10.0.0.5:9000", "https://gpu.lan:8443/openai/v1"]);
    expect(test.file()).toBe('[local_providers.local]\nbase_url = "http://10.0.0.5:9000"\n\n[local_providers.gpu]\nbase_url = "https://gpu.lan:8443/openai/v1"\n');
  });

  it.each([
    ["1234", "lmstudio"],
    ["8080", "llamacpp"],
    ["8000", "vllm"],
  ])("names a server on port %s %s", async (port, id) => {
    await using test = await fixture("", answer({ [`http://127.0.0.1:${port}/v1`]: rows("m") }));
    expect(await test.setup.add(`127.0.0.1:${port}`)).toMatchObject({ ok: true, id });
  });

  it("adds a suffix to a port id that an entry already uses", async () => {
    await using test = await fixture('[local_providers.ollama]\nbase_url = "http://box:11434/v1"\n\n[custom_providers.ollama-2]\nbase_url = "https://proxy/v1"\nmodels = ["m"]\n', answer({ "http://localhost:11434/v1": rows("m") }));
    expect(await test.setup.add("localhost:11434")).toMatchObject({ ok: true, id: "ollama-3" });
  });

  it("takes an explicit id, and refuses one that is invalid, built in, or taken without writing", async () => {
    await using test = await fixture(AUTHORED, answer({ "http://localhost:11434/v1": rows("m") }));
    expect(await test.setup.add("localhost:11434", "Bad Id")).toEqual({ ok: false, error: expect.stringContaining("\"Bad Id\" cannot be used: provider ids must be lowercase") });
    expect(test.probed).toEqual([]);
    expect(await test.setup.add("localhost:11434", "openai_api")).toEqual({ ok: false, error: "\"openai_api\" is the id of a built-in provider. Choose another id." });
    expect(await test.setup.add("localhost:11434", "groq")).toEqual({ ok: false, error: "[custom_providers.groq] already exists in flywheel.toml. Choose another id." });
    expect(test.file()).toBe(AUTHORED);
    expect(await test.setup.add("localhost:11434", "home")).toMatchObject({ ok: true, id: "home" });
  });

  it("refuses an address that an entry already serves and names that entry", async () => {
    await using test = await fixture('[local_providers.box]\nbase_url = "http://LocalHost:11434/v1/"\n', answer({ "http://localhost:11434/v1": rows("m") }));
    const before = test.file();
    expect(await test.setup.add("http://localhost:11434")).toEqual({ ok: false, error: "http://localhost:11434/v1 is already configured as [local_providers.box]." });
    expect(test.file()).toBe(before);
  });

  it.each<[string, ReadonlyMap<string, CatalogDiscovery>, string, readonly string[]]>([
    ["localhost:11434", answer({}), "Could not connect to http://localhost:11434/v1/models. Check that the server is running and the address is right.", ["http://localhost:11434/v1", "http://localhost:11434"]],
    ["localhost:3000", answer({ "http://localhost:3000/v1": { kind: "failed", reason: "http", status: 404 }, "http://localhost:3000": { kind: "failed", reason: "malformed" } }), "http://localhost:3000/v1/models answered HTTP 404.", ["http://localhost:3000/v1", "http://localhost:3000"]],
    ["localhost:3001", answer({ "http://localhost:3001/v1": { kind: "auth-invalid", status: 401 }, "http://localhost:3001": { kind: "failed", reason: "http", status: 404 } }), "http://localhost:3001/v1 needs an API key (HTTP 401).", ["http://localhost:3001/v1", "http://localhost:3001"]],
    ["localhost:3002", answer({ "http://localhost:3002/v1": rows("bad\u001b[31m"), "http://localhost:3002": { kind: "failed", reason: "http", status: 404 } }), "http://localhost:3002/v1/models returned a model list that Flywheel cannot use, such as an id with control characters or one that is too long.", ["http://localhost:3002/v1", "http://localhost:3002"]],
    ["localhost:5000/api", answer({ "http://localhost:5000/api": { kind: "failed", reason: "http", status: 500 } }), "http://localhost:5000/api/models answered HTTP 500.", ["http://localhost:5000/api"]],
  ])("writes nothing and says why when %s does not list models", async (address, answers, error, probed) => {
    await using test = await fixture(AUTHORED, answers);
    expect(await test.setup.add(address)).toMatchObject({ ok: false, error });
    expect(test.probed).toEqual([...probed]);
    expect(test.file()).toBe(AUTHORED);
  });

  it.each([
    ["   ", "Enter the address of the server, such as http://localhost:11434."],
    ["ftp://localhost:21", "Only http and https addresses are supported."],
    ["http://", "\"http://\" is not a valid address."],
  ])("refuses the address %p before it asks the network", async (address, error) => {
    await using test = await fixture(AUTHORED);
    expect(await test.setup.add(address)).toEqual({ ok: false, error });
    expect(test.probed).toEqual([]);
  });

  it("removes a table between others and keeps every byte outside it", async () => {
    await using test = await fixture('a = 1\n\n[local_providers.one]\nbase_url = "http://one/v1"\ncontext_limit = 8192\n\n[local_providers.two]\nbase_url = "http://two/v1"\n');
    expect(await test.setup.remove("one")).toEqual({ ok: true });
    expect(test.file()).toBe('a = 1\n\n\n[local_providers.two]\nbase_url = "http://two/v1"\n');
  });

  it.each([
    ["a file without a final newline", 'theme = "dark"'],
    ["a file with Windows line endings", '# settings\r\ntheme = "dark"\r\n'],
    ["an inline local_providers table", 'theme = "dark"\nlocal_providers = { box = { base_url = "http://box:1/v1" } }\n'],
    ["an empty inline local_providers table", 'local_providers = {}\n'],
    ["a file that starts with a byte order mark", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('theme = "dark"\n')])],
  ])("adds to and removes from %s, then restores it byte for byte", async (_name, source) => {
    await using test = await fixture(source, answer({ "http://localhost:11434/v1": rows("m") }));
    const before = test.bytes();
    expect(await test.setup.add("localhost:11434")).toMatchObject({ ok: true, id: "ollama" });
    expect(test.owner.snapshot().config.local_providers.ollama).toEqual({ base_url: "http://localhost:11434/v1" });
    expect(test.bytes().subarray(0, 3).equals(before.subarray(0, 3))).toBe(true);
    expect(await test.setup.remove("ollama")).toEqual({ ok: true });
    expect(test.bytes().equals(before)).toBe(true);
  });

  it("names the entry that already serves an explicit address without asking the stopped server", async () => {
    await using test = await fixture('[local_providers.box]\nbase_url = "http://localhost:4000/v1"\n');
    expect(await test.setup.add("localhost:4000/v1")).toEqual({ ok: false, error: "http://localhost:4000/v1 is already configured as [local_providers.box]." });
    expect(test.probed).toEqual([]);
  });

  it("asks for no key when an entry already names the server that wants one", async () => {
    const authored = `${AUTHORED}\n[custom_providers.corp]\nbase_url = "https://llm.corp.example/v1"\n`;
    await using test = await fixture(authored, answer({ "https://llm.corp.example/v1": rows("m") }), { locked: true });
    expect(await test.setup.add("https://llm.corp.example")).toEqual({ ok: false, error: "https://llm.corp.example/v1 is already configured as [custom_providers.corp]." });
    expect(test.file()).toBe(authored);
  });

  it("asks for a key after a 401, refuses a wrong one without saving, and saves the entry before the right key", async () => {
    await using test = await fixture(AUTHORED, answer({ "https://llm.corp.example/v1": rows("corp-alias") }), { locked: true });
    expect(await test.setup.add("https://llm.corp.example")).toEqual({ ok: false, needsKey: true, error: "https://llm.corp.example/v1 needs an API key (HTTP 401)." });
    expect(await test.setup.add("https://llm.corp.example", undefined, credential("sk-wrong"))).toEqual({ ok: false, needsKey: true, error: "https://llm.corp.example/v1 refused this API key (HTTP 401)." });
    expect(test.file()).toBe(AUTHORED);
    expect(test.stored).toEqual([]);
    expect(test.routed).toEqual([]);

    expect(await test.setup.add("https://llm.corp.example", undefined, credential(` ${KEY} `))).toEqual({ ok: true, id: "corp", baseUrl: "https://llm.corp.example/v1", models: ["corp-alias"] });
    const added = `${AUTHORED}\n[custom_providers.corp]\nbase_url = "https://llm.corp.example/v1"\n`;
    expect(test.file()).toBe(added);
    // The key probes the server and goes to the login, and the file never holds it.
    expect(test.routed).toEqual([`chat-completions Bearer ${KEY}`]);
    expect(test.stored).toEqual([{ providerId: "corp", key: ` ${KEY} `, profileId: "work", file: added }]);
    expect(test.file()).not.toContain(KEY);
  });

  it("asks for a key when a server lists its models to anyone but refuses a request", async () => {
    await using test = await fixture(AUTHORED, answer({ "https://llm.corp.example/v1": rows("m") }), { routes: { "chat-completions": "unauthorized" } });
    expect(await test.setup.add("https://llm.corp.example")).toEqual({ ok: false, needsKey: true, error: "https://llm.corp.example/v1 needs an API key (HTTP 401)." });
    expect(test.file()).toBe(AUTHORED);
  });

  it.each([
    ["", "Enter the API key of the server."],
    ["!fails", "The command did not give an API key."],
    ["$UNSET_KEY", unsetVariableReason("UNSET_KEY")],
    ["sk-two lines", "This API key holds a space or another character that no API key has."],
  ])("refuses the key %p before it asks the network", async (key, error) => {
    await using test = await fixture(AUTHORED, answer({ "https://llm.corp.example/v1": rows("m") }));
    expect(await test.setup.add("https://llm.corp.example/v1", undefined, credential(key))).toEqual({ ok: false, needsKey: true, error });
    expect(test.probed).toEqual([]);
    expect(test.file()).toBe(AUTHORED);
  });

  it.each(["!helper", "$CORP_KEY"])("asks the server with the key that %p gives, and stores what the person entered", async (entered) => {
    await using test = await fixture("", answer({ "https://llm.corp.example/v1": rows("m") }), { locked: true });
    expect(await test.setup.add("https://llm.corp.example", undefined, credential(entered))).toMatchObject({ ok: true });
    expect(test.stored).toMatchObject([{ key: entered }]);
  });

  it("removes the new entry again when the key cannot be stored", async () => {
    await using test = await fixture(AUTHORED, answer({ "https://llm.corp.example/v1": rows("m") }), { locked: true, storeFailure: "The auth file is read-only." });
    expect(await test.setup.add("https://llm.corp.example", undefined, credential(KEY))).toEqual({ ok: false, error: "The auth file is read-only." });
    expect(test.file()).toBe(AUTHORED);
    expect(test.owner.snapshot().config.custom_providers).not.toHaveProperty("corp");
  });

  it.each([
    [{ "chat-completions": "missing", responses: "present" }, "responses"],
    [{ "chat-completions": "present" }, undefined],
    [{ "chat-completions": "missing", responses: "missing" }, undefined],
    [{ "chat-completions": "missing", responses: "unknown" }, undefined],
    [{ "chat-completions": "unknown", responses: "present" }, undefined],
  ] as const)("states the API only when the server lacks Chat Completions and has Responses: %p", async (routes, api) => {
    await using test = await fixture("", answer({ "http://localhost:4000/v1": rows("m") }), { routes });
    expect(await test.setup.add("localhost:4000")).toMatchObject({ ok: true });
    expect(test.owner.snapshot().config.local_providers.local).toEqual({ base_url: "http://localhost:4000/v1", ...(api === undefined ? {} : { api }) });
    expect(test.routed).toHaveLength(routes["chat-completions"] === "missing" ? 2 : 1);
  });

  it.each([
    ["https://api.groq.example", "groq"],
    ["https://gateway.corp.co.uk", "corp"],
    ["https://gpubox", "gpubox"],
    ["https://gateway.corp.example:8080", "corp"],
    ["https://10.0.0.5:8080", "llamacpp"],
    ["https://10.0.0.5", "custom"],
    ["https://1password.example", "custom"],
  ])("names a keyed server at %s %s", async (address, id) => {
    await using test = await fixture("", answer({ [`${address}/v1`]: rows("m") }));
    expect(await test.setup.add(address, undefined, credential(KEY))).toMatchObject({ ok: true, id });
  });

  it("removes a keyed entry only after no profile holds its key, and names the profile that does", async () => {
    await using test = await fixture(AUTHORED, answer({ "https://llm.corp.example/v1": rows("m") }));
    await test.setup.add("https://llm.corp.example", undefined, credential(KEY));
    const added = test.file();
    expect(await test.setup.remove("corp")).toEqual({ ok: false, error: expect.stringContaining('"corp" still has its API key in the Work profile.') });
    expect(test.file()).toBe(added);
    test.saveKeys("Work", '{ "corp": sk-secret');
    expect(await test.setup.remove("corp")).toEqual({ ok: false, error: 'Flywheel cannot read the saved keys of the Work profile, so "corp" can still have its API key there. Repair the auth.json of that profile, then remove the server.' });
    expect(test.file()).toBe(added);
    test.saveKeys("Work", '{ "groq": { "type": "api_key", "key": "sk-other" } }');
    expect(await test.setup.remove("corp", "custom_providers")).toEqual({ ok: true });
    expect(test.file()).toBe(AUTHORED);
  });

  it("removes an entry whose models are tables, in each form that TOML has", async () => {
    const entry = '\n[custom_providers.corp]\nbase_url = "https://corp/v1"\n\n[[custom_providers.corp.models]]\nid = "a"\noutput_limit = 100\n\n[[custom_providers.corp.models]]\nid = "b"\nefforts = ["low"]\n';
    await using test = await fixture(`${AUTHORED}${entry}\n[local_providers.box]\nbase_url = "http://box:1/v1"\nmodels = ["plain", { id = "c", efforts = [] }]\n`);
    expect(test.owner.snapshot().config.custom_providers.corp?.models).toEqual([{ id: "a", output_limit: 100 }, { id: "b", efforts: ["low"] }]);
    expect(await test.setup.remove("corp")).toEqual({ ok: true });
    expect(test.owner.snapshot().config).toMatchObject({ custom_providers: { groq: { models: ["llama"] } }, local_providers: { box: { models: ["plain", { id: "c", efforts: [] }] } } });
    expect(test.file()).not.toContain("output_limit");
    expect(await test.setup.remove("box")).toEqual({ ok: true });
    expect(Bun.TOML.parse(test.file())).toEqual(Bun.TOML.parse(AUTHORED));
  });

  it("suggests the first answering port even when only its root lists models", async () => {
    await using test = await fixture("", answer({ "http://localhost:8080/v1": rows("m"), "http://localhost:1234": rows() }));
    expect(await test.setup.suggest()).toEqual({ address: "http://localhost:1234" });
    expect(test.probed.toSorted()).toEqual(["http://localhost:11434", "http://localhost:11434/v1", "http://localhost:1234", "http://localhost:1234/v1", "http://localhost:8000", "http://localhost:8000/v1", "http://localhost:8080/v1"]);
  });

  it("suggests nothing when no usual port answers, also when a probe rejects", async () => {
    const root = temporaryDirectory("local-provider-suggest-");
    mkdirSync(join(root, ".flywheel"));
    const owner = await createRuntimeConfigOwner({ configPath: join(root, ".flywheel", "flywheel.toml"), env: {}, watch: false });
    try {
      const setup = createServerSetup({ config: owner, resolveKey: async () => undefined, saveKey: async () => undefined, profiles: () => [], listModels: async (baseUrl) => { if (baseUrl.includes("11434")) throw new DOMException("timed out", "TimeoutError"); return refused; } });
      expect(await setup.suggest()).toEqual({ address: null });
    } finally {
      await owner.dispose();
    }
  });
});
