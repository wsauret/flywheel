import { describe, expect, spyOn, test } from "bun:test";
import { POSIX_FAILURE_STAGING } from "../../../helpers/posix-failure-staging.js";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AuthProfileManager } from "../../../../src/orchestration/auth/auth-profile-manager.js";
import { AuthProfileStore } from "../../../../src/infra/providers/auth/store/auth-profile-store.js";
import type { ContainedDirectory } from "../../../../src/infra/platform/files/descriptor-directory/descriptor-directory-contract.js";
import { heldDirectoryPrototype } from "../../../helpers/contained-directory-spies.js";
import { authDir, projectSettingsFile } from "../../../../src/infra/platform/files/paths.js";
import { projectEntryDir } from "../../../../src/infra/platform/files/project-state-directory.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

describe("AuthProfileManager", () => {
  test("renames a display name without changing stable references or the directory id", async () => {
    const root = temporaryDirectory("auth-profile-manager-");
    const projectRoot = join(root, "project");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot, env: {} });

    await manager.create("Work Account");
    expect((await manager.bind("work-account")).ok).toBe(true);
    await manager.rename("work-account", "Personal Work");

    expect(await manager.resolve()).toMatchObject({ id: "work-account", displayName: "Personal Work", source: "project", projectBinding: "work-account" });
    expect(existsSync(authDir(root, "work-account"))).toBe(true);
    expect(JSON.parse(readFileSync(join(authDir(root, "work-account"), "profile.json"), "utf8"))).toEqual({ displayName: "Personal Work" });
  });

  test("slugifies new ids and appends a suffix for empty or colliding slugs", async () => {
    const root = temporaryDirectory("auth-profile-manager-create-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });

    await manager.create("Work Account");
    await manager.create("work-account!");
    await manager.create("!!!");

    expect((await manager.resolve()).availableProfiles).toEqual([
      { id: "default", displayName: "Default" },
      { id: "-2", displayName: "!!!" },
      { id: "work-account", displayName: "Work Account" },
      { id: "work-account-2", displayName: "work-account!" },
    ]);
  });

  test("rejects case-insensitive display-name duplicates on create and rename", async () => {
    const root = temporaryDirectory("auth-profile-manager-conflict-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await manager.create("Work");
    await manager.create("Personal");

    await expect(manager.create("WORK")).rejects.toMatchObject({ _tag: "AuthProfileDisplayNameConflictError", displayName: "WORK" });
    await expect(manager.rename("personal", "wOrK")).rejects.toThrow('auth profile display name already exists: wOrK');
  });

  test("locks environment selection by exact id before display name without changing the sticky profile", async () => {
    const root = temporaryDirectory("auth-profile-manager-env-");
    const setup = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await setup.create("Work Account");
    await setup.create("work-account");

    const byDisplayName = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: { FLYWHEEL_AUTH_PROFILE: "WORK-ACCOUNT" } });
    expect(await byDisplayName.resolve()).toMatchObject({ id: "work-account-2", displayName: "work-account", source: "environment" });
    await expect(byDisplayName.delete("work-account-2", undefined, "work-account")).rejects.toThrow("cannot delete the environment-selected auth profile");

    await setup.select("work-account-2");
    const byId = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: { FLYWHEEL_AUTH_PROFILE: "work-account" } });
    await expect(byId.select("work-account-2")).rejects.toThrow("environment-selected");
    await expect(byId.delete("work-account", undefined, "work-account-2")).rejects.toThrow("cannot delete the environment-selected auth profile");
    expect(await byId.resolve()).toMatchObject({ id: "work-account", displayName: "Work Account", persistedId: "work-account-2", source: "environment" });

  });

  test.each([
    ["sticky", {}, "Work", ""],
    ["project", {}, undefined, "Work"],
    ["environment", { FLYWHEEL_AUTH_PROFILE: "Work" }, undefined, ""],
  ] as const)("resolves a %s selection recorded in another case to the one lowercase id", async (source, env, sticky, bound) => {
    for (const directory of ["Work", "work"]) {
      const root = temporaryDirectory("auth-profile-manager-case-");
      const projectRoot = join(root, "project");
      mkdirSync(join(root, "auth", "profiles", directory), { recursive: true, mode: 0o700 });
      writeFileSync(join(root, "auth", "profiles", directory, "profile.json"), JSON.stringify({ displayName: "Day job" }));
      if (sticky !== undefined) writeFileSync(join(root, "auth", ".active-profile"), sticky);
      if (bound !== "") writeFileSync(join(root, "flywheel.toml"), `[auth.project_profiles]\n${JSON.stringify(projectRoot)} = "${bound}"\n`);
      const manager = new AuthProfileManager({ userDataRoot: root, projectRoot, env });

      expect(await manager.resolve()).toMatchObject({ id: "work", displayName: "Day job", source, directory: join(root, "auth", "profiles", directory) });
      expect(manager.inspect().directory).toBe(join(root, "auth", "profiles", directory));
      if (source !== "project") continue;
      expect((await manager.unbind()).ok).toBe(true);
      expect(manager.inspect().projectBinding).toBeUndefined();
    }
  });

  test("allocates no id that a renamed mixed-case profile or its settings already hold", async () => {
    const root = temporaryDirectory("auth-profile-manager-case-create-");
    mkdirSync(join(root, "auth", "profiles", "Work"), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, "flywheel.toml"), "[profiles.Personal]\nallow_training_routes = true\n");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await manager.rename("Work", "Day job");

    expect(await manager.create("Work")).toBe("work-2");
    expect(await manager.create("Personal")).toBe("personal-2");
    // The name that the person sees wins over the id of a profile that they renamed.
    expect(new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: { FLYWHEEL_AUTH_PROFILE: "Work" } }).inspect().id).toBe("work-2");
  });

  test("keeps invalid environment selectors on the existing missing-profile error path", async () => {
    const root = temporaryDirectory("auth-profile-manager-env-missing-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: { FLYWHEEL_AUTH_PROFILE: "Missing Profile" } });

    expect(await manager.resolve()).toMatchObject({ id: "missing profile", displayName: "Missing Profile", source: "environment" });
    await expect(manager.acquireAccess({ createDefault: true })).rejects.toThrow("auth profile does not exist: missing profile");
  });

  test("materializes the implicit default that an environment selector names by its display name", async () => {
    const root = temporaryDirectory("auth-profile-manager-env-default-");
    await new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} }).create("Work");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: { FLYWHEEL_AUTH_PROFILE: "Default" } });

    const access = await manager.acquireAccess({ createDefault: true });
    access.close();

    expect(existsSync(authDir(root, "default"))).toBe(true);
    expect(await manager.resolve()).toMatchObject({ id: "default", displayName: "Default", source: "environment" });
  });

  test("materializes only the implicit default when startup requests it", async () => {
    const root = temporaryDirectory("auth-profile-manager-first-run-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });

    const access = await manager.acquireAccess({ createDefault: true });
    access.close();
    const reopened = await manager.acquireAccess();
    reopened.close();

    expect(existsSync(authDir(root, "default"))).toBe(true);
    expect(await manager.resolve()).toMatchObject({ id: "default", source: "default" });
  });

  interface ProjectProfiles { readonly [projectRoot: string]: string }
  test("resolves project bindings from the injected runtime config snapshot", async () => {
    const root = temporaryDirectory("auth-profile-manager-runtime-config-");
    const projectRoot = join(root, "project");
    let projectProfiles: ProjectProfiles = { [projectRoot]: "work" };
    const manager = new AuthProfileManager({
      userDataRoot: root,
      projectRoot,
      env: {},
      config: () => ({ auth: { project_profiles: projectProfiles } }),
    });
    await manager.create("Work");
    await manager.create("Personal");

    expect(await manager.resolve()).toMatchObject({ id: "work", source: "project" });
    projectProfiles = { [projectRoot]: "personal" };
    expect(await manager.resolve()).toMatchObject({ id: "personal", source: "project" });
  });

  test("creating a profile preserves sticky selection, but binding its id overrides subsequent selections", async () => {
    const root = temporaryDirectory("auth-profile-manager-create-selection-");
    const projectRoot = join(root, "project");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot, env: {} });

    await manager.create("Existing");
    await manager.select("existing");
    expect((await manager.resolve()).availableProfiles).toEqual([{ id: "existing", displayName: "Existing" }]);
    expect(await manager.create("New Profile")).toBe("new-profile");

    expect(await manager.resolve()).toMatchObject({ id: "existing", source: "sticky" });
    expect((await manager.bind("new-profile")).ok).toBe(true);
    await manager.create("Personal");
    await manager.select("personal");
    expect(await manager.resolve()).toMatchObject({ id: "new-profile", source: "project", projectBinding: "new-profile" });
  });

  test("cleans bindings and moves sticky selection before deleting a profile", async () => {
    const root = temporaryDirectory("auth-profile-manager-delete-");
    const projectRoot = join(root, "project");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot, env: {} });
    await manager.create("Work");
    await manager.create("Personal");
    await manager.select("work");
    expect((await manager.bind("work")).ok).toBe(true);
    const other = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "other-project"), env: {} });
    expect((await other.bind("work")).ok).toBe(true);

    expect((await manager.delete("work", undefined, "personal")).ok).toBe(true);
    expect(await manager.resolve()).toMatchObject({ id: "personal", source: "project", projectBinding: "personal" });
    expect((await new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "other-project"), env: {} }).resolve()).projectBinding).toBe("personal");
    const access = await manager.acquireAccess();
    access.close();
  });

  test("runs pre-remove only after durable binding repair and before directory removal", async () => {
    const root = temporaryDirectory("auth-profile-manager-pre-remove-");
    const projectRoot = join(root, "project");
    const observations: Array<{ bindingRemoved: boolean; directoryExists: boolean }> = [];
    const manager = new AuthProfileManager({
      userDataRoot: root,
      projectRoot,
      env: {},
    });
    await manager.create("Work");
    expect((await manager.bind("work")).ok).toBe(true);

    expect((await manager.delete("work", async (id) => {
      observations.push({
        bindingRemoved: !readFileSync(join(root, "flywheel.toml"), "utf8").includes(' = "work"'),
        directoryExists: existsSync(authDir(root, id)),
      });
      return () => {};
    }, null)).ok).toBe(true);
    expect(observations).toEqual([{ bindingRemoved: true, directoryExists: true }]);
    expect(existsSync(authDir(root, "work"))).toBe(false);
  });

  test("clears the sole custom and Default profiles into distinct clean identities", async () => {
    const root = temporaryDirectory("auth-profile-manager-delete-last-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await manager.create("Work");
    await manager.select("work");
    expect((await manager.delete("work", undefined, null)).ok).toBe(true);

    const access = await manager.acquireAccess({ createDefault: true });
    access.close();
    expect(existsSync(authDir(root, "default"))).toBe(true);
    writeFileSync(join(authDir(root, "default"), "auth.json"), '{"old":"credential"}');
    expect((await manager.delete("default", undefined, null)).ok).toBe(true);
    const cleared = await manager.resolve();
    expect(cleared.id).not.toBe("default");
    expect(cleared.availableProfiles).toEqual([{ id: cleared.id, displayName: "Default" }]);
    expect(existsSync(join(cleared.directory, "auth.json"))).toBe(false);
    expect((await manager.delete(cleared.id, undefined, null)).ok).toBe(true);
    expect((await manager.resolve()).id).not.toBe(cleared.id);
  });

  test.skipIf(!POSIX_FAILURE_STAGING)("keeps the profile when binding removal reaches a durability error", async () => {
    const fs = await import("node:fs");
    const root = temporaryDirectory("auth-profile-manager-delete-durability-");
    const configPath = join(root, "config", "flywheel.toml");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), configPath, env: {} });
    await manager.create("Work");
    await manager.select("work");
    expect((await manager.bind("work")).ok).toBe(true);
    const original = fs.fsyncSync;
    let failed = false;
    const fsync = spyOn(fs, "fsyncSync").mockImplementation((fd) => {
      const published = fs.fstatSync(fd).isDirectory() && !fs.readFileSync(configPath, "utf8").includes(' = "work"');
      if (published && !failed) {
        failed = true;
        throw new Error("directory sync boom");
      }
      return original(fd);
    });
    try {
      const result = await manager.delete("work", undefined, null);
      expect(result.ok).toBe(false);
      expect(existsSync(authDir(root, "work"))).toBe(true);
    } finally {
      fsync.mockRestore();
    }
  });

  test("removes multiline project bindings before deleting a profile", async () => {
    const root = temporaryDirectory("auth-profile-manager-delete-multiline-");
    const configPath = join(root, "config", "flywheel.toml");
    const projectRoot = join(root, "project");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot, configPath, env: {} });
    await manager.create("Work");
    mkdirSync(join(root, "config"), { recursive: true });
    // A TOML basic string escapes backslashes, and a Windows project root is
    // full of them. JSON escaping matches TOML's for every character a path can
    // hold, so this composes the key the config writer would have written.
    writeFileSync(configPath, `[auth.project_profiles]\n${JSON.stringify(projectRoot)} = """\\\nwork\\\n"""\n`);

    expect((await manager.delete("work", undefined, null)).ok).toBe(true);
    expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toMatchObject({ auth: { project_profiles: { [projectRoot]: "default" } } });
  });

  test("keeps a committed successor and retries exact-source cleanup when config publication fails", async () => {
    const root = temporaryDirectory("auth-profile-manager-delete-config-failure-");
    const projectRoot = join(root, "project");
    const configDirectory = join(root, "config");
    const configPath = join(configDirectory, "flywheel.toml");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot, configPath, env: {} });
    await manager.create("Work");
    await manager.create("Personal");
    await manager.select("work");
    expect((await manager.bind("work")).ok).toBe(true);
    const heldConfigDirectory = join(root, "held-config");
    renameSync(configDirectory, heldConfigDirectory);
    writeFileSync(configDirectory, "not a directory");

    let preRemoveCalls = 0;
    const result = await manager.delete("work", async () => { preRemoveCalls += 1; return () => {}; }, "personal");

    unlinkSync(configDirectory);
    renameSync(heldConfigDirectory, configDirectory);
    expect(result.ok).toBe(false);
    expect(existsSync(authDir(root, "work"))).toBe(true);
    expect(await manager.resolve()).toMatchObject({ id: "personal", source: "project", projectBinding: "personal", retirements: { work: "personal" } });
    expect(preRemoveCalls).toBe(0);
    expect((await manager.delete("work", undefined, "personal")).ok).toBe(true);
    expect(existsSync(authDir(root, "work"))).toBe(false);
    expect(existsSync(authDir(root, "personal"))).toBe(true);
  });

  test("previews real survivors, requires a choice for many, and refuses a stale exact choice", async () => {
    const root = temporaryDirectory("auth-profile-manager-choice-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await manager.create("Work");
    expect(await manager.previewDelete("work")).toMatchObject({ kind: "fresh-default" });
    const configPath = join(root, "flywheel.toml");
    const sourceConfig = '[profiles.work]\nauto_enable_new_models = false\n';
    writeFileSync(configPath, sourceConfig);
    await manager.create("Personal");
    await expect(manager.delete("work", undefined, null)).rejects.toThrow("preview changed");
    expect(readFileSync(configPath, "utf8")).toBe(sourceConfig);
    expect(manager.inspect().retirements).toEqual({});
    expect(await manager.previewDelete("work")).toMatchObject({ kind: "automatic", successor: { id: "personal", displayName: "Personal" } });
    await manager.create("Other");
    expect(await manager.previewDelete("work")).toMatchObject({ kind: "choose", candidates: [{ id: "other" }, { id: "personal" }] });
    await expect(manager.delete("work", undefined, null)).rejects.toThrow("choose");
    await manager.delete("personal", undefined, "other");
    await expect(manager.delete("work", undefined, "personal")).rejects.toThrow("destination does not exist");
    expect(readFileSync(configPath, "utf8")).toContain(sourceConfig);
    expect((await manager.delete("work", undefined, "other")).successorId).toBe("other");
    expect(manager.inspect().retirements).toEqual({ personal: "other", work: "other" });
  });

  test("flattens historical transfers and never allocates retired or configured ids", async () => {
    const root = temporaryDirectory("auth-profile-manager-history-");
    const configPath = join(root, "flywheel.toml");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    writeFileSync(configPath, '[profiles.work]\nauto_enable_new_models = false\n');
    expect(await manager.create("Work")).toBe("work-2");
    await manager.create("Personal");
    await manager.delete("work-2", undefined, "personal");
    expect(await manager.create("Work")).toBe("work-3");
    await manager.delete("personal", undefined, "work-3");
    expect(manager.inspect().retirements).toEqual({ "work-2": "work-3", personal: "work-3" });
    const stale = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {}, config: () => ({ auth: { project_profiles: { [join(root, "project")]: "work-2" } } }) });
    expect(stale.inspect()).toMatchObject({ id: "work-3", persistedId: "work-3" });
  });

  test.each([
    '[profiles.work]\nauto_enable_new_models = false\n[profiles.work.providers.copilot]\nmax_requests_per_minute = 9\n',
    '[profiles]\nwork = { auto_enable_new_models = false, providers = { copilot = { max_requests_per_minute = 9 } } }\n',
    'profiles.work.auto_enable_new_models = false\nprofiles.work.providers.copilot.max_requests_per_minute = 9\n',
  ])("removes the complete source config without inheriting it or rewriting unrelated TOML: %s", async (settings) => {
    const root = temporaryDirectory("auth-profile-manager-settings-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await manager.create("Work");
    const configPath = join(root, "flywheel.toml");
    const untouched = '# Keep this exact comment\n[profiles.unrelated]\nauto_enable_new_models = true # keep\n';
    writeFileSync(configPath, `${settings}${untouched}`);
    const result = await manager.delete("work", undefined, null);
    expect(result.ok).toBe(true);
    expect(readFileSync(configPath, "utf8")).toContain(untouched);
    const parsed = Bun.TOML.parse(readFileSync(configPath, "utf8"));
    if (parsed === null || typeof parsed !== "object" || !("profiles" in parsed)) throw new Error("expected profile settings");
    expect(parsed.profiles).toEqual({ unrelated: { auto_enable_new_models: true } });
    expect(result.successorId).toBe("default");
  });

  test.each([0, 1, 2])("clears implicit Default with %i stored survivors only on request", async (survivors) => {
    const root = temporaryDirectory("auth-profile-manager-synthetic-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    expect(manager.inspect().availableProfiles).toEqual([{ id: "default", displayName: "Default" }]);
    expect(existsSync(authDir(root, "default"))).toBe(false);
    for (let i = 0; i < survivors; i++) await manager.create(`Survivor ${i}`);
    expect(manager.inspect().availableProfiles).toContainEqual({ id: "default", displayName: "Default" });
    const locked = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: { FLYWHEEL_AUTH_PROFILE: "Default" } });
    await expect(locked.previewDelete("default")).rejects.toThrow("cannot delete the environment-selected auth profile");
    expect((await manager.previewDelete("default")).kind).toBe(survivors === 0 ? "fresh-default" : survivors === 1 ? "automatic" : "choose");
    const successor = survivors === 0 ? "default-2" : "survivor-0";
    expect((await manager.delete("default", undefined, survivors === 0 ? null : successor)).successorId).toBe(successor);
    expect(manager.inspect().availableProfiles).not.toContainEqual({ id: "default", displayName: "Default" });
    await expect(manager.previewDelete("default")).rejects.toThrow("does not exist");
  });

  test("removes an unpublished fresh destination on failure before ledger publication", async () => {
    const root = temporaryDirectory("auth-profile-manager-before-commit-");
    const store = new AuthProfileStore(root);
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {}, store });
    await manager.create("Default");
    const original = heldDirectoryPrototype().writeFile;
    const write = spyOn(heldDirectoryPrototype(), "writeFile").mockImplementation(function (this: ContainedDirectory, name, content) {
      if (name === ".profile-retirements.json") throw new Error("ledger write failed");
      return original.call(this, name, content);
    });
    try {
      await expect(manager.delete("default", undefined, null)).rejects.toThrow("ledger write failed");
    } finally {
      write.mockRestore();
    }
    expect(store.inspect().profiles).toEqual([{ id: "default", displayName: "Default" }]);
    expect(store.inspect().retirements).toEqual({});
    expect(existsSync(authDir(root, "default-2"))).toBe(false);
  });

  test("keeps the fresh successor after ledger publication and retries physical cleanup", async () => {
    const root = temporaryDirectory("auth-profile-manager-after-commit-");
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: join(root, "project"), env: {} });
    await manager.create("Default");
    const original = heldDirectoryPrototype().writeFile;
    const write = spyOn(heldDirectoryPrototype(), "writeFile").mockImplementation(function (this: ContainedDirectory, name, content) {
      const result = original.call(this, name, content);
      return name === ".profile-retirements.json" ? new Error("ledger directory sync failed") : result;
    });
    try {
      await expect(manager.delete("default", undefined, null)).rejects.toThrow("ledger directory sync failed");
    } finally {
      write.mockRestore();
    }
    expect(manager.inspect()).toMatchObject({ id: "default-2", availableProfiles: [{ id: "default-2" }], retirements: { default: "default-2" } });
    const remove = spyOn(heldDirectoryPrototype(), "removeTree").mockImplementation(() => { throw new Error("remove failed"); });
    try {
      await expect(manager.delete("default", undefined, null)).rejects.toThrow("remove failed");
    } finally {
      remove.mockRestore();
    }
    expect(existsSync(authDir(root, "default-2"))).toBe(true);
    await expect(manager.delete("default", async () => { throw new Error("preRemove failed"); }, "default-2")).rejects.toThrow("preRemove failed");
    expect(existsSync(authDir(root, "default"))).toBe(true);
    await manager.create("Successor");
    await manager.delete("default-2", undefined, "successor");
    await manager.create("Other");
    await expect(manager.delete("default", undefined, "other")).rejects.toThrow("already committed");
    expect(await manager.delete("default", undefined, "default-2")).toMatchObject({ successorId: "successor", createdDefault: false });
    expect(manager.inspect().retirements).toEqual({ default: "successor", "default-2": "successor" });
    expect(existsSync(authDir(root, "default"))).toBe(false);
  });

  test("keeps the binding of a project with its own settings file there, and follows a transfer of the bound profile without a write", async () => {
    const root = join(temporaryDirectory("auth-profile-manager-own-"), ".flywheel");
    const settingsDir = projectEntryDir(root, "app-1");
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    const settings = projectSettingsFile(settingsDir);
    const account = '[auth.project_profiles]\n"/work/app" = "personal"\n"/work/other" = "work"\n';
    writeFileSync(join(root, "flywheel.toml"), account);
    const manager = new AuthProfileManager({ userDataRoot: root, projectRoot: "/work/app", settingsDir, env: {} });
    await manager.create("Work");
    await manager.create("Personal");
    expect(manager.inspect().projectBinding).toBeUndefined();

    expect((await manager.bind("work")).ok).toBe(true);
    expect(readFileSync(settings, "utf8")).toBe('auth_profile = "work"\n');
    expect(readFileSync(join(root, "flywheel.toml"), "utf8")).toBe(account);

    expect((await manager.delete("work", undefined, "personal")).ok).toBe(true);
    expect(readFileSync(settings, "utf8")).toBe('auth_profile = "work"\n');
    expect(readFileSync(join(root, "flywheel.toml"), "utf8")).toBe(account.replace('"/work/other" = "work"', '"/work/other" = "personal"'));
    expect(await manager.resolve()).toMatchObject({ id: "personal", source: "project", projectBinding: "personal" });

    expect((await manager.unbind()).ok).toBe(true);
    expect(readFileSync(settings, "utf8")).toBe("");
    writeFileSync(settings, "auth_profile = = 1\n");
    const refused = await manager.bind("personal");
    expect(refused.ok ? "" : refused.error.message).toContain(settings);
    expect(readFileSync(settings, "utf8")).toBe("auth_profile = = 1\n");
  });
});
