// Copied from the source that THIRD-PARTY-NOTICES.md credits for this file. The whole source file is in the unit tests
// as upstream-git-parse.txt. The drift test lists the import, removal of log parsing, status map and a path with a tab.

// What git prints, read: `diff --name-status -z` and `diff --numstat -z` merged into changed files.
// Pure text in, values out, so each form is tested on its own.

import type { ChangedFile, FileStatus } from "../../../../protocol/git/diff/tree-model.js";

/** A path's change as `--name-status` says it: its status, its path, its path before (a rename or copy). */
type NameStatus = { readonly status: FileStatus; readonly path: string; readonly previous?: string };

/** The changes `git diff --name-status -z` printed. */
export function nameStatus(stdout: string): NameStatus[] {
	const parts = stdout.split("\0");
	const found: NameStatus[] = [];
	for (let at = 0; at < parts.length; ) {
		const code = parts[at++] ?? "";
		if (code === "") continue;
		const letter = code[0];
		if (letter === "R" || letter === "C") {
			const previous = parts[at++] ?? "";
			const path = parts[at++] ?? "";
			found.push({ status: letter === "R" ? "renamed" : "copied", path, previous });
			continue;
		}
		const path = parts[at++] ?? "";
		found.push({ status: STATUS_OF.get(letter ?? "") ?? "modified", path });
	}
	return found;
}

/** The statuses by `--name-status` letter (`R` and `C` carry two paths: read on their own). */
const STATUS_OF: ReadonlyMap<string, FileStatus> = new Map<string, FileStatus>([
	["A", "added"],
	["M", "modified"],
	["D", "deleted"],
	["T", "typechange"],
	["U", "modified"],
]);

/** A path's line counts as `--numstat` says them: `undefined` counts for a binary file. */
type NumStat = { readonly additions: number | undefined; readonly deletions: number | undefined };

/** The counts `git diff --numstat -z` printed, by path (after a rename). */
export function numStats(stdout: string): Map<string, NumStat> {
	const parts = stdout.split("\0");
	const found = new Map<string, NumStat>();
	for (let at = 0; at < parts.length; ) {
		const head = parts[at++] ?? "";
		if (head === "") continue;
		const [added = "", deleted = "", ...rest] = head.split("\t");
		const inline = rest.join("\t");
		// A rename's record ends its head at the tab and names both paths after it.
		let path = inline;
		if (inline === "") {
			at++;
			path = parts[at++] ?? "";
		}
		found.set(path, {
			additions: added === "-" ? undefined : Number(added),
			deletions: deleted === "-" ? undefined : Number(deleted),
		});
	}
	return found;
}

/** The changed files of `statuses` with their counts from `counts`, in path order. */
export function changedFiles(statuses: readonly NameStatus[], counts: ReadonlyMap<string, NumStat>): ChangedFile[] {
	return statuses
		.map(({ status, path, previous }): ChangedFile => {
			const count = counts.get(path);
			const binary = count !== undefined && count.additions === undefined;
			const file: ChangedFile = {
				path,
				status,
				additions: count?.additions ?? 0,
				deletions: count?.deletions ?? 0,
				binary,
			};
			return previous === undefined ? file : { ...file, previous };
		})
		.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
