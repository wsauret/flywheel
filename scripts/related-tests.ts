import type { SourceImport } from "./source-imports.js";

export interface RelatedTests {
  readonly tests: readonly string[];
  /** Changed files that no test of the suite imports, directly or through
   *  other files, such as a document or a file that a test reads from disk. */
  readonly unreached: readonly string[];
}

/**
 * Select the tests of `suite` that are closest to each changed file in the
 * import graph. A changed test selects itself. For any other file the search
 * climbs from importer to importer and stops at the first distance that has a
 * test, so a helper without tests of its own selects the tests of its owner.
 *
 * It stops there because a shared file reaches about half of the suite through
 * the composition root. The full suite at the end of a unit of work covers the
 * tests further up. All paths are repository-relative and `/`-separated.
 */
export function selectRelatedTests(
  changed: readonly string[],
  imports: ReadonlyArray<Pick<SourceImport, "sourcePath" | "targetPath" | "isTypeOnly">>,
  suite: ReadonlySet<string>,
): RelatedTests {
  const importers = new Map<string, string[]>();
  for (const { sourcePath, targetPath, isTypeOnly } of imports) {
    // The compiler checks a type-only import; no test can observe it.
    if (isTypeOnly) continue;
    const known = importers.get(targetPath);
    if (known) known.push(sourcePath);
    else importers.set(targetPath, [sourcePath]);
  }

  const tests = new Set<string>();
  const unreached: string[] = [];
  for (const file of changed) {
    const closest = closestTests(file, importers, suite);
    if (closest.length === 0) unreached.push(file);
    for (const test of closest) tests.add(test);
  }
  return { tests: [...tests].sort(), unreached };
}

function closestTests(file: string, importers: ReadonlyMap<string, readonly string[]>, suite: ReadonlySet<string>): string[] {
  const seen = new Set([file]);
  let distance = [file];
  while (distance.length > 0) {
    const tests = distance.filter((path) => suite.has(path));
    if (tests.length > 0) return tests;
    const next = new Set(distance.flatMap((path) => importers.get(path) ?? []).filter((path) => !seen.has(path)));
    for (const path of next) seen.add(path);
    distance = [...next];
  }
  return [];
}
