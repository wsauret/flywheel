import { startsAgents, type CapabilityCheck } from "../../../../infra/definitions/capability-text.js";
import type { ReplyWaitTasks } from "../../../session/control/messaging/reply-waits.js";
import { MESSAGE_SESSION_TOOL_NAME } from "../../../session/conversation/reply-wait-cells.js";
import type { MessageSessionResult, SessionMessaging } from "../../../session/control/messaging/session-messaging.js";
import { currentBranchNewestFirst, type CommittedTree } from "../../../session/conversation/conversation-projection.js";
import { resolveUserMessages, userMessagesSchema, userMessagesValidationSchema } from "../../../session/history/person-words.js";
import type { AdvertisedTool, RuntimeTool, ToolResult } from "../types.js";
import { parseWorkflowTargets } from "./workflow-targets.js";
import { forwardImagesGuideline, forwardedImagesSchema } from "../input/image-source.js";
import { resolveForwardedImages } from "../environment/forwarded-images.js";

/** The sending call of the last message that the sender read from
 *  `recipient`, which marks the current exchange between the two. */
function lastMessageFrom(tree: CommittedTree, recipient: string): string | undefined {
  for (const entry of currentBranchNewestFirst(tree)) {
    const producer = entry.kind === "message" && entry.message.kind === "user" ? entry.message.producer : undefined;
    if (producer?.kind === "session" && producer.sessionId === recipient) return producer.toolUseId;
  }
  return undefined;
}

const NOT_PARENT_OR_CHILD = "you can wait only on your parent or on your own child, and this session is neither"

const REASON_TEXT = {
  interrupted: "it is interrupted. It reads the message when it resumes. A child that a person interrupted continues only when a person continues it",
  no_reader: "nothing runs it now. It reads the message when it runs again",
  awaiting_answer: "it waits on a person's answer to its question. It reads the message after the person answers or skips the question",
  wake_limit: "a chain of messages between sessions reached its limit of five hops. It reads the message later, and this message starts no work",
  deleted: "the session was deleted",
  // One reason covers every ended session, so the text separates a final
  // session from a failed attempt that a Resume can still continue.
  settled: "this assignment has ended. Only a direct parent can give a completed subagent a new assignment. Canceled work and finished workflow agents take no messages. A failed or partial attempt takes no message either; if it is your child, resume it with process(action='resume') when its work is still needed",
  handing_off: "the agent has started its handoff and reads no more messages",
  self: "a session cannot message itself",
  waits_on_you: "it already waits on you, so a wait with no message would never end. Send it what it needs instead",
  not_parent_or_child: `${NOT_PARENT_OR_CHILD}. Continue your own work. Send the message again without wait only if the message_session description allows it`,
  duplicate: "you sent it the same text less than 30 seconds ago, so it already has this message",
} as const satisfies { readonly [Reason in Exclude<Exclude<MessageSessionResult, { status: "delivered" }>["reason"], "address" | "workflow_wait" | "not_found">]: string };

type ReasonText = { readonly [Reason in keyof typeof REASON_TEXT | "not_found"]: string };

/** The reasons as the reader of `has` gets them. An unattended chat has no list_sessions (PI-AGENT-121), so its text
 *  names only its own work. */
function reasonText(unattendedChat: boolean, has: CapabilityCheck): ReasonText {
  const missing = has("workflow") ? "no session or workflow of this project has that id for the selected target kind" : "no session of this project has that id";
  return { ...REASON_TEXT, not_found: `${missing}. Call ${unattendedChat ? "" : "list_sessions to find other targets, or "}process(action='list') to find your own work` };
}

const WORKFLOW_WAIT_REFUSAL = "Not delivered: a workflow has no answering agent and takes no reply wait. To ask a question, target the particular agent session. To send workflow direction, omit wait. To wait for workflow completion, use process wait.";

// A sender that sends again after a held or refused result starts the loop
// that this tool exists to prevent.
const KEPT_TEXT = "Do not send the message again or send a reminder."

const WAITING_TEXT = "Your turn parks after this batch until the reply arrives as an incoming message, or until a notice says why the wait ended. Do not write the reply yourself. To end a wait that you no longer need, stop its reply_wait process.";

