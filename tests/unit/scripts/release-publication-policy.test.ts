/** The release pipeline is the publisher's trust root (ARCH-DISTRIBUTION-007): whatever
 *  `bun run release` publishes is what every installed client trusts and
 *  auto-installs. These tests hold the publication invariants the retired
 *  release workflow used to enforce structurally: the asset set is exact, and
 *  `latest` only ever moves forward. The gh-driven choreography (draft,
 *  verify, publish, delete-on-failure) lives in `scripts/release-publish.ts`
 *  beside these checks. */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { PIN_FILE, publishCloudBase } from "../../../scripts/cloud-base/publish.js";
import { OFFICIAL_RELEASE_REPOSITORY, officialReleaseRefusal, RELEASE_ASSETS, releaseBuildInputs, releaseReportEndpoint } from "../../../scripts/release-contract.js";
import { assetSetViolation, movesLatestForward } from "../../../scripts/release-publish.js";
import { checkMarketplaceCredential, publishExtension } from "../../../scripts/vscode-marketplace.js";
import { temporaryDirectories } from "../../helpers/directories.js";

describe("the cloud base of a release", () => {
  const directory = temporaryDirectories();
  const url = "https://github.com/wsauret/flywheel/actions/runs/123";
  const image = `ghcr.io/wsauret/flywheel-cloud-base@sha256:${"a".repeat(64)}`;
  const digest = "0123456789abcdef";
  const result = `publish\tPublish\t2026-12-27T12:00:00Z FLYWHEEL_CLOUD_BASE ${image} ${Bun.version} ${digest}`;

  test("pins only the image and host from the dispatched run after it succeeds", () => {
    const root = directory("cloud-base-");
    const calls: string[] = [];
    const answers = [url, "", `other step\n${result}\r\n`];
    publishCloudBase(root, (args) => {
      calls.push(args.join(" "));
      return answers.shift()!;
    });
    expect(calls).toEqual([
      "workflow run cloud-base.yml --ref main --repo wsauret/flywheel",
      "run watch 123 --exit-status --repo wsauret/flywheel",
      "run view 123 --log --repo wsauret/flywheel",
    ]);
    expect(JSON.parse(readFileSync(join(root, PIN_FILE), "utf8"))).toEqual({ image, runtime: Bun.version, digest });
  });

  test.each([
    ["another repository", url.replace("wsauret", "other"), "", result, "run URL"],
    ["a failed build", url, "workflow failed", result, "workflow failed"],
    ["no result", url, "", "unrelated", "result"],
    ["two results", url, "", `${result}\n${result}`, "result"],
    ["another image", url, "", result.replace("wsauret", "other"), "result"],
    ["a short image digest", url, "", result.replace("a".repeat(64), "abcd"), "result"],
    ["another runtime", url, "", result.replace(Bun.version, "0.0.1"), "result"],
    ["an invalid host digest", url, "", result.replace(digest, "z".repeat(16)), "result"],
  ])("keeps the pin after %s", async (_case, dispatch, failure, log, reason) => {
    const root = directory("cloud-base-");
    const pin = join(root, PIN_FILE);
    await Bun.write(pin, "previous");
    expect(() => publishCloudBase(root, ([command, action]) => {
      if (command === "workflow") return dispatch;
      if (action === "watch" && failure) throw new Error(failure);
      return log;
    })).toThrow(reason);
    expect(readFileSync(pin, "utf8")).toBe("previous");
  });
});

