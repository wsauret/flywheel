import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogDiscovery } from "../../../../../../src/infra/providers/llm/catalog/model-catalog-resolution.js";
import { createLocalProviderSetup } from "../../../../../../src/orchestration/app-service/auth/login/local-provider-setup.js";
import { createRuntimeConfigOwner } from "../../../../../../src/orchestration/config/runtime-config-owner.js";
import { temporaryDirectories } from "../../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

/** An authored file whose every byte outside the provider tables must survive an add and a remove. */
const AUTHORED = '# my settings\ntheme = "dark"   # keep this comment\n\n[custom_providers.groq]\nbase_url = "https://api.groq.com/openai/v1"\nmodels = ["llama"]\n';

const rows = (...ids: string[]): CatalogDiscovery => ({ kind: "rows", rows: ids.map((id) => ({ id, object: "model" })) });
const refused: CatalogDiscovery = { kind: "failed", reason: "transport" };
/** What each base URL's model list answers. */
const answer = (byBaseUrl: { readonly [baseUrl: string]: CatalogDiscovery }): ReadonlyMap<string, CatalogDiscovery> => new Map(Object.entries(byBaseUrl));

/** A setup over a real config file and a fake network: `answers` maps a base URL to what its model list returns,
 *  and any other base URL refuses the connection. */
async function fixture(source: string | Buffer, answers: ReadonlyMap<string, CatalogDiscovery> = new Map()) {
  const root = temporaryDirectory("local-provider-setup-");
  mkdirSync(join(root, ".flywheel"));
  const configPath = join(root, ".flywheel", "flywheel.toml");
  writeFileSync(configPath, source);
  const owner = await createRuntimeConfigOwner({ configPath, env: {}, watch: false });
  const probed: string[] = [];
  const setup = createLocalProviderSetup({
    config: owner,
    listModels: async (baseUrl, signal) => {
      probed.push(baseUrl);
      if (signal.aborted) throw signal.reason;
      return answers.get(baseUrl) ?? refused;
    },
  });
  return { setup, owner, probed, file: () => readFileSync(configPath, "utf8"), bytes: () => readFileSync(configPath), [Symbol.asyncDispose]: () => owner.dispose() };
}