/** The model-visible text of one result. It never contains a reply. A wait
 *  with no text sent nothing, so a held outcome says only whether the wait
 *  opened and why. */
function messageSessionResultText(result: MessageSessionResult, sentText: boolean, wait: boolean, target: "session" | "workflow", reasons: ReasonText): string {
  if (target === "workflow") {
    if (result.status === "delivered") return `Delivered to workflow ${result.to} for its addressed readers. A workflow target takes no reply wait. Continue your own work.`;
    if (result.status === "held") return `Held for workflow ${result.to} until an addressed agent can read it. Do not send the message again or send a reminder. Continue your own work.`;
  }
  switch (result.status) {
    case "delivered": return result.waiting
      ? `Waiting on ${result.to} for a reply. ${WAITING_TEXT}`
      : `Delivered to ${result.to}. A reply, if one comes, arrives later as an incoming message; do not write it yourself.`;
    case "held":
      if (!result.waiting) return sentText ? `Held for ${result.to}: ${reasons[result.reason]}. ${KEPT_TEXT} Continue your own work.` : `Not waiting on ${result.to}: it cannot answer now (${result.reason}). It reads a message only when it runs again. Do not wait for it or send it a reminder. Continue your own work on your own judgment.`;
      // Only an interrupt holds a message that carries a wait.
      return sentText
        ? `Held for ${result.to}: ${reasons[result.reason]}. ${KEPT_TEXT} Waiting on ${result.to} for a reply after it resumes. ${WAITING_TEXT}`
        : `Waiting on ${result.to} for a reply. It is interrupted, so it answers only after it resumes. ${WAITING_TEXT}`;
    case "refused":
      if (result.reason === "workflow_wait") return WORKFLOW_WAIT_REFUSAL;
      if (result.reason === "address" || result.detail !== undefined) return `Not delivered to ${result.to}: ${result.detail}`;
      // A refused wait with no text had no message, so its result never
      // asks for one: a sender told to send a message writes a check-in.
      if (!sentText && result.reason === "not_parent_or_child") return `Not waiting on ${result.to}: ${NOT_PARENT_OR_CHILD}. Do not wait for it or check on it. Continue your own work on your own judgment.`;
      // A refused wait states its own next step: the message can go again
      // without the wait. Every other refused message is final.
      if (!sentText || result.reason === "not_parent_or_child") return `Not delivered to ${result.to}: ${reasons[result.reason]}.`;
      // A refused copy carries no wait, so the sender that wanted one learns
      // how to wait without sending the text again.
      return `Not delivered to ${result.to}: ${reasons[result.reason]}. This refusal is final: do not send this message to ${result.to} again or send a reminder. ${result.reason === "duplicate" && wait ? "To wait for its reply, call message_session with wait true and no text." : "Continue your own work."}`;
  }
}

/** The advertised form of the message_session tool. It names no messaging
 *  authority, so an agent without one advertises the same bytes. An
 *  unattended chat has no list_sessions and no person who reads its messages
 *  (PI-AGENT-121), so its form names only process(action='list') for the
 *  targets that it can reach and leaves out the rules about the person.
 *  Its text names workflows, children, and Git work only while the tree check
 *  `has` holds the tool of each (ARCH-CONTEXT-033). A call that addresses a
 *  workflow stays valid without them, because a workflow that started earlier
 *  can still run (PI-INTERACTION-050). */
