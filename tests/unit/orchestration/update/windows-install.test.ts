/**
 * A Windows installation through the one install engine: the build in the
 * account's versions tree, `current` as the pointer file the Windows launcher
 * reads, and the launcher on PATH as `flywheel.exe` under the install record.
 *
 * The engine installs the build the request names, not the host's, and the
 * path-held Windows contained-directory backend runs on every host, so a
 * Windows build is installed here on any host. What only Windows does,
 * refusing a rename or a deletion while a process holds the file, is staged
 * through that backend's rename and unlink operations.
 */

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Win32ContainedDirectoryOperations } from "../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-win32.js";
import { updateAuthorityDbFile, versionsDir } from "../../../../src/infra/platform/files/paths.js";
import { computeBuildId, decodeBuildMetadata } from "../../../../src/infra/update/build-identity.js";
import { recordBuildProved } from "../../../../src/infra/update/service-start-record.js";
import { createUpdateAuthority, UPDATE_PROTOCOL_VERSION } from "../../../../src/infra/update/update-authority.js";
import { installBuild, rollBackActivation } from "../../../../src/orchestration/update/install-engine.js";
import { refusedBuild } from "../../../../src/orchestration/update/refused-build.js";
import { collectWindowsLauncherDirectory, windowsLauncherCollectionPending } from "../../../../src/orchestration/update/windows-install.js";
import { temporaryDirectories } from "../../../helpers/directories.js";
import { useWin32ContainedDirectories } from "../../../helpers/win32-contained-directories.js";

const temporaryDirectory = temporaryDirectories();

/** What the Windows backend meets instead of the host's own refusals, set by
 *  a case and cleared after it. */
let windows: Partial<Win32ContainedDirectoryOperations> = {};
useWin32ContainedDirectories(() => windows);
afterEach(() => { windows = {}; });

const PLATFORM_ARCH = "win32-x64";
const ASSET = `flywheel-${PLATFORM_ARCH}.tar.gz`;
const RECORD = ".flywheel-install.json";
/** The versions record, byte for byte the text 0.0.11 wrote and reads. */
const LAUNCHER_RECORD = '{"installedBy":"flywheel","layout":"versions","owns":["flywheel.exe"]}';
/** The manifest of a flat installation, which releases before 0.0.11 wrote. */
const FLAT_RECORD = '{"installedBy":"flywheel","owns":["build.json","flywheel.exe","fonts","native","webview"]}';
const RETIRED = /^\.flywheel-retired-[0-9a-f]{16}\.exe$/;

interface Account {
  readonly userDataRoot: string;
  readonly wrapperDir: string;
  readonly payloads: string;
  readonly commands: string[][];
}

function account(): Account {
  const home = temporaryDirectory("flywheel-windows-install-");
  return { userDataRoot: path.join(home, ".flywheel"), wrapperDir: path.join(home, "AppData", "Local", "Flywheel", "bin"), payloads: path.join(home, "payloads"), commands: [] };
}

