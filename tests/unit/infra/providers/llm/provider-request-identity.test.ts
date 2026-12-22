import { describe, expect, spyOn, test } from "bun:test";
import os from "node:os";
import { readAppVersion } from "../../../../../src/infra/update/distribution/app-version.js";
import {
  ompPassRequestHeaders,
  openCodeGoRequestHeaders,
  openRouterRequestHeaders,
  providerRequestHeaders,
} from "../../../../../src/infra/providers/llm/provider-request-identity.js";

describe("provider request identity", () => {
  test("Every provider request carries the Flywheel user agent with the build version and no OS release", async () => {
    const platform = spyOn(os, "platform").mockReturnValue("linux");
    const release = spyOn(os, "release").mockReturnValue("6.8.0");
    const arch = spyOn(os, "arch").mockReturnValue("x64");
    try {
      expect((await providerRequestHeaders())["User-Agent"]).toBe(`flywheel/${await readAppVersion()} (linux; x64)`);
    } finally {
      platform.mockRestore();
      release.mockRestore();
      arch.mockRestore();
    }
  });

  test("adds OpenRouter application attribution", async () => {
    expect(await openRouterRequestHeaders()).toMatchObject({
      "HTTP-Referer": "https://github.com/wsauret/flywheel",
      "X-Title": "Flywheel",
    });
  });

  test("rejects an OpenCode Go or omp pass request without a stable session identity", async () => {
    await expect(openCodeGoRequestHeaders(undefined)).rejects.toThrow("OpenCode Go requests require a provider session key");
    await expect(ompPassRequestHeaders(undefined)).rejects.toThrow("omp pass requests require a provider session key");
  });
});