export function messageSessionToolDefinition(unattendedChat: boolean, has: CapabilityCheck): AdvertisedTool {
  const inputSchema = messageInputSchema(unattendedChat, has);
  const workflowTargets = has("workflow");
  const children = startsAgents(has);
  const uses = [
    "ask a question that blocks your work and that your own tools cannot answer",
    "answer a question that a session asked you",
    ...(children ? ["revise the instructions of your own child"] : []),
    ...(has("subagent") ? ["give your completed subagent a new assignment in the same conversation, with a separate handoff"] : []),
    ...(workflowTargets ? ["tell an agent of your own workflow run a specific fact that changes what it should do"] : []),
    ...(unattendedChat ? [] : ["deliver what your person asked you to send", "tell another root chat once that a check fails in a file that it owns"]),
  ];
  const rules = [
    "A message is not a conversation. Put everything the recipient needs in one message. A question gets one answer, and an answer ends the exchange: do not reply to it unless it asks you a new question.",
    'Do not send acknowledgements, thanks, confirmations, status or progress reports, promises such as "I will notify you when", requests such as "tell me when it lands", "are you done?" checks, or news that you finished: a completion notice tells your parent.',
    `Do not pass on a message to a session that already has it, or send one message to several sessions${children ? " other than your own children" : ""}${workflowTargets ? ", or the agents of your own workflow run that one fact affects" : ""}.`,
    ...(unattendedChat ? [] : ["Your person sees every message that you send or receive, so do not quote or restate one to your person unless your person asks."]),
    ...(!children ? [] : [unattendedChat
      ? "When you cannot answer a question that your child asked, ask your parent only that question, in your own words."
      : "When you cannot answer a question that your child asked, ask only that question, in your own words, of your parent, or of your person if you have no parent."]),
    `Peers are not your workers: never ask ${children ? "a session that is not your own child" : "another session"} to ${has("bash") ? "fix, commit, publish, or revert" : "fix or revert"} its files for you.`,
    ...(children ? ["A message to your own interrupted child continues its work, unless a person made its latest interrupt."] : []),
  ];
  const workflowRules = workflowTargets
    ? " To direct a workflow that you launched, target its workflow id; a message to an agent session reaches only that agent and never becomes workflow direction. A peer message to a workflow is information for one agent, not direction."
    : "";
  return {
    name: MESSAGE_SESSION_TOOL_NAME,
    action: "ui_meta",
    description: `Send one message to another session${workflowTargets ? " or a workflow" : ""} of this project. Use it only to: ${uses.slice(0, -1).join("; ")}; or ${uses.at(-1)}. ${rules.join(" ")}${workflowRules} With wait true, your turn parks until the reply arrives or a notice ends the wait; with no text, you wait without sending anything. A session that does not reply has not agreed to anything, so do not act as if it had.`,
    promptGuidelines: [forwardImagesGuideline(has)],
    inputSchema,
    inputValidationSchema: userMessagesValidationSchema(workflowTargets ? inputSchema : messageInputSchema(unattendedChat, () => true)),
    isConcurrencySafe: true,
    // A crash never leaves a delivered message without its call in the
    // sender's history.
    deferUntilAssistantCommitted: true,
    directOnly: ({ wait }) => wait === true ? "A wait for a reply parks the turn." : undefined,
  };
}

function messageInputSchema(unattendedChat: boolean, has: CapabilityCheck): RuntimeTool["inputSchema"] {
  const workflowTargets = has("workflow");
  return {
    type: "object",
    properties: {
      target: workflowTargets
        ? { type: "string", enum: ["session", "workflow"], description: "Whether `to` names a session or a workflow." }
        : { type: "string", enum: ["session"] },
      to: { type: "string", description: `The target id. Find your own work with process(action='list')${unattendedChat ? "" : " and other targets with list_sessions"}. To answer an agent, use its session id${workflowTargets ? ", never the workflow id" : ""}.` },
      text: { type: "string", description: "Its first sentence says what the message is about and what you need from the recipient, if anything. Write complete sentences in plain English, with a space between all words and numbers. Do not start with a greeting or a preamble. The recipient does not see your conversation. Required unless wait is true." },
      images: forwardedImagesSchema("the recipient"),
      ...(startsAgents(has) ? { user_messages: { ...userMessagesSchema, description: "Only for your own child: pass the numbers from [user message N] for messages relevant to this follow-up, including constraints that may apply. Omit or pass [] to attach none." } } : {}),
      ...(workflowTargets ? { targets: { type: "array", items: { type: "string" }, description: "Only for a workflow that you launched: item keys or named-agent ids from process status; later agents that the address covers also read it. Omit for the whole workflow." } } : {}),
      wait: { type: "boolean", description: `Wait for a reply from your parent session${startsAgents(has) ? " or your own child session" : ""}, only when you cannot continue without it.${workflowTargets ? " To wait for a workflow to complete, use process wait." : ""}` },
    },
    required: ["target", "to"],
    additionalProperties: false,
  };
}

