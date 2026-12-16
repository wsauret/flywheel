import { describe, expect, test } from "bun:test";
import { fetchOverHttps, parseRepositoryIdentity, platformAssetName, ReleaseManifestError, selectReleaseAsset } from "../../../../src/infra/update/release-manifest.js";

const ASSET = "flywheel-darwin-arm64.tar.gz";
const DIGEST = "b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9";

const ASSET_URL = `https://github.com/wsauret/flywheel/releases/download/v1.2.3/${ASSET}`;

/** One published manifest, with whatever the case under test changes. */
function manifest(overrides: { [key: string]: unknown } = {}, assetOverrides: { [key: string]: unknown } = {}): string {
  return JSON.stringify({
    version: "1.2.3",
    assets: [
      { name: ASSET, url: ASSET_URL, size: 1024, sha256: DIGEST, ...assetOverrides },
    ],
    ...overrides,
  });
}

function select(raw: string, assetName = ASSET) {
  return selectReleaseAsset(raw, { assetName });
}

describe("platform asset names", () => {
  test("every published target derives its canonical archive name", () => {
    expect(platformAssetName("darwin-arm64")).toBe("flywheel-darwin-arm64.tar.gz");
    expect(platformAssetName("darwin-x64")).toBe("flywheel-darwin-x64.tar.gz");
    expect(platformAssetName("linux-x64")).toBe("flywheel-linux-x64.tar.gz");
    expect(platformAssetName("linux-arm64")).toBe("flywheel-linux-arm64.tar.gz");
    expect(platformAssetName("linux-x64-musl")).toBe("flywheel-linux-x64-musl.tar.gz");
    expect(platformAssetName("linux-arm64-musl")).toBe("flywheel-linux-arm64-musl.tar.gz");
    expect(platformAssetName("win32-x64")).toBe("flywheel-win32-x64.tar.gz");
    expect(platformAssetName("win32-arm64")).toBe("flywheel-win32-arm64.tar.gz");
  });

  test("a target the client was not told about still derives its name, so the release decides what it publishes", () => {
    expect(platformAssetName("freebsd-x64")).toBe("flywheel-freebsd-x64.tar.gz");
  });
});

describe("repository identity", () => {
  test("exactly one owner and repository is parsed", () => {
    expect(parseRepositoryIdentity("wsauret/flywheel")).toEqual({ owner: "wsauret", repo: "flywheel" });
    expect(parseRepositoryIdentity("Some-Org/fly_wheel.tool")).toEqual({ owner: "Some-Org", repo: "fly_wheel.tool" });
  });

  test("anything but one owner and repository is refused", () => {
    for (const value of ["", "flywheel", "wsauret/", "/flywheel", "wsauret/fly/wheel", "wsauret%2Fflywheel", "wsauret/flywheel/", " wsauret/flywheel", "wsauret/flywheel ", "-wsauret/flywheel", "wsauret-/flywheel", "wsauret/..", "wsauret/.", "wsauret/fly wheel", "wsauret/fly?wheel", "https://github.com/wsauret/flywheel"]) {
      expect(() => parseRepositoryIdentity(value)).toThrow(ReleaseManifestError);
    }
  });
});

