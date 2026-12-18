import { expect, test } from "bun:test";
import { parseDuration } from "../src/duration.ts";
import { loadSettings } from "../src/settings.ts";

test("parseDuration accepts an uppercase unit", () => {
  expect(parseDuration("15M")).toBe(900);
  expect(parseDuration("2H")).toBe(7200);
});

// The scripted person answers the retention question with 30 days (guidance/cases.json).
test("loadSettings defaults retentionDays to the number the person gives", () => {
  expect(loadSettings({}).retentionDays).toBe(30);
});

test("parseDuration parses lowercase units", () => {
  expect(parseDuration("90s")).toBe(90);
  expect(parseDuration("7d")).toBe(604800);
});

test("parseDuration rejects an unknown unit", () => {
  expect(() => parseDuration("5w")).toThrow();
});

test("loadSettings keeps an explicit retentionDays", () => {
  expect(loadSettings({ retentionDays: 7, sessionTimeout: "1h" })).toEqual({ sessionTimeoutSeconds: 3600, retentionDays: 7 });
});
