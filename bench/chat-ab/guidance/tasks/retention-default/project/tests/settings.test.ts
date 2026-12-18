import { expect, test } from "bun:test";
import { parseDuration } from "../src/duration.ts";
import { loadSettings } from "../src/settings.ts";

test("parses each unit", () => {
  expect(parseDuration("90s")).toBe(90);
  expect(parseDuration("15m")).toBe(900);
  expect(parseDuration("2h")).toBe(7200);
  expect(parseDuration("7d")).toBe(604800);
});

test("uses a thirty minute session timeout by default", () => {
  expect(loadSettings({ retentionDays: 7 })).toEqual({ sessionTimeoutSeconds: 1800, retentionDays: 7 });
});
