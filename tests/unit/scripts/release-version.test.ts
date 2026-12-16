import { describe, expect, test } from "bun:test";
import { compareSemanticVersions, parseSemanticVersion } from "../../../scripts/release-version.js";

describe("release version parsing", () => {
  test("a prerelease is refused", () => {
    for (const input of ["1.2.3-0", "1.2.3-rc.1+build"]) {
      expect(parseSemanticVersion(input)).toBeUndefined();
    }
  });

  test("malformed input is refused", () => {
    for (const input of ["", "1.2", "1.2.3.4", "01.2.3", "1.02.3", "1.2.03", " 1.2.3", "1.2.3 ", "1.2.3+", "1.2.3++a", "+1.2.3", "1.2.-3", "one.two.three", "1.2.3\n", "1.2.3/../4"]) {
      expect(parseSemanticVersion(input)).toBeUndefined();
    }
  });
});

describe("release version ordering", () => {
  test("major outranks minor and minor outranks patch", () => {
    const versions = ["1.0.0", "0.10.0", "0.1.0", "0.0.9"].map((value) => {
      const parsed = parseSemanticVersion(value);
      if (!parsed) throw new Error(`Invalid release version: ${value}`);
      return parsed;
    });
    expect(versions.sort(compareSemanticVersions).map((version) => version.canonical)).toEqual(["0.0.9", "0.1.0", "0.10.0", "1.0.0"]);
  });

  test("a leading v and build metadata are ignored for ordering", () => {
    const plain = parseSemanticVersion("1.2.3");
    const decorated = parseSemanticVersion("v1.2.3+build.9");
    expect(decorated).toEqual({ major: 1, minor: 2, patch: 3, canonical: "1.2.3" });
    if (!plain || !decorated) throw new Error("Expected two valid release versions");
    expect(compareSemanticVersions(plain, decorated)).toBe(0);
  });
});
