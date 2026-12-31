/**
 * Whether the VS Code extension that follows this release is ready to publish (ARCH-DISTRIBUTION-032).
 *
 * The extension attaches only to a runtime of exactly its own protocol, so a release that changes the protocol owes a
 * new extension. That extension publishes after the release is public, so the check judges the tree and never asks for
 * a publication that cannot have happened yet:
 *
 * - The extension version is above the last published one.
 * - `MINIMUM_RUNTIME_VERSION` names a public release, and the first one that speaks this protocol once there is one.
 *   Before that release is public the check cannot ask for it, because a checkout reports the last public version and a
 *   minimum above it would refuse the checkout itself.
 *
 * So the check passes before the release and fails after it until the minimum moves. `vscode/scripts/publish.ts` runs
 * it before an upload, and `scripts/release.ts` runs it before the gates and again as its closing output. Every verdict
 * names an extension that is not published.
 *
 * The `vscode-v*` tags of the public repository, which the publication script pushes after the Marketplace accepts a
 * package, state what is published, and the source at each tag states its protocol.
 */
import { RUNTIME_PROTOCOL_VERSION } from "../src/protocol/runtime-liveness.js";
import extensionManifest from "../vscode/package.json" with { type: "json" };
import { MINIMUM_RUNTIME_VERSION } from "../vscode/src/runtime/runtime-resolver.js";
import { exitWithVerdict, type FreshnessVerdict } from "./engine-freshness.js";
import { PUBLIC_REPO, publishedReleaseTags, repositoryTags, taggedSource } from "./release-repo.js";
import { compareSemanticVersions, parseSemanticVersion, type SemanticVersion } from "./release-version.js";

const PROTOCOL_FILE = "src/protocol/runtime-liveness.ts";
const MINIMUM_REMEDY = "set MINIMUM_RUNTIME_VERSION in vscode/src/runtime/runtime-resolver.ts to";
const PUBLISH = "publish it as vscode/docs/releasing.md describes (bun run publish:marketplace in vscode/)";

/** What the candidate tree states. */
interface CandidateExtension {
  readonly version: string;
  readonly protocol: number;
  readonly minimumRuntime: string;
}

interface Published {
  readonly tag: string;
  readonly version: SemanticVersion;
}

/** The strict versions that `tags` name after `prefix`, newest first. */
function newestFirst(tags: readonly string[], prefix: string): readonly Published[] {
  return tags
    .flatMap((tag) => {
      const version = tag.startsWith(prefix) ? parseSemanticVersion(tag.slice(prefix.length)) : undefined;
      return version === undefined ? [] : [{ tag, version }];
    })
    .sort((a, b) => compareSemanticVersions(b.version, a.version));
}

async function protocolAt(tag: string, fetchImpl: typeof globalThis.fetch): Promise<number> {
  const declared = /^export const RUNTIME_PROTOCOL_VERSION = (\d+)$/m.exec(await taggedSource(tag, PROTOCOL_FILE, fetchImpl))?.[1];
  if (declared === undefined) throw new Error(`${PROTOCOL_FILE} at ${tag} declares no protocol version`);
  return Number(declared);
}

/** Judges `candidate` against what `PUBLIC_REPO` has published. A source that does not answer blocks the verdict. */
export async function extensionReleaseReadiness(candidate: CandidateExtension, fetchImpl: typeof globalThis.fetch = globalThis.fetch): Promise<FreshnessVerdict> {
  const version = parseSemanticVersion(candidate.version);
  if (version === undefined) return { status: "fail", lines: [`vscode/package.json states ${candidate.version}, which is not a strict MAJOR.MINOR.PATCH version`] };
  try {
    const extension = newestFirst(await repositoryTags("vscode-v", fetchImpl), "vscode-v")[0];
    const extensionProtocol = extension === undefined ? undefined : await protocolAt(extension.tag, fetchImpl);
    const published = extension === undefined ? "no extension is published" : `the last published extension is ${extension.version.canonical}, protocol ${extensionProtocol}`;
    if (extensionProtocol === candidate.protocol) return { status: "pass", lines: [`${published}, which this tree also speaks`] };

    // Protocols only advance, so the releases that speak this one are the newest.
    const releases = newestFirst(await publishedReleaseTags(PUBLIC_REPO, fetchImpl), "v");
    let first: Published | undefined;
    for (const release of releases) {
      if (await protocolAt(release.tag, fetchImpl) !== candidate.protocol) break;
      first = release;
    }

    const problems: string[] = [];
    const numbered = extension === undefined || compareSemanticVersions(version, extension.version) > 0;
    if (!numbered) {
      const { major, minor, patch } = extension.version;
      problems.push(`set the version in vscode/package.json above ${extension.version.canonical}, such as ${major}.${minor}.${patch + 1}`);
    }
    if (first !== undefined && candidate.minimumRuntime !== first.version.canonical) {
      problems.push(`${MINIMUM_REMEDY} ${first.version.canonical}, the first public release that speaks protocol ${candidate.protocol}; it is ${candidate.minimumRuntime}`);
    } else if (first === undefined && releases.length > 0 && !releases.some((release) => release.version.canonical === candidate.minimumRuntime)) {
      problems.push(`${MINIMUM_REMEDY} a public release; it is ${candidate.minimumRuntime}, which is not public`);
    }
    const next = first === undefined
      ? `after the first release that speaks protocol ${candidate.protocol} is public, set MINIMUM_RUNTIME_VERSION to it, then ${PUBLISH}`
      : `${first.tag} is public and speaks protocol ${candidate.protocol}, so ${problems.length === 0 ? "" : "after these changes "}${PUBLISH}`;
    return {
      status: problems.length === 0 ? "pass" : "fail",
      lines: [`${published}; this tree speaks protocol ${candidate.protocol}${numbered ? `, and its extension ${version.canonical} is not published` : ""}`, ...problems, next],
    };
  } catch (error) {
    return { status: "blocked", lines: [`what is published could not be read, so extension ${version.canonical} was not checked: ${error instanceof Error ? error.message : String(error)}`] };
  }
}

if (import.meta.main) {
  exitWithVerdict("vscode extension", await extensionReleaseReadiness({ version: extensionManifest.version, protocol: RUNTIME_PROTOCOL_VERSION, minimumRuntime: MINIMUM_RUNTIME_VERSION }));
}
