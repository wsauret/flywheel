import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { projectSettingsFile } from "../../../../../src/infra/platform/files/paths.js";
import { projectEntryDir } from "../../../../../src/infra/platform/files/project-state-directory.js";
import { convertProjectSettings } from "../../../../../src/orchestration/app-service/place/project-settings-conversion.js";
import { readConfigSnapshot } from "../../../../../src/orchestration/config/loader.js";
import { temporaryDirectories } from "../../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

function fixture(account: string) {
  const userDataRoot = join(temporaryDirectory("project-settings-conversion-"), ".flywheel");
  const settingsDir = projectEntryDir(userDataRoot, "app-1");
  mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  const accountFile = join(userDataRoot, "flywheel.toml");
  const settingsFile = projectSettingsFile(settingsDir);
  writeFileSync(accountFile, account);
  return {
    accountFile, settingsFile, userDataRoot, project: { projectRoot: "/work/app", settingsDir },
    convert: (formerRoots: readonly string[] = []) => { convertProjectSettings({ userDataRoot }, { projectRoot: "/work/app", settingsDir }, formerRoots); },
    settings: () => Bun.TOML.parse(readFileSync(settingsFile, "utf8")),
  };
}

const KEPT_HEAD = '# mine\ntheme = "azure" # chosen\n\n';
const KEPT_TAIL = '[mcp.servers.work]\nurl = "https://example.test/mcp"\n\n[projects."/work/other"] # stays\nauto_delete_session_days = 7\n';

describe("moving a project's settings to its own file", () => {
  test("moves every stated value with its meaning, leaves every other byte, and changes nothing the second time", () => {
    const home = fixture(`${KEPT_HEAD}[projects."/work/app"]\nauto_delete_session_days = 30 # days\nheader = ["time", "from-a-newer-build"]\nheader_tabs = 3\n[auth.project_profiles]\n"/work/app" = "work"\n"/work/other" = "other"\n[mcp.projects."/work/app".servers.work]\nenabled = false\n[mcp.projects."/work/app".servers."my.tool"]\ncommand = 'C:\\tools\\"run"'\nargs = ["a b", "\\u00e9\\n"]\n[mcp.projects."/work/app".servers."my.tool".env]\n"A.B" = "x=\\"1\\""\n[mcp.projects."/work/app".connectors.docs]\nenabled = true\n[mcp.projects."/work/app".descriptions]\nwork = "Orders"\n${KEPT_TAIL}`);
    const before = readConfigSnapshot(home.userDataRoot);
    home.convert();
    expect(readFileSync(home.accountFile, "utf8")).toBe(`${KEPT_HEAD}[auth.project_profiles]\n"/work/other" = "other"\n${KEPT_TAIL}`);
    expect(home.settings()).toEqual({
      auto_delete_session_days: 30,
      header: ["time", "from-a-newer-build"],
      header_tabs: 3,
      auth_profile: "work",
      mcp: {
        servers: { work: { enabled: false }, "my.tool": { command: 'C:\\tools\\"run"', args: ["a b", "é\n"], env: { "A.B": 'x="1"' } } },
        connectors: { docs: { enabled: true } },
        descriptions: { work: "Orders" },
      },
    });
    const after = readConfigSnapshot(home.userDataRoot, home.project);
    expect(after.config).toEqual(before.config);
    // The unknown reading keeps its warning, which names the header, wherever the header is stated.
    expect(before.warnings).toHaveLength(1);
    expect(after.warnings).toEqual(before.warnings);

    const files = [home.accountFile, home.settingsFile].map((file) => readFileSync(file, "utf8"));
    home.convert(["/work/earlier"]);
    expect([home.accountFile, home.settingsFile].map((file) => readFileSync(file, "utf8"))).toEqual(files);
  });

  test("leaves a settings file also when nothing was stated, and the account's bytes as they are", () => {
    const home = fixture(KEPT_HEAD + KEPT_TAIL);
    home.convert();
    expect(readFileSync(home.settingsFile, "utf8")).toBe("");
    expect(readFileSync(home.accountFile, "utf8")).toBe(KEPT_HEAD + KEPT_TAIL);
  });

  test("takes what an earlier root states, where the current root states nothing", () => {
    const home = fixture('[projects."/old/app"]\nauto_delete_session_days = 90\n[auth.project_profiles]\n"/old/app" = "former"\n"/work/app" = "current"\n[mcp.projects."/old/app".servers.a]\ncommand = "old"\nargs = ["x"]\n[mcp.projects."/old/app".servers.b]\ncommand = "old"\n[mcp.projects."/work/app".servers.a]\ncommand = "new"\n');
    home.convert(["/old/app"]);
    expect(home.settings()).toEqual({ auto_delete_session_days: 90, auth_profile: "current", mcp: { servers: { a: { command: "new" }, b: { command: "old" } } } });
    expect(Bun.TOML.parse(readFileSync(home.accountFile, "utf8"))).toEqual({ auth: { project_profiles: {} } });
  });

  test("finishes a move that was cut between its two writes, and keeps what only the project's file states", () => {
    const account = `${KEPT_HEAD}[projects."/work/app"]\nauto_delete_session_days = 30\n${KEPT_TAIL}`;
    const home = fixture(account);
    writeFileSync(home.settingsFile, 'auto_delete_session_days = 5\nauth_profile = "work"\n');
    home.convert();
    expect(readFileSync(home.settingsFile, "utf8")).toBe('auto_delete_session_days = 30\nauth_profile = "work"\n');
    expect(readFileSync(home.accountFile, "utf8")).toBe(KEPT_HEAD + KEPT_TAIL);
  });

  test.each([
    ["the account's file", '[projects."/work/app"]\nauto_delete_session_days = = 3\n', undefined, "flywheel.toml at line 2"],
    ["the project's file", '[projects."/work/app"]\nauto_delete_session_days = 3\n', "auth_profile = = 1\n", "settings.toml at line 1"],
  ])("refuses to move while %s is not valid TOML, and changes neither", (_file, account, settings, message) => {
    const home = fixture(account);
    if (settings !== undefined) writeFileSync(home.settingsFile, settings);
    expect(() => { home.convert(); }).toThrow(message);
    expect(readFileSync(home.accountFile, "utf8")).toBe(account);
    expect(existsSync(home.settingsFile) ? readFileSync(home.settingsFile, "utf8") : undefined).toBe(settings);
  });
});
