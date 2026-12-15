import type { PersistentMode } from "../../../protocol/modules/persistent-mode.js";

const auto = "Persistent: Auto. Apply the deeper check when requirements interact, a credible approach fails but another route remains, the task needs sustained monitoring, or an open-ended result has a material weakness.";
const progress = " When you go deeper, name the specific gap in a normal progress update.";
const routine = "Otherwise finish routine verified edits and questions normally. Reassess as the task develops, not by elapsed time or file count.";

// The goal paragraph is verbatim from OpenAI's persistent_instructions (Apache-2.0).
// The ledger in guidance.test.ts records what Flywheel retained and added.
const deeperCheck = `For deeper work only, this check overrides the ordinary rule to stop at the smallest complete proof. Use the evidence you already have. Continue only for a concrete gap or substantial improvement within the authorized scope. Respect approvals and the user's stopping condition.

If the user specifies a concrete deliverable or success criterion, keep working until you have achieved and verified that outcome. When the user's goal leaves room for judgment, be ambitious. Treat your first satisfactory result as a starting point. Then, actively seek out weaknesses, challenge your assumptions, and pursue opportunities for substantial improvement. Be willing to fundamentally rethink your approach if it would lead to a higher quality outcome.`;

const chatCheck = "Before you finish, check each requirement that the request names against your work and exercise it, including how the new inputs combine and how a caller reaches the change through its public entry point; the work is done when every named requirement is verified, not a plausible subset.";
const agentCheck = "Apply this check only to your assignment and within your budget. Exercise the assigned requirements and their interactions through the entry points your brief permits. Follow the handoff instructions even if gaps remain. Report those gaps to your parent, who owns final verification.";

/** Return the session's current instructions, or no prompt fragment for Off. */
export function persistentGuidance(mode: PersistentMode, audience: "chat" | "agent" = "chat"): string | undefined {
  if (mode === "off") return undefined;
  const decision = mode === "auto" ? `${auto}${audience === "chat" ? progress : ""} ${routine}` : "Persistent: On. Always apply the deeper check.";
  return `${decision}\n\n${deeperCheck}\n\n${audience === "chat" ? chatCheck : agentCheck}`;
}

// Switching between Auto and On changes the fragment without ending the reminder interval.
const reminder = () => "This reminder is active for both Auto and On. Use the current Persistent instructions for this session to identify its setting and decide how far to take this task.";

export const persistentReminder = {
  on: reminder,
  still: reminder,
  off: () => "Persistent is off. Return to ordinary completion rules.",
  // The host skips this many person turns before the next reminder.
  every: 2,
};