/** A Windows build payload as the release archive carries it. */
function payload(target: Account, name: string, options: { readonly version: string; readonly launcher?: string; readonly serviceLauncher?: string; readonly launchers?: false }) {
  const dir = path.join(target.payloads, name);
  const native = path.join(dir, "native", PLATFORM_ARCH);
  fs.mkdirSync(native, { recursive: true });
  fs.mkdirSync(path.join(dir, "fonts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "webview"), { recursive: true });
  fs.writeFileSync(path.join(dir, "flywheel-bin.exe"), `build ${options.version}`);
  if (options.launchers !== false) {
    fs.writeFileSync(path.join(native, "flywheel-launcher.exe"), options.launcher ?? "launcher v1");
    fs.writeFileSync(path.join(native, "flywheel-service-launcher.exe"), options.serviceLauncher ?? "service launcher v1");
  }
  fs.writeFileSync(path.join(dir, "fonts", "monaspace.txt"), "font");
  fs.writeFileSync(path.join(dir, "webview", "index.html"), "<!doctype html>");
  const buildId = computeBuildId(dir, "win32");
  fs.writeFileSync(path.join(dir, "build.json"), `${JSON.stringify({ version: options.version, buildId, asset: ASSET }, null, 2)}\n`);
  return { dir, buildId };
}

/** Every command the engine runs, recorded. A build asked its version answers
 *  from the metadata beside it, as a working build does. */
function runner(target: Account) {
  return async (command: readonly string[]) => {
    target.commands.push([...command]);
    const [executable, argument] = command;
    let stdout = "";
    if (argument === "--version" && executable !== undefined) {
      const metadata = decodeBuildMetadata(fs.readFileSync(path.join(path.dirname(executable), "build.json"), "utf8"));
      stdout = `flywheel ${metadata.version.canonical} (build ${metadata.buildId})\n`;
    }
    return { exitCode: 0, stdoutBytes: new TextEncoder().encode(stdout), stdout, stderr: "", timedOut: false };
  };
}

function install(target: Account, sourceDir: string) {
  return installBuild({ userDataRoot: target.userDataRoot, sourceDir, wrapperDir: target.wrapperDir, platform: "win32", platformArch: PLATFORM_ARCH, runCommand: runner(target) });
}

function pointer(target: Account): string {
  return fs.readFileSync(path.join(target.userDataRoot, "current"), "utf8");
}

function launcherDirectory(target: Account): readonly string[] {
  return fs.readdirSync(target.wrapperDir).map((name) => (RETIRED.test(name) ? ".flywheel-retired-*.exe" : name)).sort();
}

/** Holds the account update lease for the length of `use`, as an updater of
 *  another process does. */
async function underHeldLease<T>(target: Account, use: () => Promise<T>): Promise<T> {
  fs.mkdirSync(path.join(target.userDataRoot, "update"), { recursive: true });
  const holder = createUpdateAuthority({ dbFile: updateAuthorityDbFile(target.userDataRoot, UPDATE_PROTOCOL_VERSION) });
  try {
    if (holder.claim({ nowMs: Date.now(), freshForMs: 0, leaseMs: 60_000 }).kind !== "won") throw new Error("the lease was not free");
    return await use();
  } finally {
    holder.dispose();
  }
}

/** A rename in the launcher directory that fails at the `failing` renames
 *  counted from 1, as Windows refuses one while another process holds the
 *  file beyond the rename's bound. */
function refuseLauncherRenames(target: Account, failing: readonly number[]): void {
  let renames = 0;
  windows = {
    renameEntry: (source, destination) => {
      if (path.dirname(source) === fs.realpathSync(target.wrapperDir)) {
        renames += 1;
        if (failing.includes(renames)) throw Object.assign(new Error(`rename ${renames} refused`), { code: "EPERM" });
      }
      fs.renameSync(source, destination);
    },
  };
}

describe("a Windows installation", () => {
  test("places the build and launcher on first install, then moves current without replacing an identical launcher", async () => {
    const target = account();
    const build = payload(target, "a", { version: "0.0.10" });

    const outcome = await install(target, build.dir);

    const buildDir = path.join(versionsDir(target.userDataRoot), "0.0.10", build.buildId);
    expect(outcome).toMatchObject({ kind: "placed", buildDir, wrapperPath: path.join(target.wrapperDir, "flywheel.exe") });
    expect(fs.readFileSync(path.join(buildDir, "flywheel-bin.exe"), "utf8")).toBe("build 0.0.10");
    expect(pointer(target)).toBe(`versions\\0.0.10\\${build.buildId}`);
    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel.exe"), "utf8")).toBe("launcher v1");
    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel-service.exe"), "utf8")).toBe("service launcher v1");
    expect(fs.readFileSync(path.join(target.wrapperDir, RECORD), "utf8")).toBe(LAUNCHER_RECORD);
    expect(launcherDirectory(target)).toEqual([RECORD, "flywheel-service.exe", "flywheel.exe"]);
    // The build runs from its own directory before it is placed, and the
    // account service is registered through the launcher.
    expect(target.commands[0]?.[1]).toBe("--version");
    expect(target.commands.at(-1)).toEqual([path.join(target.wrapperDir, "flywheel.exe"), "serve", "install"]);

    const before = fs.statSync(path.join(target.wrapperDir, "flywheel.exe")).ino;
    const second = payload(target, "b", { version: "0.0.11" });
    await install(target, second.dir);
    expect(pointer(target)).toBe(`versions\\0.0.11\\${second.buildId}`);
    expect(fs.statSync(path.join(target.wrapperDir, "flywheel.exe")).ino).toBe(before);
  });

  test("adds the service launcher to an installation 0.0.11 wrote and keeps the record that build reads", async () => {
    // A rollback returns the account to 0.0.11, whose installer accepts only
    // the record text it wrote, so the record must not change.
    const target = account();
    fs.mkdirSync(target.wrapperDir, { recursive: true });
    fs.writeFileSync(path.join(target.wrapperDir, "flywheel.exe"), "launcher v1");
    fs.writeFileSync(path.join(target.wrapperDir, RECORD), LAUNCHER_RECORD);

    await install(target, payload(target, "a", { version: "0.0.12" }).dir);

    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel-service.exe"), "utf8")).toBe("service launcher v1");
    expect(fs.readFileSync(path.join(target.wrapperDir, RECORD), "utf8")).toBe(LAUNCHER_RECORD);
  });

  test("places the build under an account data root held by this account alone", async () => {
    const target = account();
    const privateRoots: string[] = [];
    windows = { applyPrivateDirectoryAcl: (directory) => { privateRoots.push(directory); } };

    await install(target, payload(target, "a", { version: "0.0.10" }).dir);

    expect(privateRoots).toContain(path.join(fs.realpathSync(path.dirname(target.userDataRoot)), ".flywheel"));
  });

  test("a build whose launcher differs replaces the one in place, which goes once nothing runs it", async () => {
    const target = account();
    await install(target, payload(target, "a", { version: "0.0.10" }).dir);

    await install(target, payload(target, "b", { version: "0.0.11", launcher: "launcher v2", serviceLauncher: "service launcher v2" }).dir);

    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel.exe"), "utf8")).toBe("launcher v2");
    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel-service.exe"), "utf8")).toBe("service launcher v2");
    expect(launcherDirectory(target)).toEqual([RECORD, "flywheel-service.exe", "flywheel.exe"]);
  });

  test("a later build that carries its launchers under other names is activated, and the launchers in place stay", async () => {
    const target = account();
    await install(target, payload(target, "a", { version: "0.0.10" }).dir);
    const later = payload(target, "b", { version: "2.0.0", launchers: false });

    await install(target, later.dir);

    expect(pointer(target)).toBe(`versions\\2.0.0\\${later.buildId}`);
    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel.exe"), "utf8")).toBe("launcher v1");
    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel-service.exe"), "utf8")).toBe("service launcher v1");
  });

  test("a first installation of a build that carries no launcher it can place is refused before anything moves", async () => {
    const target = account();

    await expect(install(target, payload(target, "a", { version: "2.0.0", launchers: false }).dir)).rejects.toThrow("carries no Windows launcher");
    expect(fs.existsSync(path.join(target.userDataRoot, "current"))).toBe(false);
    expect(fs.existsSync(path.join(target.userDataRoot, "versions", "2.0.0"))).toBe(false);
  });

  test("a launcher swap that fails keeps the previous launcher at flywheel.exe and no private copy", async () => {
    const target = account();
    await install(target, payload(target, "a", { version: "0.0.10" }).dir);
    refuseLauncherRenames(target, [2]);

    await expect(install(target, payload(target, "b", { version: "0.0.11", launcher: "launcher v2" }).dir)).rejects.toThrow("rename 2 refused");

    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel.exe"), "utf8")).toBe("launcher v1");
    expect(launcherDirectory(target)).toEqual([RECORD, "flywheel-service.exe", "flywheel.exe"]);
  });

  test("rolls current back to the proved build through the engine's rollback", async () => {
    const target = account();
    const first = payload(target, "a", { version: "0.0.10" });
    await install(target, first.dir);
    recordBuildProved(target.userDataRoot, { version: "0.0.10", buildId: first.buildId });
    const second = payload(target, "b", { version: "0.0.11" });
    await install(target, second.dir);

    const outcome = rollBackActivation({ userDataRoot: target.userDataRoot, failed: { version: "0.0.11", buildId: second.buildId }, reason: "no project opened", nowMs: Date.now(), platform: "win32" });

    expect(outcome).toMatchObject({ kind: "rolled-back", to: { version: "0.0.10", buildId: first.buildId } });
    expect(pointer(target)).toBe(`versions\\0.0.10\\${first.buildId}`);
    expect(refusedBuild(target.userDataRoot)).toEqual({ version: "0.0.11", buildId: second.buildId });
  });

  test("a rollback whose pointer Windows readers hold past the bound can ask again, and one it cannot write stays", () => {
    const target = account();
    for (const [code, cause] of [["EPERM", "activation-busy"], ["EIO", "activation-unwritable"]] as const) {
      fs.rmSync(target.userDataRoot, { recursive: true, force: true });
      const first = { version: "0.0.10", buildId: "a".repeat(64) };
      const second = { version: "0.0.11", buildId: "b".repeat(64) };
      for (const build of [first, second]) {
        const dir = path.join(versionsDir(target.userDataRoot), build.version, build.buildId);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "build.json"), JSON.stringify({ ...build, asset: ASSET }));
        fs.writeFileSync(path.join(dir, "flywheel-bin.exe"), "build");
      }
      fs.writeFileSync(path.join(target.userDataRoot, "current"), `versions\\0.0.11\\${second.buildId}`);
      recordBuildProved(target.userDataRoot, first);
      windows = { renamePointer: () => { throw Object.assign(new Error("refused"), { code }); } };

      const outcome = rollBackActivation({ userDataRoot: target.userDataRoot, failed: second, reason: "no project opened", nowMs: Date.now(), platform: "win32" });

      expect(outcome).toMatchObject({ kind: "kept", cause });
      expect(pointer(target)).toBe(`versions\\0.0.11\\${second.buildId}`);
    }
  });
});

