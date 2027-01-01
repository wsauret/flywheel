// The upstream source holds placeholders as plain text.
/* oxlint-disable eslint/no-template-curly-in-string */
import { expect, test } from "bun:test"

type Edit = readonly [upstream: string, copy: string]

const HEADER = "// Copied from the source that THIRD-PARTY-NOTICES.md credits for this path. The replacement ledger and the drift test\n// are in tests/unit/protocol/git/diff/upstream-drift.test.ts.\n//\n"

/** Every edit of each copy. Each upstream text occurs once. */
const COPIES: readonly { readonly source: string; readonly sha256: string; readonly target: string; readonly edits: readonly Edit[] }[] = [
  {
    source: "patch.txt",
    sha256: "6d9bcaf750ea76b8beab2c510511826cecd522c8b96105a0c41dfb40ffe3eca4",
    target: "src/protocol/git/diff/patch.ts",
    edits: [
      // Only this file names these types.
      ["export type Change =", "type Change ="],
      ["export type PatchNote =", "type PatchNote ="],
      // Git copies a line of the file after the `@@`, and "." stops at a carriage return and at U+2028.
      ["@@ -a[,b] +c[,d] @@ section`. */", "@@ -a[,b] +c[,d] @@ section`. The section can hold any character but a line feed. */"],
      ["@@ ?(.*)$/;", "@@ ?(.*)$/s;"],
      // The repository states why each non-null assertion holds.
      ["		const line = lines[at]!;\n		if (line.startsWith(\"@@\")) break;", "		// SAFETY: the loop keeps `at` below the length.\n		const line = lines[at]!;\n		if (line.startsWith(\"@@\")) break;"],
      ["		const line = lines[at]!;\n		if (line.startsWith(\"diff --git \")) break;", "		// SAFETY: the loop keeps `at` below the length.\n		const line = lines[at]!;\n		if (line.startsWith(\"diff --git \")) break;"],
    ],
  },
  {
    source: "word-diff.txt",
    sha256: "aa95c072926f8afb31ddc719ca552709ec175b65ae191c0b86bec3ac472c3411",
    target: "src/protocol/git/diff/word-diff.ts",
    edits: [
      ['"./patch.ts"', '"./patch.js"'],
      // Its one caller is in the file.
      ["export function pairMarks", "function pairMarks"],
      // The repository states why each non-null assertion holds.
      ["			const before = rows[at + pair]!;\n			const after", "			// SAFETY: both runs hold more than `pair` rows.\n			const before = rows[at + pair]!;\n			// SAFETY: as above.\n			const after"],
      ["		const row = rows[end]!;", "		// SAFETY: the loop keeps `end` below the length.\n		const row = rows[end]!;"],
      ["	for (let index = 0; index < a.length; index++) if (kept.a[index])", "	// SAFETY: the loop keeps `index` below the length.\n	for (let index = 0; index < a.length; index++) if (kept.a[index])"],
      ["	for (let i = a.length - 1; i >= 0; i--)", "	// SAFETY: the table has one row and one column more than the tokens, so every index is in it.\n	for (let i = a.length - 1; i >= 0; i--)"],
      ["		if (a[i] === b[j]) {", "		// SAFETY: the loop keeps both indexes inside the table.\n		if (a[i] === b[j]) {"],
      // Forms that this repository's lint asks for.
      ["): { readonly a: readonly boolean[]; readonly b: readonly boolean[] } {", ") {"],
      ["new Array<boolean>(a.length).fill(false)", "Array.from(a, () => false)"],
      ["new Array<boolean>(b.length).fill(false)", "Array.from(b, () => false)"],
      ["		const token = tokens[index]!;", "		// SAFETY: the loop keeps `index` below the length.\n		const token = tokens[index]!;"],
    ],
  },
  {
    source: "tree-model.txt",
    sha256: "3ba677a2c161e4bb6ec010202c656d3f455c38da1e4514875cd7d3bb76d58d2a",
    target: "src/protocol/git/diff/tree-model.ts",
    edits: [
      ["what the Changes pane's file list draws", "what a review's file list draws"],
      ["(`src/plugins/vcs`, `eval/prompt-cull` for a new\n// folder at the chain's end)", "(`src/protocol/client`, also with a new folder at the\n// chain's end)"],
      // The types that the reference's contract file declares, without its schema library.
      ['import type { ChangedFile, ChangedFiles } from "./contract.ts";\n', `/** How a file changed. */
export type FileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "typechange";

/** A changed file: its path from the repository's root, always with \`/\`, and its path before a rename or a copy. */
export type ChangedFile = {
	readonly path: string;
	readonly previous?: string;
	readonly status: FileStatus;
	/** Added and removed lines, 0 for a binary file. */
	readonly additions: number;
	readonly deletions: number;
	readonly binary: boolean;
};

/** A folder that the range made, as one entry in place of its many files. */
export type NewFolder = { readonly path: string; readonly files: number };

/** The files that a range changed, and the new folders that stand for theirs. \`cut\`: the range has more files. */
export type ChangedFiles = {
	readonly files: readonly ChangedFile[];
	readonly folders: readonly NewFolder[];
	readonly cut: boolean;
};
`],
      // A file that a folder of the same name replaced is a second entry, not the same one.
      ["/** A folder while the tree is built: its children by name, the changed files under it. */", "/**\n * A folder while the tree is built: its children by name, the changed files under it. A file's key starts with `/`,\n * because a deleted file and the folder that took its name are both in the range.\n */"],
      ["	folder.children.set(names.at(-1)!, leaf);", '	const name = names.at(-1) ?? "";\n	folder.children.set(leaf.kind === "file" ? `/${name}` : name, leaf);'],
      ['files.push({ kind: "file", path: childPath, name, file: child.file });', 'files.push({ kind: "file", path: child.file.path, name: name.slice(1), file: child.file });'],
      // The loop's name shadowed the parameter.
      ["		const [name, child] = only;", "		const [next, child] = only;"],
      ["path: `${deep}/${name}`, name: `${shown}/${name}`", "path: `${deep}/${next}`, name: `${shown}/${next}`"],
      ["		shown = `${shown}/${name}`;\n		deep = `${deep}/${name}`;", "		shown = `${shown}/${next}`;\n		deep = `${deep}/${next}`;"],
      // Markers for a lint rule that this repository does not have.
      ["	// machine-paths: a repository's own `/`-separated path (git's form on every system), never a machine's.\n	const names", "	const names"],
      ["		// machine-paths: a repository's own `/`-separated path, as above.\n", ""],
      ["	// machine-paths: a repository's own `/`-separated path (git's form on every system), never a machine's.\n	let at", "	let at"],
    ],
  },
  {
    source: "message-text.txt",
    sha256: "5f99004f828c7a17df3462424dc8e6a8e3b332a13f5387134e47f905ec91cb79",
    target: "src/infra/substrate/events/message-text.ts",
    edits: [
      ["/**\n * What the model reads of review comments", `// The text that the model reads of the review comments in a person's message.

import type { ChatReviewSchema } from "./chat-input-schema.js";

/** The review comments of one message from a person for one repository. */
export type SentReview = (typeof ChatReviewSchema.Type)[number];

/**
 * What the model reads of review comments`],
      ["place, its\n * lines' text and what it says, all escaped.", "place, its\n * lines' text and what it says, all escaped. A quote that does not hold every line of its span says so."],
      ["ReviewCommentsData", "SentReview"],
      // A comment has no replies, and it holds its anchor whole.
      ["({ comment, path, side, line, endLine, quote, body, reply })", "({ id, anchor: { path, side, line, endLine, quote }, body })"],
      ["escaped(comment)", "escaped(id)"],
      ['			...(reply === true ? [`reply="true"`] : []),\n', ""],
      ["		const quoted =", "		const partial = quote.length < endLine - line + 1 ? ' partial=\"true\"' : \"\";\n		const quoted ="],
      ["`\\n<quote>\\n$", "`\\n<quote${partial}>\\n$"],
      ["one of the harness's", "another one"],
    ],
  },
]

test.each(COPIES)("$target is its pinned upstream text with only the listed edits", async ({ source, sha256, target, edits }) => {
  const upstream = await Bun.file(new URL(`../../../../fixtures/upstream/diff-review/${source}`, import.meta.url)).text()
  expect(new Bun.CryptoHasher("sha256").update(upstream).digest("hex")).toBe(sha256)
  for (const [find] of edits) expect(upstream.split(find), find).toHaveLength(2)
  const copy = await Bun.file(new URL(`../../../../../${target}`, import.meta.url)).text()
  expect(copy).toBe(HEADER + edits.reduce((text, [find, replace]) => text.replace(find, () => replace), upstream))
})
