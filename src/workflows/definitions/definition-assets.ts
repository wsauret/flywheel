import { join, posix } from "node:path";

/** One definition file: a folder on disk, such as the folder of a workflow
 *  file, and a normalized POSIX path relative to it. */
export interface AssetLocation {
  readonly dir: string;
  readonly path: string;
}

/** Why a path that a definition author wrote cannot name a file, or
 *  undefined when it can. Paths are POSIX only on every platform, so a
 *  Windows path is refused here rather than read differently per platform. */
function authoredPathProblem(path: string): string | undefined {
  if (path === "") return "must not be empty";
  if (path.includes("\\")) return "must use forward slashes; a backslash is not allowed";
  if (/^[A-Za-z]:/u.test(path)) return "must not start with a drive prefix";
  if (path.startsWith("/")) return "must be relative, not absolute";
  return undefined;
}

/** Resolve a path that the file at `from` wrote, relative to the folder of
 *  that file. A path that leaves the folder of the location throws, because
 *  a definition reads only its own files. */
export function resolveAssetRef(from: AssetLocation, ref: string): AssetLocation {
  const problem = authoredPathProblem(ref);
  if (problem) throw new Error(`Path ${JSON.stringify(ref)} ${problem}`);
  const path = posix.join(posix.dirname(from.path), ref);
  if (path === ".." || path.startsWith("../")) throw new Error(`Path ${JSON.stringify(ref)} leaves the folder of its definition`);
  if (path === "." || path.endsWith("/")) throw new Error(`Path ${JSON.stringify(ref)} does not name a file`);
  return { dir: from.dir, path };
}

/** The file of a location, which also names it in a load error. */
export function assetFile({ dir, path }: AssetLocation): string {
  return join(dir, ...path.split("/"));
}
