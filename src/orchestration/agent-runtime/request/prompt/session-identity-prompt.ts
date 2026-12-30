import { publishes, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import type { SessionIdentity } from "../../../session/control/messaging/session-messaging.js";

const KIND_NAMES = {
  chat: "a root chat",
  subagent: "a subagent",
  "workflow-agent": "an agent of a workflow",
} as const satisfies { readonly [Kind in SessionIdentity["kind"]]: string };

/** How an agent of `workflowId` tells a fact to another agent of its run (PI-AGENT-211). Measured in real runs: a
 *  general permission to share useful information brought back status messages, and the send test without the
 *  ownership rule brought back facts that the recipient already had. */
const workflowRunRules = (workflowId: string): readonly string[] => [
  `- Agents of your own workflow run, workflow ${workflowId}, work beside you on other parts of the same task. list_sessions names them: their rows show workflow ${workflowId}. They cannot see what you learn.`,
  "- Message one of them, without wait, only when you know a specific fact that changes what it should do, and it cannot be expected to know it. Such facts are: an interface, name, type, unit, or behavior that it builds on is not what it was told; its part has a defect, or your check fails because of its part; an approach or command that it is about to use does not work, and what works instead; or it is doing work that is already done.",
  '- Test each message before you send it: finish the sentence "Because of this message, the recipient will now ...". If the only ending is that it will know something, do not send it. What you finished, what you do next, that you follow the plan, that your checks pass, a problem that concerns only your part, agreement, and thanks all fail this test.',
  "- Send the fact once, as soon as you are sure of it, to each agent that it affects and to no other. State the fact, where you saw it, and what it changes for the recipient. Then return to your own work. Most tasks need no message at all, and sending none is a good result.",
  "- Send only a fact that you own: it comes from your own part, or from a source that your design names and the recipient's does not, or it is a defect that you saw yourself in the recipient's part. When the fact is about a third agent's part, that agent sends it, not you. Never pass on a fact that a message gave you, and do not tell the sender of a fact that you agree or will use it.",
];

/** The kernel section that tells a session who it is and how it reaches the
 *  sessions around it. It is built from the identity and the tree check `has`,
 *  so it is the same in every request of one session and keeps the prompt
 *  cache. It names only kernel tools; a module adds its own lines through its
 *  prompt fragment. */
export function renderSessionIdentity(identity: SessionIdentity, has: CapabilityCheck): string {
  const membership = identity.workflowMembership;
  const kind = !membership ? KIND_NAMES[identity.kind]
    : `an agent of workflow ${membership.workflowId}, attempt ${membership.attemptId}`;
  const head = `# Session identity\n\nYou are session ${identity.sessionId}, ${kind}.`;
  if (identity.parent) {
    return [
      `${head} Your parent is session ${identity.parent.sessionId} ("${identity.parent.name}").`,
      [
        // The call's input values: a child gets message_session in short form, whose one line names the inputs only.
        `- When the design and the evidence cannot settle a choice, such as a conflict with the approved design or with an explicit prohibition of the person, message your parent with wait true: call message_session with target "session", to "${identity.parent.sessionId}", and your text. Resolve expected drift yourself. Plans, progress, ${membership ? "" : "check failures, "}and results go in your handoff, never in a message.`,
        "- When your parent ends its turn without a reply, the notice gives its last words. If they say that it will reply, wait again: message_session to your parent with wait true and no text.",
        "- Where any instruction tells you to ask the user or the person, message your parent instead.",
        ...(membership ? workflowRunRules(membership.workflowId) : []),
      ].join("\n"),
    ].join("\n\n");
  }
  return [
    head,
    [
      "- Reply to the session that asked you before you end your turn, after you ask the person if you need them first.",
      `- A completion notice ends the open questions of the session that it reports.${has("workflow") ? " A workflow completion is not a reply from one of its agents." : ""}`,
      "- Other root chats do separate work for the same person. Message one only when your person asks you to, when you need a fact that only that chat has, or when a check fails in a file that it owns. For a failed check, send one message without wait with the file, the check, and the exact error, and ask nothing. Then treat failures in that file as not yours, and do not wait for or ask about the fix.",
      `- Answer questions about ${publishes(has) ? "commits, publication, integration, or progress" : "progress"} from your own state and tools. Answer another root chat once${publishes(has) ? ", say that each chat publishes its own work," : ""} and do not take on work for it. Never ask another chat to answer your person for you.`,
      "- When your person writes to you, stop any exchange with another root chat that they did not ask for.",
    ].join("\n"),
  ].join("\n\n");
}
