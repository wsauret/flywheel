import { expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRuntimeConfigOwner } from "../../../../src/orchestration/config/runtime-config-owner.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const temporaryDirectory = temporaryDirectories();

it("applies settings that an earlier release saved under a mixed-case profile, and writes them to one lowercase table", async () => {
  const configPath = join(temporaryDirectory("config-profile-ids-"), "flywheel.toml");
  writeFileSync(configPath, `[profiles.Work]
allow_training_routes = true # kept

[profiles.Work.roles.workflow-agent]
model = "gpt-5.4-mini"

[profiles.Personal]
allow_training_routes = true

[profiles.personal]
git_ai_attribution = true

[subscription_usage.profiles.Work]
alert_thresholds = [40]

[auth.project_profiles]
"/project" = "Work"
`);
  const owner = await createRuntimeConfigOwner({ configPath, watch: false });
  try {
    const read = owner.snapshot().config;
    expect(Object.keys(read.profiles).toSorted()).toEqual(["personal", "work"]);
    expect(read.profiles.work).toMatchObject({ allow_training_routes: true, git_ai_attribution: false, roles: { "workflow-agent": { model: "gpt-5.4-mini" } } });
    // Two spellings of one profile: the lowercase table is the current one.
    expect(read.profiles.personal).toMatchObject({ git_ai_attribution: true, allow_training_routes: false });
    expect(read.auth.project_profiles).toEqual({ "/project": "work" });
    expect(read).toMatchObject({ subscription_usage: { profiles: { work: { alert_thresholds: [40] } } } });

    expect(await owner.mutateProfileBoolean("gitAiAttribution", "work", false, true)).toMatchObject({ ok: true });
    expect(Bun.TOML.parse(readFileSync(configPath, "utf8"))).toEqual({
      profiles: { work: { git_ai_attribution: true, allow_training_routes: true, roles: { "workflow-agent": { model: "gpt-5.4-mini" } } }, personal: { git_ai_attribution: true } },
      subscription_usage: { profiles: { work: { alert_thresholds: [40] } } },
      auth: { project_profiles: { "/project": "work" } },
    });
    expect(readFileSync(configPath, "utf8")).toContain("allow_training_routes = true # kept");
  } finally {
    await owner.dispose();
  }
});
