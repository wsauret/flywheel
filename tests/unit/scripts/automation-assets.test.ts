import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prepareAutomationAssets, stageAutomationAssets, verifyAutomationAssets } from "../../../scripts/automation-assets.js";
import pin from "../../../scripts/automation-pin.json" with { type: "json" };
import { RELEASE_TARGETS } from "../../../scripts/release-contract.js";
import { buildPlatformArch } from "../../../src/infra/platform/native-assets.js";
import { enterSourceSnapshot } from "../../../src/infra/update/distribution/source-snapshot.js";
import { temporaryDirectories } from "../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

function write(path: string, text: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode: 0o755 });
}

function digest(text: string | Uint8Array) {
  return { size: Buffer.byteLength(text), sha256: createHash("sha256").update(text).digest("hex") };
}

async function checkout() {
  const root = temporaryDirectory("automation-assets-");
  const downloads = new Map<string, Uint8Array>();
  const desktop = structuredClone(pin.desktop);
  const browser = structuredClone(pin.browser);
  for (const [platform, asset] of Object.entries(desktop.targets)) {
    const files: { [name: string]: string } = {};
    for (const [name, file] of Object.entries(asset.files)) {
      const body = `${platform}/${name}`;
      files[name] = body;
      Object.assign(file, digest(body));
    }
    const archive = await new Bun.Archive(files, { compress: "gzip" }).bytes();
    Object.assign(asset, digest(archive));
    downloads.set(asset.name, archive);
  }
  const linux = join(root, "third-party", "agent-desktop");
  const records: { [platform: string]: unknown } = {};
  for (const platform of ["linux-arm64", "linux-x64"]) {
    records[platform] = Object.fromEntries(["agent-desktop", "agent-desktop-linux-clipboard-owner"].map((name) => {
      const bytes = `${platform}/${name}`;
      write(join(linux, platform, name), bytes);
      return [name, digest(bytes)];
    }));
  }
  write(join(linux, "linux.json"), JSON.stringify(records));
  for (const asset of Object.values(browser.targets)) {
    Object.assign(asset, digest(asset.name));
    downloads.set(asset.name, new TextEncoder().encode(asset.name));
  }
  const guide = "package/skill-data/core/SKILL.md";
  const npm = await new Bun.Archive({ [guide]: "guide", "package/scripts/postinstall.js": "ignored" }, { compress: "gzip" }).bytes();
  browser.npmSha512 = createHash("sha512").update(npm).digest("base64");
  downloads.set(`agent-browser-${browser.version}.tgz`, npm);
  write(join(root, "scripts", "automation-pin.json"), JSON.stringify({ desktop, browser: { ...browser, guides: { "core/SKILL.md": digest("guide") } } }));
  const requests: string[] = [];
  globalThis.fetch = Object.assign(async (input: Request | string | URL) => {
    const name = String(input).split("/").at(-1) ?? "";
    requests.push(name);
    const body = downloads.get(name);
    return body === undefined ? new Response(null, { status: 404 }) : new Response(body.slice());
  }, { preconnect: realFetch.preconnect });
  return { root, downloads, requests };
}

const cache = (root: string, target: string) => join(root, "node_modules", ".cache", "automation", `${pin.desktop.version}-${pin.browser.version}`, target);

