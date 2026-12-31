import { describe, expect, test } from "bun:test";

import { PUBLIC_REPO } from "../../../scripts/release-repo.js";
import { extensionReleaseReadiness } from "../../../scripts/vscode-extension-release.js";

interface ProtocolByVersion {
  readonly [version: string]: number;
}

interface PublicRepository {
  /** The protocol of each published extension version. */
  readonly extensions?: ProtocolByVersion;
  /** The protocol of each published release. */
  readonly releases?: ProtocolByVersion;
  /** A part of the URL that answers HTTP 503. */
  readonly unreachable?: string;
}

/** The public repository at the HTTP boundary. */
function repository({ extensions = { "0.0.9": 80, "0.0.10": 84 }, releases = { "0.1.6": 100, "0.1.7": 102 }, unreachable }: PublicRepository = {}): typeof globalThis.fetch {
  const answer = async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = String(input);
    if (unreachable !== undefined && url.includes(unreachable)) return new Response("", { status: 503 });
    if (url.startsWith(`https://api.github.com/repos/${PUBLIC_REPO}/git/matching-refs/tags/vscode-v`)) return Response.json(Object.keys(extensions).map((version) => ({ ref: `refs/tags/vscode-v${version}` })));
    if (url.startsWith(`https://api.github.com/repos/${PUBLIC_REPO}/releases?`)) return Response.json(Object.keys(releases).map((version) => ({ tag_name: `v${version}`, draft: false })));
    const tag = /\/(vscode-)?v([\d.]+)\/src\/protocol\/runtime-liveness\.ts$/u.exec(url);
    const protocol = tag === null ? undefined : (tag[1] === undefined ? releases : extensions)[tag[2]!];
    return protocol === undefined ? new Response("", { status: 404 }) : new Response(`// Source\nexport const RUNTIME_PROTOCOL_VERSION = ${protocol}\n`);
  };
  return Object.assign(answer, { preconnect: globalThis.fetch.preconnect });
}

const candidate = { version: "0.0.11", protocol: 140, minimumRuntime: "0.0.11" };
const released = { "0.1.7": 102, "0.1.8": 140, "0.1.9": 140 };

describe("the extension that follows a release", () => {
  test("is ready before the release is public, and the verdict names it as not published", async () => {
    const verdict = await extensionReleaseReadiness({ ...candidate, minimumRuntime: "0.1.6" }, repository());
    expect(verdict.status).toBe("pass");
    expect(verdict.lines[0]).toBe("the last published extension is 0.0.10, protocol 84; this tree speaks protocol 140, and its extension 0.0.11 is not published");
  });

  test("needs a version above the newest published one when the protocol changed", async () => {
    for (const version of ["0.0.10", "0.0.9"]) {
      const verdict = await extensionReleaseReadiness({ ...candidate, version, minimumRuntime: "0.1.6" }, repository());
      expect(verdict.status).toBe("fail");
      expect(verdict.lines).toContain("set the version in vscode/package.json above 0.0.10, such as 0.0.11");
      expect(verdict.lines.join("\n")).not.toContain("is not published");
    }
  });

  test("refuses a minimum that is not public yet", async () => {
    const verdict = await extensionReleaseReadiness({ ...candidate, minimumRuntime: "0.1.8" }, repository());
    expect(verdict.status).toBe("fail");
    expect(verdict.lines[1]).toEndWith("to a public release; it is 0.1.8, which is not public");
  });

  test("needs the first public release of the protocol as its minimum once there is one", async () => {
    for (const minimumRuntime of ["0.1.7", "0.1.9"]) {
      const verdict = await extensionReleaseReadiness({ ...candidate, minimumRuntime }, repository({ releases: released }));
      expect(verdict.status).toBe("fail");
      expect(verdict.lines[1]).toContain("to 0.1.8, the first public release that speaks protocol 140");
    }
    const moved = await extensionReleaseReadiness({ ...candidate, minimumRuntime: "0.1.8" }, repository({ releases: released }));
    expect(moved.status).toBe("pass");
    expect(moved.lines.join("\n")).toContain("extension 0.0.11 is not published");
  });

  test("is not owed while the published extension speaks the tree's protocol", async () => {
    const verdict = await extensionReleaseReadiness({ ...candidate, version: "0.0.10", protocol: 84 }, repository());
    expect(verdict).toEqual({ status: "pass", lines: ["the last published extension is 0.0.10, protocol 84, which this tree also speaks"] });
  });

  test("is blocked, and still named, when a published source does not answer", async () => {
    for (const unreachable of ["matching-refs", "/vscode-v0.0.10/", "/releases?", "/v0.1.7/"]) {
      const verdict = await extensionReleaseReadiness({ ...candidate, minimumRuntime: "0.1.6" }, repository({ unreachable }));
      expect(verdict.status).toBe("blocked");
      expect(verdict.lines[0]).toContain("extension 0.0.11 was not checked");
      expect(verdict.lines[0]).toContain("HTTP 503");
    }
  });
});