/** `tasks` is the background work of the caller's run, which holds each
 *  reply wait; a run without one cannot wait. `unattendedChat` selects the
 *  form and the result text of an unattended chat, which name no list_sessions.
 *  `has` is described at `messageSessionToolDefinition`. A workflow agent
 *  can select the words in its brief as the first user message. */
export function createMessageSessionTool(sessions: SessionMessaging, tasks?: ReplyWaitTasks, unattendedChat = false, has: CapabilityCheck = () => true, briefedPersonWords?: string): RuntimeTool {
  const reasons = reasonText(unattendedChat, has);
  return {
    ...messageSessionToolDefinition(unattendedChat, has),
    async execute(input, context): Promise<ToolResult> {
      const to = typeof input.to === "string" ? input.to.trim() : "";
      const text = typeof input.text === "string" ? input.text.trim() : "";
      const wait = input.wait === true;
      const target = input.target;
      if (target !== "session" && target !== "workflow") return { content: 'message_session requires target "session" or "workflow".', outcome: "error" };
      if (target === "workflow" && wait) return { content: WORKFLOW_WAIT_REFUSAL, outcome: "error" };
      if (target === "session" && input.targets !== undefined) return { content: "An agent-session target takes no targets. Select a workflow target for direction.", outcome: "error" };
      const targets = parseWorkflowTargets(input.targets);
      if (!to) return { content: "message_session requires to, the id of the selected session or workflow target.", outcome: "error" };
      if (!text && !wait) return { content: "message_session requires a non-empty `text`, or `wait: true` to wait without a message.", outcome: "error" };
      if (targets === null) return { content: "message_session `targets` must be a list of item keys or agent ids, each a non-empty string.", outcome: "error" };
      if (targets !== undefined && !text) return { content: "message_session `targets` needs a `text` for those items or agents.", outcome: "error" };
      if (wait && !tasks) return { content: "This session cannot wait for a reply. Send the message without `wait`.", outcome: "error" };
      const images = await resolveForwardedImages(input.images, context);
      if (!images.ok) return { content: images.error, outcome: "error" };
      if (images.attachments.length > 0 && !text) return { content: "message_session `images` needs a `text` that tells the recipient what the images are for.", outcome: "error" };
      const { sessionId, conversationId, toolUseId } = context;
      if (!sessionId || !conversationId || !toolUseId) return { content: "message_session runs only in a session conversation.", outcome: "error" };
      const tree = await context.committedTree?.();
      const anchor = context.parentToolUseId ? { parentToolUseId: context.parentToolUseId } : toolUseId;
      const selection = resolveUserMessages(input.user_messages, tree, anchor, briefedPersonWords);
      if (!selection.ok) return { content: selection.error, outcome: "error" };
      if (selection.personWords !== undefined && !text) return { content: "message_session needs text to forward user_messages.", outcome: "error" };
      const exchange = text && tree ? lastMessageFrom(tree, to) : undefined;
      const result = await sessions.send({
        sender: { sessionId, conversationId, toolUseId, hop: context.turnHop?.() ?? 0 },
        target,
        to,
        ...(text ? { text } : {}),
        ...(images.attachments.length > 0 ? { attachments: images.attachments } : {}),
        ...(targets ? { targets } : {}),
        ...(exchange ? { exchange } : {}),
        ...(wait && tasks ? { wait: tasks } : {}),
        handBack: true,
        ...(selection.personWords === undefined ? {} : { personWords: selection.personWords }),
      });
      // The call carries only the id; the result names the recipient for its
      // row, and the row of a held message states why it waits.
      const details = {
        ...(result.name !== undefined ? { targetName: result.name } : {}),
        ...(result.status === "held" && text ? { statusMessage: `Held: ${reasons[result.reason]}.` } : {}),
      };
      return {
        content: messageSessionResultText(result, text.length > 0, wait, target, reasons),
        outcome: result.status === "refused" ? "error" : "ok",
        ...(Object.keys(details).length > 0 ? { details } : {}),
      };
    },
  };
}
