import type { RuntimeReminder } from "../../../../infra/providers/llm/runtime-reminder-format.js";
import type { PlacedReminder } from "../cli-view.js";

// The engine states its model again after the newest message when the name or the cutoff of the last model row differs
// from its own table, which does not hold a model that is newer than the engine. The next transcript does not hold
// that line, so the line moves and breaks the cached history prefix. No row can prevent it, because nothing states
// what the table holds before the engine runs. So each gate plugin asks Flywheel for the text of every model
// attachment (`prompt.attachment`), which the engine reads once for each row that it loads or adds, and Flywheel's
// words are the only statement of the model on the wire.

/** How one engine conversation states its model. */
export interface ModelStatement {
  /** The text of each model row that Flywheel wrote into the conversation's transcript. */
  readonly rows: readonly string[];
  /** The newest model reminder's text, which a conversation without such a row takes in place of the engine's line. */
  readonly line: string | undefined;
}

/** The text of a model reminder on the wire, in the engine's wording. */
export function modelStatementText({ modelId, displayName, knowledgeCutoff }: Extract<RuntimeReminder, { kind: "model" }>): string {
  const name = displayName === undefined ? `You are powered by the model ${modelId}.` : `You are powered by the model named ${displayName}. The exact model ID is ${modelId}.`;
  return knowledgeCutoff === undefined ? name : `${name} Assistant knowledge cutoff is ${knowledgeCutoff}.`;
}

/** The statement of a conversation that holds `reminders`, of which the transcript wrote `written` as rows. */
export function modelStatement(reminders: readonly PlacedReminder[], written: readonly PlacedReminder[]): ModelStatement {
  const texts = (placed: readonly PlacedReminder[]) => placed.flatMap(({ reminder }) => reminder.kind === "model" ? [modelStatementText(reminder)] : []);
  return { rows: texts(written), line: texts(reminders).at(-1) };
}

/** The text that the model attachment with the engine's `text` sends, or null for a line that the engine adds to a
 *  conversation whose rows state the model. A request without a model reminder keeps the engine's line. */
export function modelAttachmentText(statement: ModelStatement | undefined, text: string): string | null {
  if (statement === undefined || statement.rows.includes(text)) return text;
  return statement.rows.length > 0 ? null : statement.line ?? text;
}
