import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { renameThroughSharing } from "../src/infra/platform/files/windows/windows-file-replacement.js";
import { buildPlatformArch, checkoutAutomationDir } from "../src/infra/platform/native-assets.js";
import { automationPin, type AutomationFile } from "../src/infra/update/distribution/automation-pin.js";
import { requireDigestMatch, requireExecutable } from "./engine-asset-verify.js";
import { RELEASE_TARGETS } from "./release-contract.js";

// The GitHub release asset sizes and SHA-256s pin the desktop archives and browser executables.
// The npm dist.integrity pins the guides. Only named members of a verified archive are used.
async function downloaded(url: string): Promise<Uint8Array> {
  console.log(`Fetching ${url}...`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.bytes();
}

async function verifyFile(directory: string, platform: string, file: AutomationFile): Promise<void> {
  const path = join(directory, file.path);
  if (file.executable) await requireExecutable(file.path, path, platform);
  requireDigestMatch(file.path, "the automation pin", file, await readFile(path));
}

async function replaceFile(path: string, bytes: Uint8Array, executable: boolean): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const partial = `${path}.${randomUUID()}.partial`;
  try {
    await writeFile(partial, bytes);
    await chmod(partial, executable ? 0o755 : 0o644);
    renameThroughSharing(partial, path);
  } finally {
    await rm(partial, { force: true });
  }
}

/** Populate the checkout cache, downloading only unprepared groups. No file is published until all incoming bytes match the pins. */
export async function prepareAutomationAssets(root: string, platform: string): Promise<string> {
  const directory = join(root, checkoutAutomationDir(platform));
  const pending = new Map<AutomationFile, Uint8Array>();
  for (const { origin, files } of await automationPin(root, platform)) {
    try {
      await Promise.all(files.map((file) => verifyFile(directory, platform, file)));
      continue;
    } catch {
      // A missing or damaged file needs a fresh copy from its pinned source.
    }
    if (origin.kind === "local") {
      for (const file of files) pending.set(file, await readFile(join(origin.directory, file.path)));
      continue;
    }
    const bytes = await downloaded(origin.url);
    if (origin.kind === "binary") {
      for (const file of files) pending.set(file, bytes);
      continue;
    }
    if (origin.kind === "desktop") requireDigestMatch(origin.url, "the automation pin", origin.archive, bytes);
    else if (createHash("sha512").update(bytes).digest("base64") !== origin.sha512) throw new Error(`${origin.url} does not match the pinned npm SHA-512`);
    const members = await new Bun.Archive(bytes).files();
    for (const file of files) {
      const name = origin.kind === "desktop" ? file.path : file.path.replace(/^browser\//, "package/");
      const member = members.get(name);
      if (member === undefined) throw new Error(`${origin.url} holds no ${name}`);
      pending.set(file, await member.bytes());
    }
  }
  for (const [file, bytes] of pending) requireDigestMatch(file.path, "the automation pin", file, bytes);
  for (const [file, bytes] of pending) await replaceFile(join(directory, file.path), bytes, file.executable);
  return directory;
}

/** Copy only pinned files into a fresh native staging tree, never the checkout's other files or shims. */
export async function stageAutomationAssets(root: string, native: string, platform: string): Promise<void> {
  const directory = await prepareAutomationAssets(root, platform);
  for (const { files } of await automationPin(root, platform)) {
    for (const file of files) {
      const destination = join(native, file.path);
      await mkdir(dirname(destination), { recursive: true });
      await copyFile(join(directory, file.path), destination);
    }
  }
}

/** Refuse a missing, changed, or nonexecutable staged asset. Verify upstream hashes before ad-hoc signing changes Darwin bytes. */
export async function verifyAutomationAssets(root: string, native: string, platform: string): Promise<void> {
  const files = (await automationPin(root, platform)).flatMap((group) => group.files);
  await Promise.all(files.map((file) => verifyFile(native, platform, file)));
  if (process.platform !== "darwin" || !platform.startsWith("darwin-")) return;
  for (const file of files) {
    if (!file.executable) continue;
    for (const args of [["--force", "--sign", "-"], ["--verify", "--strict"]]) {
      const command = Bun.spawn(["codesign", ...args, join(native, file.path)], { windowsHide: true, stdout: "inherit", stderr: "inherit" });
      if (await command.exited !== 0) throw new Error(`codesign ${args.join(" ")} failed for ${file.path}`);
    }
  }
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const [action, platform = buildPlatformArch()] = process.argv.slice(2);
  if (action === "prepare") {
    console.log(await prepareAutomationAssets(root, platform));
  } else if (action === "check") {
    for (const target of RELEASE_TARGETS) {
      const native = await mkdtemp(join(tmpdir(), "flywheel-automation-"));
      try {
        await stageAutomationAssets(root, native, target);
        await verifyAutomationAssets(root, native, target);
        console.log(`Verified automation assets for ${target}`);
      } finally {
        await rm(native, { recursive: true, force: true });
      }
    }
  } else {
    throw new Error("usage: bun run scripts/automation-assets.ts prepare [<platform-arch>] | check");
  }
}