describe("a refused Windows installation", () => {
  test("refuses a lease another process holds", async () => {
    const target = account();

    await underHeldLease(target, async () => {
      await expect(install(target, payload(target, "a", { version: "0.0.10" }).dir)).rejects.toThrow("another Flywheel process is updating this account");
    });
    expect(fs.existsSync(path.join(target.userDataRoot, "current"))).toBe(false);
  });

  test.each([
    ["an install record of a shape this build does not know", (target: Account) => { fs.writeFileSync(path.join(target.wrapperDir, RECORD), '{"installedBy":"flywheel","layout":"versions-v2","owns":["flywheel.exe"]}'); }, "If a newer Flywheel wrote it, install that version."],
    ["a flat installation", (target: Account) => {
      fs.writeFileSync(path.join(target.wrapperDir, "build.json"), "{}");
      for (const name of ["fonts", "native", "webview"]) fs.mkdirSync(path.join(target.wrapperDir, name));
      fs.writeFileSync(path.join(target.wrapperDir, RECORD), FLAT_RECORD);
    }, (target: Account) => `Otherwise delete the Flywheel files in ${JSON.stringify(target.wrapperDir)}, then run the installer again.`],
    ["a flywheel.exe that no record claims", () => {}, "is not a Flywheel entry this installer may replace. Move it away, then run the installer again."],
    ["an install record that is a link", (target: Account) => { fs.writeFileSync(path.join(target.payloads, "planted.json"), LAUNCHER_RECORD); fs.symlinkSync(path.join(target.payloads, "planted.json"), path.join(target.wrapperDir, RECORD)); }, "not an install record this installer can read"],
  ])("refuses %s and changes nothing", async (_case, arrange, refusal) => {
    const target = account();
    fs.mkdirSync(target.wrapperDir, { recursive: true });
    fs.mkdirSync(target.payloads, { recursive: true });
    fs.writeFileSync(path.join(target.wrapperDir, "flywheel.exe"), "the one in place");
    arrange(target);
    const before = fs.readdirSync(target.wrapperDir).sort();

    await expect(install(target, payload(target, "a", { version: "0.0.10" }).dir)).rejects.toThrow(typeof refusal === "string" ? refusal : refusal(target));

    expect(fs.readdirSync(target.wrapperDir).sort()).toEqual(before);
    expect(fs.readFileSync(path.join(target.wrapperDir, "flywheel.exe"), "utf8")).toBe("the one in place");
    expect(fs.existsSync(path.join(target.userDataRoot, "current"))).toBe(false);
  });
});

