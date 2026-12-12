/** The two parts of a checkpoint, each with its own size limit (PI-AGENT-161): the design intent with the user's
 *  decisions, which only grow, and the working state, which each save round rewrites. Every section belongs to
 *  exactly one part. */
export const CHECKPOINT_PARTS = {
  intent: ["designIntent", "decisions"],
  working: ["currentState", "openQuestions", "nextStep", "relevantSkills", "references", "workingNotes"],
} as const;
export type CheckpointPart = keyof typeof CHECKPOINT_PARTS;

/** The fixed sections of a conversation checkpoint, in the order the checkpoint renders them. Each id is the stored
 *  key and the `section` argument of the checkpoint tools; each title is what a person and an agent read. */
export const CHECKPOINT_SECTIONS = [...CHECKPOINT_PARTS.intent, ...CHECKPOINT_PARTS.working] as const;
export type CheckpointSection = typeof CHECKPOINT_SECTIONS[number];

export const CHECKPOINT_SECTION_TITLES = {
  designIntent: "Design intent",
  decisions: "Decisions",
  currentState: "Current state",
  openQuestions: "Open questions",
  nextStep: "Next step",
  relevantSkills: "Relevant skills",
  references: "References",
  workingNotes: "Working notes",
} as const satisfies { readonly [Section in CheckpointSection]: string };

/** The limit of each part in UTF-8 bytes of the Markdown that the agent reads (ARCH-SESSIONS-008). */
export const CHECKPOINT_PART_LIMIT_BYTES = { intent: 16 * 1024, working: 16 * 1024 } as const satisfies { readonly [Part in CheckpointPart]: number };