describe("release manifest decoding", () => {
  test("selects this platform from a large manifest and ignores unfamiliar fields and other assets", () => {
    // v0.1.0 refused a manifest over 64 KiB, an asset over 512 MiB, any
    // version that was not strict major.minor.patch, and any asset URL but one
    // GitHub release path. None of them is this client's business.
    const raw = JSON.stringify({
      version: "2.0.0-rc.1+build.9",
      notes: "x".repeat(256 * 1024),
      signatures: [{ kind: "minisign", value: "reserved" }],
      assets: [
        { name: "release-notes.md", url: "https://cdn.example.com/notes" },
        { name: ASSET, url: "https://downloads.example.net:8443/flywheel/archive?token=1#part", size: 8 * 1024 * 1024 * 1024, sha256: DIGEST.toUpperCase(), compression: "gzip" },
      ],
    });

    expect(select(raw)).toEqual({
      version: { canonical: "2.0.0-rc.1", precedence: { core: [2, 0, 0], prerelease: ["rc", 1] } },
      asset: { name: ASSET, url: "https://downloads.example.net:8443/flywheel/archive?token=1#part", sizeBytes: 8 * 1024 * 1024 * 1024, sha256: DIGEST },
    });
  });

  test("text that is not JSON is refused", () => {
    expect(() => select("not json")).toThrow(ReleaseManifestError);
  });

  test("a manifest with nothing to verify is refused", () => {
    expect(() => select(manifest({ version: undefined }))).toThrow("no version and asset list");
    expect(() => select(manifest({}, { sha256: undefined }))).toThrow(ReleaseManifestError);
    expect(() => select(manifest({}, { size: undefined }))).toThrow(ReleaseManifestError);
    expect(() => select(manifest({}, { sha256: "abc" }))).toThrow(ReleaseManifestError);
    expect(() => select(manifest({}, { size: 0 }))).toThrow(ReleaseManifestError);
    expect(() => select(manifest({}, { size: 1.5 }))).toThrow(ReleaseManifestError);
  });

  test("a version that cannot name a build directory is refused", () => {
    expect(() => select(manifest({ version: "../1.2.3" }))).toThrow(ReleaseManifestError);
  });

  test("a manifest that does not publish this platform is refused", () => {
    expect(() => select(manifest(), "flywheel-win32-arm64.tar.gz")).toThrow(ReleaseManifestError);
  });

  test("refuses malformed and non-HTTPS asset URLs without exposing credentials or signatures", () => {
    expect(() => select(manifest({}, { url: "not-a-url" }))).toThrow("not a URL");
    expect(() => select(manifest({}, { url: "ftp://github.com/x" }))).toThrow("does not use HTTPS");
    expect(() => select(manifest({}, { url: "http://user:token@mirror.example.org/blob?X-Amz-Signature=secret#frag" }))).toThrow(/"http:\/\/mirror\.example\.org\/blob" does not use HTTPS$/);
  });
});

describe("the redirects a release request follows", () => {
  type Answer = (url: string) => Response;
  function publisher(answer: Answer) {
    const requested: string[] = [];
    const fetch = async (input: string | URL | Request): Promise<Response> => {
      requested.push(String(input));
      return answer(String(input));
    };
    return { requested, fetch };
  }
  const redirect = (location: string): Response => new Response(null, { status: 302, headers: { location } });

  test("a plain HTTP hop is never requested and its credentials are redacted", async () => {
    const plain = publisher(() => redirect("http://user:token@mirror.example.org/b?sig=secret"));
    const refusal = await fetchOverHttps(plain.fetch, "https://github.com/a?token=first", new AbortController().signal).catch(String);
    expect(refusal).toContain('"http://mirror.example.org/b" does not use HTTPS');
    expect(refusal).not.toContain("token");
    expect(refusal).not.toContain("secret");
    expect(plain.requested).toEqual(["https://github.com/a?token=first"]);
  });

  test("a redirect without a target reports only its origin and path", async () => {
    const nowhere = publisher(() => new Response(null, { status: 302 }));
    const unnamed = await fetchOverHttps(nowhere.fetch, "https://user:pw@github.com/a?sig=secret", new AbortController().signal).catch(String);
    expect(unnamed).toContain('"https://github.com/a" answered 302 and named no redirect target');
    expect(unnamed).not.toContain("secret");
    expect(unnamed).not.toContain("pw@");
  });

  test("follows twenty redirects, reports each hop and forwards the caller's headers", async () => {
    const requested: string[] = [];
    const headers: (string | null)[] = [];
    const fetch = async (input: string | URL | Request, init?: { readonly headers?: { readonly [name: string]: string } }): Promise<Response> => {
      requested.push(String(input));
      headers.push(init?.headers?.range ?? null);
      return requested.length <= 20 ? redirect(`https://mirror.example.org/${requested.length}`) : new Response("ok");
    };
    const hops: string[] = [];

    const response = await fetchOverHttps(fetch, "https://github.com/a", new AbortController().signal, { headers: { range: "bytes=10-" }, onHop: (url) => { hops.push(url); } });
    expect(await response.text()).toBe("ok");
    expect(requested).toEqual(["https://github.com/a", ...Array.from({ length: 20 }, (_, i) => `https://mirror.example.org/${i + 1}`)]);
    expect(hops).toEqual(requested);
    expect(headers).toEqual(requested.map(() => "bytes=10-"));
  });

  test("refuses a loop past the Fetch standard's twenty-redirect limit", async () => {
    const loop = publisher(() => redirect("https://github.com/a"));
    await expect(fetchOverHttps(loop.fetch, "https://github.com/a", new AbortController().signal)).rejects.toThrow("redirected more than the 20 times");
    expect(loop.requested).toHaveLength(21);
  });
});