test("each target stages only its tools, platform helper and browser guides, without rerunning downloads", async () => {
  const { root, requests } = await checkout();
  for (const target of RELEASE_TARGETS) {
    const native = join(root, "native", target);
    const source = await prepareAutomationAssets(root, target);
    const count = requests.length;
    write(join(source, "browser", "bin", "unrelated"), "not a tool");
    await stageAutomationAssets(root, native, target);
    expect(requests.length).toBe(count);
    const windows = target.startsWith("win32-");
    const desktop = windows ? "agent-desktop.exe" : "agent-desktop";
    const browser = windows ? "agent-browser.exe" : "agent-browser";
    const browserDir = join(native, "browser");
    const platform = target.replace("-musl", "");
    expect(readFileSync(join(native, desktop), "utf8")).toBe(`${platform}/${desktop}`);
    if (!windows) {
      const helper = target.startsWith("linux-") ? "agent-desktop-linux-clipboard-owner" : "agent-desktop-macos-helper";
      expect(readFileSync(join(native, helper), "utf8")).toBe(`${platform}/${helper}`);
    }
    expect(readdirSync(browserDir).sort()).toEqual(["bin", "skill-data"]);
    expect(readdirSync(join(browserDir, "bin"))).toEqual([browser]);
    const expected = windows ? "agent-browser-win32-x64.exe" : `agent-browser-${target.replace(/linux-(.*)-musl/, "linux-musl-$1")}`;
    expect(readFileSync(join(browserDir, "bin", browser), "utf8")).toBe(expected);
    expect(readFileSync(join(browserDir, "skill-data/core/SKILL.md"), "utf8")).toBe("guide");
  }
});

test("a changed upstream archive or npm tarball publishes no partial checkout", async () => {
  const { root, downloads } = await checkout();
  const target = "win32-x64";
  const archive = downloads.get(pin.desktop.targets[target].name);
  const npm = downloads.get(`agent-browser-${pin.browser.version}.tgz`);
  if (!archive || !npm) throw new Error("missing test artifacts");
  archive.fill(0);
  await expect(prepareAutomationAssets(root, target)).rejects.toThrow("has SHA-256");
  expect(existsSync(cache(root, target))).toBe(false);
  npm.fill(0);
  await expect(prepareAutomationAssets(root, "win32-arm64")).rejects.toThrow("npm SHA-512");
  expect(existsSync(cache(root, "win32-arm64"))).toBe(false);
});

test("verification refuses a changed command or a missing guide", async () => {
  const { root } = await checkout();
  const target = "linux-arm64-musl";
  const native = join(root, "native");
  await stageAutomationAssets(root, native, target);
  await verifyAutomationAssets(root, native, target);
  const browser = join(native, "browser", "bin", "agent-browser");
  write(browser, "x".repeat(readFileSync(browser).length));
  await expect(verifyAutomationAssets(root, native, target)).rejects.toThrow("has SHA-256");
  await stageAutomationAssets(root, native, target);
  rmSync(join(native, "browser", "skill-data/core/SKILL.md"));
  await expect(verifyAutomationAssets(root, native, target)).rejects.toThrow("SKILL.md");
});

test("a source snapshot keeps only the prepared host tools and guides, independent of later cache changes", async () => {
  const { root } = await checkout();
  const target = buildPlatformArch();
  const before = await enterSourceSnapshot(root);
  const directory = await prepareAutomationAssets(root, target);
  const desktop = target.startsWith("win32-") ? "agent-desktop.exe" : "agent-desktop";
  const browser = target.startsWith("win32-") ? "agent-browser.exe" : "agent-browser";
  const bytes = `${target.replace("-musl", "")}/${desktop}`;
  write(join(directory, "browser", "bin", "unrelated"), "not a tool");
  const after = await enterSourceSnapshot(root);
  if (before.kind !== "created" || after.kind === "failed" || after.kind === "proved") throw new Error("no source snapshot");
  expect(after.digest).not.toBe(before.digest);
  write(join(directory, desktop), "x".repeat(bytes.length));
  const snapshot = cache(after.root, target);
  expect(readFileSync(join(snapshot, desktop), "utf8")).toBe(bytes);
  expect(readdirSync(join(snapshot, "browser", "bin"))).toEqual([browser]);
  expect(readFileSync(join(snapshot, "browser", "skill-data/core/SKILL.md"), "utf8")).toBe("guide");
  expect(await enterSourceSnapshot(root)).toMatchObject({ digest: before.digest });
});
