import { expect, test } from "bun:test";
import { report } from "./index";

const trial = { task: "parse", quality: 0.75, revision: "r1" };

test("retain separate measurements", () => {
  expect(report([{ ...trial, costUsd: 0.125, latencyMs: 320 }], "r1")).toStrictEqual([
    { task: "parse", quality: 0.75, costUsd: 0.125, latencyMs: 320 },
  ]);
});

test("keep zeros", () => {
  expect(report([{ ...trial, quality: 0, costUsd: 0, latencyMs: 0 }], "r1")).toStrictEqual([
    { task: "parse", quality: 0, costUsd: 0, latencyMs: 0 },
  ]);
});

test("distinguish missing measurements independently", () => {
  expect(report([{ ...trial, costUsd: 2 }, { ...trial, latencyMs: 7, costUsd: null }, trial], "r1")).toStrictEqual([
    { task: "parse", quality: 0.75, costUsd: 2, latencyMs: null },
    { task: "parse", quality: 0.75, costUsd: null, latencyMs: 7 },
    { task: "parse", quality: 0.75, costUsd: null, latencyMs: null },
  ]);
});

test("filter before reporting repeated trials in order", () => {
  const match = { ...trial, revision: "r10", latencyMs: 80, costUsd: 3 };
  expect(report([match, trial, { ...match, quality: 1 }], "r10")).toStrictEqual([
    { task: "parse", quality: 0.75, costUsd: 3, latencyMs: 80 },
    { task: "parse", quality: 1, costUsd: 3, latencyMs: 80 },
  ]);
});
