import type { RecallChat, RecallHit } from "../../../../../protocol/transcript/conversation-recall.js";

export const formatRecallOutput = (
  entries: readonly RecallHit[],
  query?: string,
  headerOverride?: string,
): string => {
  if (entries.length === 0) {
    return query
      ? `No matches for "${query}" in session history.`
      : "No entries in session history.";
  }
  const header = headerOverride
    ? `${headerOverride} for "${query}":`
    : query
      ? `Found ${entries.length} matches for "${query}":`
      : `Session history (${entries.length} entries):`;
  const lines = entries.map((e) => {
    const fileSuffix = e.files?.length ? ` files:[${e.files.join(", ")}]` : "";
    const chat = e.sessionId === undefined ? "" : `session:${e.sessionId}${e.sessionTitle ? ` "${e.sessionTitle}"` : ""}${e.timestamp ? ` ${e.timestamp}` : ""} `;
    const reference = `${chat}#${e.index} id:${e.entryId} [${e.role}]${fileSuffix}`;
    if (e.text !== undefined && e.totalLength !== undefined && e.offset !== undefined) {
      const end = e.offset + e.text.length;
      const continuation = e.nextOffset === undefined ? "" : ` nextOffset:${e.nextOffset}`;
      return `${reference} offset:${e.offset}-${end}/${e.totalLength}${continuation}\n${e.text}`;
    }
    const body = query && e.snippet ? e.snippet : (e.summary ?? "");
    return `${reference} ${body}`;
  });
  return `${header}\n\n${lines.join("\n\n")}`;
};

/** One block per chat: its id, title, and times, then its best match and its excerpt. */
export const formatRecallChats = (chats: readonly RecallChat[], header: string): string => {
  if (chats.length === 0) return "No root chats match.";
  const blocks = chats.map((chat) => [
    `session:${chat.sessionId}${chat.title ? ` "${chat.title}"` : ""}${chat.createdAt ? ` created ${chat.createdAt}` : ""} last active ${chat.lastActivityAt}`,
    ...(chat.entryId && chat.snippet ? [`  match id:${chat.entryId} ${chat.snippet}`] : []),
    ...(chat.excerpt ? [`  ${chat.excerpt}`] : []),
  ].join("\n"));
  return `${header}\n\n${blocks.join("\n\n")}`;
};
