import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { asRecord } from "../../guards/record.js";

interface Digest {
  readonly size: number;
  readonly sha256: string;
}

export interface AutomationFile extends Digest {
  /** Relative to the build's native directory or the checkout's prepared directory. */
  readonly path: string;
  readonly executable: boolean;
}

type Origin =
  | { readonly kind: "local"; readonly directory: string }
  | { readonly kind: "binary"; readonly url: string }
  | { readonly kind: "desktop"; readonly url: string; readonly archive: Digest }
  | { readonly kind: "guides"; readonly url: string; readonly sha512: string };

interface AutomationGroup {
  readonly origin: Origin;
  readonly files: readonly AutomationFile[];
}

function digest(value: unknown, path: string): Digest {
  const { size, sha256 } = asRecord(value) ?? {};
  if (typeof size !== "number" || typeof sha256 !== "string") throw new TypeError(`Missing automation pin for ${path}`);
  return { size, sha256 };
}

async function manifest(path: string) {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  const record = asRecord(value);
  if (record === undefined) throw new Error(`Invalid automation manifest at ${path}`);
  return record;
}

/** The checkout's pinned files and their sources. Only the preparation script follows the URLs. A missing target or incomplete pin fails before any download. */
export async function automationPin(root: string, platformArch: string): Promise<readonly AutomationGroup[]> {
  const pin = await manifest(join(root, "scripts", "automation-pin.json"));
  const desktop = asRecord(pin.desktop);
  const browser = asRecord(pin.browser);
  const guides = asRecord(browser?.guides);
  // Upstream publishes one Windows browser CLI. Windows on Arm runs that x64 build under emulation.
  const browserTarget = platformArch === "win32-arm64" ? "win32-x64" : platformArch;
  const binary = asRecord(asRecord(browser?.targets)?.[browserTarget]);
  if (typeof desktop?.version !== "string" || typeof browser?.version !== "string" || typeof browser.npmSha512 !== "string" || typeof binary?.name !== "string" || !guides?.["core/SKILL.md"]) {
    throw new Error(`Incomplete automation pin for ${platformArch}`);
  }
  const windows = platformArch.startsWith("win32-");
  const github = "https://github.com/vercel-labs";
  let origin: Origin;
  let files;
  if (platformArch.startsWith("linux-")) {
    // The same static desktop build runs on both Linux C libraries.
    const platform = platformArch.replace(/-musl$/, "");
    const directory = join(root, "third-party", "agent-desktop");
    files = asRecord((await manifest(join(directory, "linux.json")))[platform]);
    origin = { kind: "local", directory: join(directory, platform) };
  } else {
    const entry = asRecord(asRecord(desktop.targets)?.[platformArch]);
    if (typeof entry?.name !== "string") throw new TypeError(`Missing agent-desktop archive for ${platformArch}`);
    files = asRecord(entry.files);
    origin = { kind: "desktop", url: `${github}/agent-desktop/releases/download/v${desktop.version}/${entry.name}`, archive: digest(entry, entry.name) };
  }
  const names = windows ? ["agent-desktop.exe"] : ["agent-desktop", origin.kind === "local" ? "agent-desktop-linux-clipboard-owner" : "agent-desktop-macos-helper"];
  return [
    { origin, files: names.map((path) => ({ path, executable: true, ...digest(files?.[path], path) })) },
    {
      origin: { kind: "binary", url: `${github}/agent-browser/releases/download/v${browser.version}/${binary.name}` },
      files: [{ path: windows ? "browser/bin/agent-browser.exe" : "browser/bin/agent-browser", executable: true, ...digest(binary, binary.name) }],
    },
    {
      origin: { kind: "guides", url: `https://registry.npmjs.org/agent-browser/-/agent-browser-${browser.version}.tgz`, sha512: browser.npmSha512 },
      files: Object.entries(guides).map(([name, file]) => {
        if (!name.split("/").every((part) => /^[\w-][\w.-]*$/.test(part))) throw new Error(`Invalid browser guide path: ${name}`);
        return { path: `browser/skill-data/${name}`, executable: false, ...digest(file, name) };
      }),
    },
  ];
}