describe("local provider setup", () => {
  it("adds a server from a bare address at its /v1 base and leaves the rest of the file byte-identical", async () => {
    await using test = await fixture(AUTHORED, answer({ "http://localhost:11434/v1": rows("inkling-2-mini:latest", "qwen3:8b") }));
    const result = await test.setup.add("  localhost:11434  ");
    expect(result).toEqual({ ok: true, id: "ollama", baseUrl: "http://localhost:11434/v1", models: ["inkling-2-mini:latest", "qwen3:8b"] });
    expect(test.file()).toBe(`${AUTHORED}\n[local_providers.ollama]\nbase_url = "http://localhost:11434/v1"\n`);
    expect(test.owner.snapshot().config.local_providers).toEqual({ ollama: { base_url: "http://localhost:11434/v1" } });
  });

  it("uses the address itself when only it answers, and keeps an explicit path", async () => {
    await using test = await fixture("", answer({ "http://10.0.0.5:9000/v1": { kind: "failed", reason: "http", status: 404 }, "http://10.0.0.5:9000": rows("m"), "https://gpu.lan:8443/openai/v1": rows() }));
    expect(await test.setup.add("http://10.0.0.5:9000/")).toMatchObject({ ok: true, id: "local", baseUrl: "http://10.0.0.5:9000" });
    expect(await test.setup.add("https://gpu.lan:8443/openai/v1/")).toMatchObject({ ok: true, id: "local-2", baseUrl: "https://gpu.lan:8443/openai/v1", models: [] });
    expect(test.probed).toEqual(["http://10.0.0.5:9000/v1", "http://10.0.0.5:9000", "https://gpu.lan:8443/openai/v1"]);
    expect(test.file()).toBe('[local_providers.local]\nbase_url = "http://10.0.0.5:9000"\n\n[local_providers.local-2]\nbase_url = "https://gpu.lan:8443/openai/v1"\n');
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
    await using test = await fixture(AUTHORED, answer({ "http://localhost:11434/v1": rows("m"), "http://other:11434/v1": rows("m") }));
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
    ["localhost:3001", answer({ "http://localhost:3001/v1": { kind: "auth-invalid", status: 401 }, "http://localhost:3001": { kind: "failed", reason: "http", status: 404 } }), "http://localhost:3001/v1/models refused the request (HTTP 401). A server that needs an API key belongs under [custom_providers].", ["http://localhost:3001/v1", "http://localhost:3001"]],
    ["localhost:3002", answer({ "http://localhost:3002/v1": rows("bad\u001b[31m"), "http://localhost:3002": { kind: "failed", reason: "http", status: 404 } }), "http://localhost:3002/v1/models returned a model list that Flywheel cannot use, such as an id with control characters or one that is too long.", ["http://localhost:3002/v1", "http://localhost:3002"]],
    ["http://localhost:4000/v1", answer({ "http://localhost:4000/v1": { kind: "auth-invalid", status: 401 } }), "http://localhost:4000/v1/models refused the request (HTTP 401). A server that needs an API key belongs under [custom_providers].", ["http://localhost:4000/v1"]],
    ["localhost:5000/api", answer({ "http://localhost:5000/api": { kind: "failed", reason: "http", status: 500 } }), "http://localhost:5000/api/models answered HTTP 500.", ["http://localhost:5000/api"]],
  ])("writes nothing and says why when %s does not list models", async (address, answers, error, probed) => {
    await using test = await fixture(AUTHORED, answers);
    expect(await test.setup.add(address)).toEqual({ ok: false, error });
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

  it("removes an added server and restores the file byte for byte", async () => {
    const authored = `${AUTHORED}\n[local_providers.vllm]\nbase_url = "http://gpu:8000/v1"\n`;
    await using test = await fixture(authored, answer({ "http://localhost:11434/v1": rows("m") }));
    await test.setup.add("localhost:11434");
    expect(await test.setup.remove("ollama")).toEqual({ ok: true });
    expect(test.file()).toBe(authored);
    expect(await test.setup.remove("vllm")).toEqual({ ok: true });
    expect(test.file()).toBe(AUTHORED);
    expect(test.owner.snapshot().config.local_providers).toEqual({});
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

  it("tries the address itself after /v1 redirects or refuses", async () => {
    await using test = await fixture("", answer({ "http://localhost:7000/v1": { kind: "failed", reason: "http" }, "http://localhost:7000": rows("m") }));
    expect(await test.setup.add("localhost:7000")).toMatchObject({ ok: true, baseUrl: "http://localhost:7000", models: ["m"] });
  });

  it("names the entry that already serves an explicit address without asking the stopped server", async () => {
    await using test = await fixture('[local_providers.box]\nbase_url = "http://localhost:4000/v1"\n');
    expect(await test.setup.add("localhost:4000/v1")).toEqual({ ok: false, error: "http://localhost:4000/v1 is already configured as [local_providers.box]." });
    expect(test.probed).toEqual([]);
  });

  it("refuses to remove an id that names no local provider", async () => {
    await using test = await fixture(AUTHORED);
    expect(await test.setup.remove("ollama")).toEqual({ ok: false, error: "flywheel.toml has no [local_providers.ollama] entry." });
    expect(await test.setup.remove("groq")).toEqual({ ok: false, error: "\"groq\" is a [custom_providers] entry. Edit flywheel.toml to remove it." });
    expect(test.file()).toBe(AUTHORED);
  });

  it("suggests the first usual port, in port order, that lists models", async () => {
    await using test = await fixture("", answer({ "http://localhost:8080/v1": rows("m"), "http://localhost:1234/v1": rows() }));
    expect(await test.setup.suggest()).toEqual({ address: "http://localhost:1234" });
    expect(test.probed.toSorted()).toEqual(["http://localhost:11434", "http://localhost:11434/v1", "http://localhost:1234/v1", "http://localhost:8000", "http://localhost:8000/v1", "http://localhost:8080/v1"]);
  });

  it("suggests a usual port whose server lists models only at its root, as add finds it", async () => {
    await using test = await fixture("", answer({ "http://localhost:8000": rows("m") }));
    expect(await test.setup.suggest()).toEqual({ address: "http://localhost:8000" });
  });

  it("suggests nothing when no usual port answers, also when a probe rejects", async () => {
    const root = temporaryDirectory("local-provider-suggest-");
    mkdirSync(join(root, ".flywheel"));
    const owner = await createRuntimeConfigOwner({ configPath: join(root, ".flywheel", "flywheel.toml"), env: {}, watch: false });
    try {
      const setup = createLocalProviderSetup({ config: owner, listModels: async (baseUrl) => { if (baseUrl.includes("11434")) throw new DOMException("timed out", "TimeoutError"); return refused; } });
      expect(await setup.suggest()).toEqual({ address: null });
    } finally {
      await owner.dispose();
    }
  });
});
