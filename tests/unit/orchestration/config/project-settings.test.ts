import { describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { projectSettingsFile } from "../../../../src/infra/platform/files/paths.js";
import { projectEntryDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import { createRuntimeConfigOwner, type RuntimeConfigOwnerOptions } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();
/** The other defaults in a project that sets only its retention period. */
const OTHER_DEFAULTS = { monitor_prs_until: "green" as const, header: ["project", "context", "money-spent", "subscription-value", "time", "token-speed"], header_tabs: 1 };

describe("RuntimeConfigOwner of a project with its own settings file", () => {
  const ACCOUNT = 'theme = "azure"\n[projects."/work/app"]\nauto_delete_session_days = 90\n[projects."/work/other"]\nauto_delete_session_days = 7\n[auth.project_profiles]\n"/work/app" = "from-table"\n"/work/other" = "other"\n';
  const own = (account: string, settings: string | undefined, options: Partial<RuntimeConfigOwnerOptions> = {}) => {
    const userDataRoot = join(temporaryDirectory("project-settings-"), ".flywheel");
    const settingsDir = projectEntryDir(userDataRoot, "app-1");
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    const accountFile = join(userDataRoot, "flywheel.toml");
    const settingsFile = projectSettingsFile(settingsDir);
    writeFileSync(accountFile, account);
    if (settings !== undefined) writeFileSync(settingsFile, settings);
    return { accountFile, settingsFile, open: () => createRuntimeConfigOwner({ userDataRoot, project: { projectRoot: "/work/app", settingsDir }, env: {}, watch: false, ...options }) };
  };

  it("reads the project's values from its file alone, and writes them there alone", async () => {
    const test = own(ACCOUNT, undefined);
    const owner = await test.open();
    try {
      expect(owner.snapshot()).toMatchObject({ status: { kind: "valid" }, projectStatus: { kind: "missing" } });
      expect(owner.snapshot().config.projects).toEqual({ "/work/other": { ...OTHER_DEFAULTS, auto_delete_session_days: 7 } });
      expect(owner.snapshot().config.auth.project_profiles).toEqual({ "/work/other": "other" });

      expect(await owner.mutateProjectSetting("autoDeleteSessionDays", "/work/app", 90, 30)).toMatchObject({ ok: false, kind: "stale" });
      expect((await owner.mutateProjectSetting("autoDeleteSessionDays", "/work/app", 0, 30)).ok).toBe(true);
      expect(readFileSync(test.settingsFile, "utf8")).toBe("auto_delete_session_days = 30\n");
      expect(readFileSync(test.accountFile, "utf8")).toBe(ACCOUNT);
      expect(owner.snapshot().config.projects["/work/app"]).toEqual({ ...OTHER_DEFAULTS, auto_delete_session_days: 30 });

      expect((await owner.mutateProjectSetting("autoDeleteSessionDays", "/work/other", 7, 8)).ok).toBe(true);
      expect((await owner.mutate("theme", "azure", "peach")).ok).toBe(true);
      expect(readFileSync(test.accountFile, "utf8")).toBe(ACCOUNT.replace("= 7", "= 8").replace("azure", "peach"));
      expect(owner.snapshot().config.projects["/work/app"]).toEqual({ ...OTHER_DEFAULTS, auto_delete_session_days: 30 });
    } finally { await owner.dispose(); }
  });

  it("stores the stopping rule for new PR watches in this project's file only", async () => {
    const test = own(ACCOUNT, "auto_delete_session_days = 30\n");
    const owner = await test.open();
    try {
      expect(owner.snapshot().config.projects["/work/app"]?.monitor_prs_until).toBe("green");
      expect((await owner.mutateProjectSetting("monitorPrsUntil", "/work/app", "green", "merged")).ok).toBe(true);
      expect(readFileSync(test.accountFile, "utf8")).toBe(ACCOUNT);
      expect(Bun.TOML.parse(readFileSync(test.settingsFile, "utf8"))).toEqual({ auto_delete_session_days: 30, monitor_prs_until: "merged" });
    } finally { await owner.dispose(); }

    const restarted = await test.open();
    try {
      expect(restarted.snapshot().config.projects["/work/app"]?.monitor_prs_until).toBe("merged");
      expect(restarted.snapshot().config.projects["/work/other"]?.monitor_prs_until).toBe("green");
    } finally { await restarted.dispose(); }
  });

  it("ignores an unknown key of the project's file with a warning", async () => {
    const owner = await own("", 'future = 1\nauth_profile = "work"\n').open();
    try {
      expect(owner.snapshot()).toMatchObject({ status: { kind: "valid" }, projectStatus: { kind: "valid" } });
      expect(owner.snapshot().warnings).toHaveLength(1);
      expect(owner.snapshot().config.auth.project_profiles).toEqual({ "/work/app": "work" });
    } finally { await owner.dispose(); }
  });

  it.each([["a syntax error", "auto_delete_session_days = = 2\n"], ["a refused value", 'auto_delete_session_days = "soon"\n']])("%s in the project's file leaves the account's settings in force and keeps the project's last valid values", async (_fault, broken) => {
    const test = own(ACCOUNT, 'auto_delete_session_days = 30\nauth_profile = "work"\n');
    const owner = await test.open();
    try {
      writeFileSync(test.settingsFile, broken);
      writeFileSync(test.accountFile, ACCOUNT.replace("azure", "peach"));
      const faulty = await owner.refresh();
      expect(faulty).toMatchObject({ status: { kind: "valid" }, projectStatus: { kind: "malformed", fallback: "last-valid" } });
      expect(faulty.config.theme).toBe("peach");
      expect(faulty.config.projects["/work/app"]).toEqual({ ...OTHER_DEFAULTS, auto_delete_session_days: 30 });
      expect(faulty.config.auth.project_profiles["/work/app"]).toBe("work");
      expect(faulty.diagnostics).not.toHaveLength(0);

      expect((await owner.mutate("theme", "peach", "azure")).ok).toBe(true);
      expect(await owner.mutateProjectSetting("autoDeleteSessionDays", "/work/app", 30, 5)).toMatchObject({ ok: false });
      expect(readFileSync(test.settingsFile, "utf8")).toBe(broken);

      const restarted = await test.open();
      try {
        expect(restarted.snapshot()).toMatchObject({ status: { kind: "valid" }, projectStatus: { kind: "malformed", fallback: "defaults" }, config: { theme: "azure" } });
        expect(restarted.snapshot().config.projects["/work/app"]).toBeUndefined();
      } finally { await restarted.dispose(); }

      writeFileSync(test.settingsFile, "auto_delete_session_days = 2\n");
      expect(await owner.refresh()).toMatchObject({ projectStatus: { kind: "valid" }, diagnostics: [], config: { projects: { "/work/app": { auto_delete_session_days: 2 } } } });
    } finally { await owner.dispose(); }
  });

  it.each([
    ["a syntax error", "theme = = 1\n"],
    ["an override of a server that is gone", '[mcp.projects."/work/other".servers.gone]\nenabled = false\n'],
  ])("%s in the account's file leaves the project's file in force, for reads and for writes", async (_fault, broken) => {
    // The override refers to a definition that only a valid account's file gives.
    const test = own(broken, "auto_delete_session_days = 30\n[mcp.servers.shared]\nenabled = false\n");
    const owner = await test.open();
    try {
      expect(owner.snapshot()).toMatchObject({ status: { kind: "malformed", fallback: "defaults" }, projectStatus: { kind: "valid" } });
      expect(owner.snapshot().config.projects).toEqual({ "/work/app": { ...OTHER_DEFAULTS, auto_delete_session_days: 30 } });
      expect((await owner.mutateProjectSetting("autoDeleteSessionDays", "/work/app", 30, 5)).ok).toBe(true);
      expect(owner.snapshot()).toMatchObject({ status: { kind: "malformed" }, config: { projects: { "/work/app": { auto_delete_session_days: 5 } } } });
      expect(readFileSync(test.accountFile, "utf8")).toBe(broken);
    } finally { await owner.dispose(); }
  });

  it("applies a change by hand of the project's file through the periodic check, with one directory watched", async () => {
    const watched: string[] = [];
    const test = own(ACCOUNT, "auto_delete_session_days = 30\n", {
      watch: true,
      watchOptions: { revalidateMs: 1, watchDirectory: (directory) => { watched.push(directory); return { close: () => {} }; } },
    });
    const owner = await test.open();
    const changed = Promise.withResolvers<number | undefined>();
    const stop = owner.subscribe("projects", (snapshot) => { changed.resolve(snapshot.config.projects["/work/app"]?.auto_delete_session_days); });
    try {
      writeFileSync(test.settingsFile, "auto_delete_session_days = 365\n");
      expect(await changed.promise).toBe(365);
      expect(watched).toEqual([dirname(test.accountFile)]);
    } finally { await stop(); await owner.dispose(); }
  });
});