describe("the extension upload of a release", () => {
  const url = "https://github.com/wsauret/flywheel/actions/runs/123";
  const github = (calls: string[], watch = "") => (args: readonly string[]) => {
    calls.push(args.join(" "));
    if (args[0] === "workflow") return `${url}\n`;
    if (watch !== "") throw new Error(watch);
    return "";
  };

  test("the credential check names no release, so the workflow uploads nothing", () => {
    const calls: string[] = [];
    checkMarketplaceCredential(github(calls));
    expect(calls).toEqual(["workflow run vscode-marketplace.yml --ref main --repo wsauret/flywheel", "run watch 123 --exit-status --repo wsauret/flywheel"]);
    expect(() => checkMarketplaceCredential(github([], "no policy"))).toThrow(`${url} did not succeed: no policy`);
  });

  test("the upload names the public release and ends with its run", () => {
    const calls: string[] = [];
    expect(publishExtension("v1.2.3", github(calls))).toBeUndefined();
    expect(calls).toEqual(["workflow run vscode-marketplace.yml --ref main -f tag=v1.2.3 --repo wsauret/flywheel", "run watch 123 --exit-status --repo wsauret/flywheel"]);
  });

  test("a failed upload says what is public, names the run, and gives one command that retries", () => {
    const failure = publishExtension("v1.2.3", github([], "workflow failed")) ?? "";
    expect(failure).toContain("Flywheel v1.2.3 is public, but the Marketplace is not confirmed to serve its VS Code extension");
    expect(failure).toContain(url);
    expect(failure.split("\n").at(-1)).toEndWith(": bun run publish:extension v1.2.3");
  });

  test("an upload whose workflow never started gives the same retry", () => {
    expect(publishExtension("v1.2.3", () => { throw new Error("no network"); })).toEndWith("bun run publish:extension v1.2.3");
  });
});

describe("the publishable asset set", () => {
  test("accepts the exact set in any order", () => {
    expect(assetSetViolation(RELEASE_ASSETS.toReversed())).toBeUndefined();
  });

  test("refuses a missing asset", () => {
    expect(assetSetViolation(RELEASE_ASSETS.filter((name) => name !== "release.json"))).toContain("not the archive of every target");
  });

  test("refuses an extra asset", () => {
    expect(assetSetViolation([...RELEASE_ASSETS, "perf-evidence.zip"])).toContain("not the archive of every target");
  });

  test("refuses a duplicated asset", () => {
    expect(assetSetViolation([...RELEASE_ASSETS, "release.json"])).toContain("not the archive of every target");
  });

  test("refuses an empty upload", () => {
    expect(assetSetViolation([])).toContain("not the archive of every target");
  });
});

describe("the authority that moves latest", () => {
  test("only moves latest to a strictly newer release", () => {
    expect(movesLatestForward("v0.0.10", "v0.0.9")).toBe(true);
    expect(movesLatestForward("v0.0.9", "v0.0.9")).toBe(false);
    expect(movesLatestForward("v0.0.8", "v0.0.9")).toBe(false);
  });

  test("refuses versions that are not strict semver", () => {
    expect(movesLatestForward("v0.0.3-rc1", "v0.0.2")).toBe(false);
    expect(movesLatestForward("v0.0.3", "latest")).toBe(false);
  });
});

describe("the report endpoint a release build compiles in", () => {
  test("refuses a value that is not an https URL", () => {
    expect(() => releaseReportEndpoint({ FLYWHEEL_RELEASE_REPORT_ENDPOINT: "http://reports.example/reports" })).toThrow("must be an https URL");
    expect(() => releaseReportEndpoint({ FLYWHEEL_RELEASE_REPORT_ENDPOINT: "relay.flywl.sh/reports" })).toThrow("must be an https URL");
  });
});

describe("the publisher inputs a release build compiles in", () => {
  const endpoint = "https://reports.example/reports";

  test("an official release updates from the official repository and must carry the report endpoint", () => {
    expect(releaseBuildInputs({ FLYWHEEL_RELEASE_REPORT_ENDPOINT: endpoint })).toEqual({ updateRepository: OFFICIAL_RELEASE_REPOSITORY, reportEndpoint: endpoint });
    expect(officialReleaseRefusal({ FLYWHEEL_RELEASE_REPORT_ENDPOINT: endpoint })).toBeUndefined();
    expect(officialReleaseRefusal({ FLYWHEEL_REPORT_ENDPOINT: endpoint })).toContain("FLYWHEEL_RELEASE_REPORT_ENDPOINT");
    expect(officialReleaseRefusal({ PUBLIC_REPO: " ", FLYWHEEL_RELEASE_REPORT_ENDPOINT: " " })).toContain("FLYWHEEL_RELEASE_REPORT_ENDPOINT");
  });

  test("a fork's release updates from its own repository and needs no report endpoint", () => {
    expect(releaseBuildInputs({ PUBLIC_REPO: "someone/fork" })).toEqual({ updateRepository: "someone/fork", reportEndpoint: undefined });
    expect(officialReleaseRefusal({ PUBLIC_REPO: "someone/fork" })).toBeUndefined();
  });
});
