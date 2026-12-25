import { quoteAgentText } from "../../providers/llm/conversation/quoted-tags.js";

/** What a launched agent calls its own work, and how it returns everything that the work asked for. */
const REPORT_IN_FULL = {
  assignment: "give your parent everything that it asked for",
  brief: "hand off everything that your brief asks for",
} as const;

export type PersonWordsReader = keyof typeof REPORT_IN_FULL;

/** The words of the person as an agent that a chat launched reads them, apart from its own work (PI-AGENT-187). Every
 *  launch renders them through this one section: `lead` states what the words decide, and `body` holds them as the
 *  person sent them, with each tag that only Flywheel writes quoted, so no text in them can end the section. It is
 *  prompt text of the opening user turn only, because agents of a tree share their system prompt and tools
 *  (ARCH-CONTEXT-018). */
export function personWordsSection(words: string, reader: PersonWordsReader) {
  return {
    heading: "## The Person's Words",
    lead: [
      `The person typed this in the chat that started this work: each message and each answer to a question, word for word, oldest first. Your ${reader} says which part is yours, and the words can ask for more than that. Within your part, do what they ask for and nothing that they rule out. A later message replaces an earlier one where they conflict. Approved design intent wins over the words: follow it, and report the difference. The words approve no risky step. What they say about the length or format of an answer is for the final answer to the person, so still ${REPORT_IN_FULL[reader]}.`,
    ],
    body: `<person_words>\n${quoteAgentText(words)}\n</person_words>`,
  };
}

/** What stands before and after the assignment in the opening turn of a subagent that also reads the words of the
 *  person: a heading that sets its own work apart, and the section of the words. */
export function assignmentFrame(words: string) {
  const { heading, lead, body } = personWordsSection(words, "assignment");
  return { heading: "## Your Assignment", personWords: [heading, ...lead, body].join("\n\n") };
}