describe("the launcher directory's collection", () => {
  const LAUNCHERS = {
    console: new TextEncoder().encode("launcher v1"),
    service: new TextEncoder().encode("service launcher v1"),
  };

  /** What v0.1.7 leaves when it converts a flat installation whose build
   *  still runs: the executable renamed out of the way, the flat entries, and
   *  the record that names them. */
  function convertedWhileRunning(target: Account): string {
    for (const name of ["fonts", "native", "webview"]) fs.mkdirSync(path.join(target.wrapperDir, name), { recursive: true });
    fs.writeFileSync(path.join(target.wrapperDir, "build.json"), "{}");
    const retired = path.join(target.wrapperDir, ".flywheel-retired-0123456789abcdef.exe");
    fs.writeFileSync(retired, "flat 0.0.9");
    fs.writeFileSync(path.join(target.wrapperDir, "flywheel.exe"), LAUNCHERS.console);
    fs.writeFileSync(path.join(target.wrapperDir, "flywheel-service.exe"), LAUNCHERS.service);
    fs.writeFileSync(path.join(target.wrapperDir, RECORD), '{"installedBy":"flywheel","layout":"versions","owns":["flywheel.exe"],"retiring":["build.json","fonts","native","webview"]}');
    return retired;
  }

  test("an update installs over a record that still names flat entries, and takes them", async () => {
    const target = account();
    convertedWhileRunning(target);
    const build = payload(target, "a", { version: "0.1.8" });

    await install(target, build.dir);

    expect(pointer(target)).toBe(`versions\\0.1.8\\${build.buildId}`);
    expect(launcherDirectory(target)).toEqual([RECORD, "flywheel-service.exe", "flywheel.exe"]);
    expect(fs.readFileSync(path.join(target.wrapperDir, RECORD), "utf8")).toBe(LAUNCHER_RECORD);
  });

  test("keeps the flat entries while a retired executable still runs, and takes them once it ends", () => {
    const target = account();
    const retired = convertedWhileRunning(target);
    const running = fs.statSync(retired).ino;
    windows = {
      unlinkEntry: (entryPath) => {
        if (fs.statSync(entryPath).ino === running) throw Object.assign(new Error("the executable runs"), { code: "EPERM" });
        fs.unlinkSync(entryPath);
      },
    };
    const before = fs.readdirSync(target.wrapperDir).sort();
    expect(windowsLauncherCollectionPending(target.wrapperDir)).toBe(true);

    collectWindowsLauncherDirectory(target.wrapperDir, LAUNCHERS);
    expect(fs.readdirSync(target.wrapperDir).sort()).toEqual(before);

    windows = {};
    collectWindowsLauncherDirectory(target.wrapperDir, LAUNCHERS);
    expect(fs.readdirSync(target.wrapperDir).sort()).toEqual([RECORD, "flywheel-service.exe", "flywheel.exe"]);
    expect(fs.readFileSync(path.join(target.wrapperDir, RECORD), "utf8")).toBe(LAUNCHER_RECORD);
    expect(windowsLauncherCollectionPending(target.wrapperDir)).toBe(false);
  });

  test("keeps the flat entries while flywheel.exe is not the active build's launcher", () => {
    const target = account();
    convertedWhileRunning(target);
    fs.rmSync(path.join(target.wrapperDir, ".flywheel-retired-0123456789abcdef.exe"));

    collectWindowsLauncherDirectory(target.wrapperDir, { ...LAUNCHERS, console: new TextEncoder().encode("another launcher") });

    expect(fs.existsSync(path.join(target.wrapperDir, "fonts"))).toBe(true);
  });

  test("removes a private copy once its writer is gone, and keeps one whose writer runs", () => {
    const target = account();
    fs.mkdirSync(target.wrapperDir, { recursive: true });
    fs.writeFileSync(path.join(target.wrapperDir, RECORD), LAUNCHER_RECORD);
    fs.writeFileSync(path.join(target.wrapperDir, "flywheel.exe"), LAUNCHERS.console);
    fs.writeFileSync(path.join(target.wrapperDir, "flywheel-service.exe"), LAUNCHERS.service);
    const abandoned = [".flywheel.exe.2147483646.0123456789abcdef", ".flywheel-service.exe.2147483646.0123456789abcdef", ".flywheel-install.json.2147483646.0123456789abcdef"];
    const live = `.flywheel.exe.${process.pid}.0123456789abcdef`;
    for (const name of [...abandoned, live]) fs.writeFileSync(path.join(target.wrapperDir, name), "partial");

    collectWindowsLauncherDirectory(target.wrapperDir, LAUNCHERS);

    expect(fs.readdirSync(target.wrapperDir).sort()).toEqual([live, RECORD, "flywheel-service.exe", "flywheel.exe"].sort());
  });
});
