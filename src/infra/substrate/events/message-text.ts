// Copied from the source that THIRD-PARTY-NOTICES.md credits for this path. The replacement ledger and the drift test
// are in tests/unit/protocol/git/diff/upstream-drift.test.ts.
//
// The text that the model reads of the review comments in a person's message.

import type { ChatReviewSchema } from "./chat-input-schema.js";

/** The review comments of one message from a person for one repository. */
export type SentReview = (typeof ChatReviewSchema.Type)[number];

/**
 * What the model reads of review comments: one element naming the repository, a comment each with its place, its
 * lines' text and what it says, all escaped. A quote that does not hold every line of its span says so.
 */
export function commentsText({ root, comments }: SentReview): string {
	const lines = comments.map(({ id, anchor: { path, side, line, endLine, quote }, body }) => {
		const span = endLine > line ? `${line}-${endLine}` : `${line}`;
		const attributes = [
			`id="${escaped(id)}"`,
			`path="${escaped(path)}"`,
			`side="${side}"`,
			`lines="${span}"`,
		].join(" ");
		const partial = quote.length < endLine - line + 1 ? ' partial="true"' : "";
		const quoted = quote.length === 0 ? "" : `\n<quote${partial}>\n${escaped(quote.join("\n"))}\n</quote>`;
		return `<comment ${attributes}>${quoted}\n<text>${escaped(body)}</text>\n</comment>`;
	});
	return `<review-comments root="${escaped(root)}">\n${lines.join("\n")}\n</review-comments>`;
}

/**
 * `text` safe inside a double-quoted attribute or an element of text the model reads: markup and quotes escaped, so
 * what a person or a file says can't close the element it stands in or open another one.
 */
function escaped(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
