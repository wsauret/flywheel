import { describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyEnvOverrides, profileRoleSettings } from "../../../../src/orchestration/config/env.js";
import { loadConfig } from "../../../../src/orchestration/config/loader.js";
import { temporaryDirectories } from "../../../helpers/directories.js";

const temporary = temporaryDirectories();

describe("applyEnvOverrides integer boundary", () => {
  it("rejects a negative value at the boundary with the variable named", () => {
    const result = applyEnvOverrides({ FLYWHEEL_BUDGET_MAX_TOKENS: "-1" });
    expect(result.errors).toEqual(["FLYWHEEL_BUDGET_MAX_TOKENS must be a non-negative integer"]);
    expect(result.overrides.budget?.max_tokens).toBeUndefined();
  });
});

describe("FLYWHEEL_DISABLE_AUTOUPDATE", () => {
  it("inverts a documented true value into a disabled auto-install", () => {
    for (const raw of ["1", "true"]) {
      const result = applyEnvOverrides({ FLYWHEEL_DISABLE_AUTOUPDATE: raw });
      expect(result.errors).toEqual([]);
      expect(result.overrides.updates?.auto_install).toBe(false);
    }
  });

  it("leaves the durable setting alone on a false value rather than enabling it", () => {
    for (const raw of ["0", "false"]) {
      const result = applyEnvOverrides({ FLYWHEEL_DISABLE_AUTOUPDATE: raw });
      expect(result.errors).toEqual([]);
      expect(result.overrides.updates?.auto_install).toBeUndefined();
    }
  });

  it("rejects any other value at the boundary with the variable named", () => {
    const result = applyEnvOverrides({ FLYWHEEL_DISABLE_AUTOUPDATE: "yes" });
    expect(result.errors).toEqual(["FLYWHEEL_DISABLE_AUTOUPDATE must be one of 1, 0, true, false"]);
    expect(result.overrides.updates).toBeUndefined();
  });

});

describe("config env role overrides", () => {
  it("supports role-specific model and effort overrides", () => {
    const env = {
      FLYWHEEL_CHAT_MODEL: "claude-fable-5-1",
      FLYWHEEL_CHAT_EFFORT: "adaptive",
      FLYWHEEL_WORKFLOW_AGENT_MODEL: "gpt-6-1-sol",
      FLYWHEEL_WORKFLOW_AGENT_EFFORT: "low",
      FLYWHEEL_PROACTIVE_COMPACTION_THRESHOLD: "300000",
    };
    const { config } = loadConfig(undefined, env);

    const roles = profileRoleSettings(config.profiles.personal?.roles, env);
    expect(roles.chat).toMatchObject({ model: "claude-fable-5.1", effort: "adaptive" });
    expect(roles["workflow-agent"]).toMatchObject({ model: "gpt-6.1-sol", effort: "low" });
    expect(config.profiles).toEqual({});
    expect(config.proactive_compaction_threshold).toBe(300_000);
  });
});

describe("role table and attempt-limit variables", () => {
  it("writes workflow.max_attempts from its variable", () => {
    expect(loadConfig(undefined, { FLYWHEEL_WORKFLOW_MAX_ATTEMPTS: "80" }).config.workflow.max_attempts).toBe(80);
  });

  it("names a role table key under its current id", () => {
    const roles = profileRoleSettings({}, { FLYWHEEL_ROLES: JSON.stringify({
      "step-agent": { model: "gpt-6.1-sol" }, shipper: { effort: "low" }, "skill-review": { effort: "medium" },
      "step.fly.implement": { effort: "high" }, "step.fly.implement.agent.reviewer": { effort: "low" },
    }) });
    expect(roles).toEqual({
      "workflow-agent": { model: "gpt-6.1-sol" }, ship: { effort: "low" }, "learning-review": { effort: "medium" },
      "brief.fly.implement": { effort: "high" }, "brief.fly.implement.persona.reviewer": { effort: "low" },
    });
    const mixed = profileRoleSettings({}, { FLYWHEEL_ROLES: JSON.stringify({
      "workflow-agent": { model: "gpt-6.1-sol" }, "step-agent": { model: "gpt-6-luna" },
    }) });
    expect(mixed).toEqual({ "workflow-agent": { model: "gpt-6.1-sol" } });
  });
});

describe("FLYWHEEL_ROLES", () => {
  const file = (dir: string) => {
    const path = join(dir, "flywheel.toml");
    writeFileSync(path, [
      "[profiles.personal.roles.workflow-agent]", "model = \"gpt-6-1-sol\"", "effort = \"high\"",
      "[profiles.personal.roles.reviewer]", "model = \"gpt-6-1-sol\"",
      "[profiles.work.roles.workflow-agent]", "model = \"claude-fable-5-1\"",
    ].join("\n"));
    return path;
  };

  it("replaces file roles with the table, then applies single-role overrides and leaves unnamed roles on defaults", () => {
    const path = file(temporary("roles-env-"));
    const before = readFileSync(path, "utf8");
    const env = {
      FLYWHEEL_ROLES: JSON.stringify({
        "workflow-agent": { model: "claude-opus-5-5", effort: "medium" },
        "subagent-summary": { model: "gpt-6-luna" },
        chat: { model: "claude-opus-5-5", effort: "high" },
      }),
      FLYWHEEL_CHAT_EFFORT: "low",
    };
    const { config } = loadConfig(path, env);
    const expected = {
      "workflow-agent": { model: "claude-opus-5.5", effort: "medium" },
      chat: { model: "claude-opus-5.5", effort: "low" },
    } satisfies ReturnType<typeof profileRoleSettings>;
    expect(profileRoleSettings(config.profiles.work?.roles, env)).toEqual(expected);
    expect(profileRoleSettings(config.profiles.personal?.roles, env)).toEqual(expected);
    expect(config.profiles.work?.roles).toEqual({ "workflow-agent": { model: "claude-fable-5.1" } });
    expect(config.profiles.personal?.roles.reviewer?.model).toBe("gpt-6.1-sol");
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("reads a speed that v0.1.7 took among the provider options as the role's own", () => {
    const env = { FLYWHEEL_ROLES: JSON.stringify({
      chat: { model: "gpt-6-luna", provider_options: { openai: { speed: "fast", text_verbosity: "low" } } },
    }) };
    expect(profileRoleSettings({}, env)).toEqual({
      chat: { model: "gpt-6-luna", speed: "fast", provider_options: { openai: { text_verbosity: "low" } } },
    });
  });

  it.each([
    ["not JSON", "FLYWHEEL_ROLES must be a JSON object"],
    [JSON.stringify({ chat: { model: "claude-sonnet-5-5", temperature: 1 } }), "FLYWHEEL_ROLES must map role ids to objects with only model, effort, speed, and provider_options"],
    [JSON.stringify({ chat: { effort: "extreme" } }), "FLYWHEEL_ROLES must map role ids to objects with only model, effort, speed, and provider_options"],
    [JSON.stringify({ "no-such-role": {} }), "FLYWHEEL_ROLES names unknown role id(s): no-such-role"],
  ])("refuses %s with the variable named", (value, message) => {
    expect(applyEnvOverrides({ FLYWHEEL_ROLES: value }).errors).toEqual([message]);
  });
});
