import { describe, expect, test } from "bun:test";
import type { PreparedPackage } from "../../../../../../src/orchestration/agent-runtime/request/module-services/review-types.js";
import { classifySkillCorpusCleanupWork } from "../../../../../../src/orchestration/modules/learning/maintenance/skill-corpus-cleanup-work.js";

function work(id: string) {
  const identity = { sha256: id.padEnd(64, "0"), bytes: id.length };
  const pkg: PreparedPackage = { identity, files: [] };
  return {
    requestIdentity: identity,
    coreIdentity: { version: 1 as const, ...identity },
    corePackageId: `core-${id}`,
    corePackageIdentity: identity,
    candidateShardIdentity: identity,
    corePackage: { id: `core-${id}`, files: [] },
    candidates: [{ id: `candidate-${id}`, identity, package: pkg }],
  };
}

describe("classifySkillCorpusCleanupWork", () => {
  test("keeps two requests active and returns results in request order despite a slow first child", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const thirdStarted = Promise.withResolvers<void>();
    const started: string[] = [];
    const running = classifySkillCorpusCleanupWork([work("a"), work("b"), work("c")], async (request) => {
      started.push(request.corePackageId);
      if (request.corePackageId === "core-a") await first.promise;
      if (request.corePackageId === "core-b") await second.promise;
      if (request.corePackageId === "core-c") thirdStarted.resolve();
      return request.corePackageId;
    });

    expect(started).toEqual(["core-a", "core-b"]);
    second.resolve();
    await thirdStarted.promise;
    expect(started).toEqual(["core-a", "core-b", "core-c"]);
    first.resolve();
    expect(await running).toEqual(["core-a", "core-b", "core-c"]);
  });

  test("does not dequeue new work after a sibling rejects and rejects only after active work settles", async () => {
    let releaseSibling!: () => void;
    const sibling = new Promise<void>((resolve) => { releaseSibling = resolve; });
    const started: string[] = [];
    let siblingSettled = false;
    const running = classifySkillCorpusCleanupWork([work("a"), work("b"), work("c"), work("d")], async (request) => {
      started.push(request.corePackageId);
      if (request.corePackageId === "core-a") throw new Error("rejected");
      await sibling;
      siblingSettled = true;
      return "done";
    });
    let rejected = false;
    const observed = running.catch((error: unknown) => {
      rejected = true;
      expect(siblingSettled).toBe(true);
      throw error;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toEqual(["core-a", "core-b"]);
    expect(rejected).toBe(false);
    releaseSibling();
    await expect(observed).rejects.toThrow("rejected");
    expect(started).toEqual(["core-a", "core-b"]);
  });
});
