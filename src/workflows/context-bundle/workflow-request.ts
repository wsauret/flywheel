import { quoteAgentText } from "../../infra/providers/llm/conversation/quoted-tags.js";
import { redactSecrets } from "../../infra/redact-secrets.js";
import { ADDENDA_FRAMING, personWordsSection } from "../../infra/definitions/agent-assets/person-words.js";
import type { WorkflowMessageAddress } from "./context-facts.js";
import type { ContextAddendum, WorkflowRequest } from "./context.js";
import type { ChatAttachment } from "../../infra/substrate/events/chat-input.js";
import { quoteContextFileNotices, type ShowSection } from "./context-files.js";

/** The tier rule that every reader of addenda follows (ARCH-AGENCY-016). */
const ADDENDUM_TIER_RULE = "Each addition is direction unless it has a \"Design intent\" heading. Direction never overrides the approved design intent that you inherited. Follow direction, and record a deviation when evidence contradicts it. Within one tier, later text applies where it conflicts with earlier text.";

function quoteRequestText(text: string): string {
  return quoteContextFileNotices(quoteAgentText(text));
}

function addressText(address: WorkflowMessageAddress): string {
  switch (address._tag) {
    case "workflow": return "the workflow";
    case "item": return `item "${address.key}"`;
    case "agent": return `agent "${address.definitionId}"`;
  }
}

/** Who sent an addendum, and the agent that read it or the items and
 *  agents that its sender addressed. */
function addendumHeading(addendum: ContextAddendum): string {
  const sender = addendum.source.kind === "parent" ? `the parent "${addendum.source.name}"` : "the person";
  return "readBy" in addendum
    ? `From ${sender}, read by agent "${addendum.readBy.agentName}":`
    : `From ${sender}, addressed to ${addendum.addressedTo.map(addressText).join(" and ")}:`;
}

function renderAddendum(addendum: ContextAddendum, index: number): string {
  return [
    `${index + 1}. ${addendumHeading(addendum)}`,
    quoteRequestText(addendum.text),
    ...(addendum.personWords === undefined ? [] : [`The person said: ${quoteRequestText(addendum.personWords)}`]),
    ...("attachments" in addendum && addendum.attachments !== undefined ? [`You receive the ${addendum.attachments.length} attachment(s) of this message after this request.`] : []),
    ...(addendum.attachmentCount === undefined ? [] : ["This message had attachments that later agents do not receive."]),
  ].join("\n");
}

/** Render the run's per-agent request: the launch description with reserved tags quoted, the structured
 *  launch input as JSON when the launch passed one, then each addendum in
 *  recorded order under the tier rule. The inherited intent belongs
 *  to the workflow-shared system tier, not this private request. `show`
 *  decides how the structured input reaches the agent; the description and the
 *  addenda always stay in it, because they direct the agent. */
function renderWorkflowRequest(request: WorkflowRequest, show: ShowSection): string {
  return [
    quoteRequestText(request.original),
    ...(request.input === undefined ? [] : [show("workflow-input", { heading: "### Workflow input", body: `\`\`\`json\n${JSON.stringify(request.input, null, 2)}\n\`\`\`` })]),
    ...(request.addenda.length === 0 ? [] : ["### Added since launch", ADDENDUM_TIER_RULE, ...request.addenda.map(renderAddendum)]),
  ].join("\n\n");
}

/** The framing of the launch description in the prompt of an agent. The
 *  description reaches every agent, so its scope binds the agent
 *  (PI-AGENT-029). But the launching chat wrote it to start the workflow, so an
 *  agent that took it as its task would redo the whole run, or launch the
 *  workflow again. The agent's own brief and declared inputs are its task. */
const REQUEST_FRAMING = "The chat that launched this workflow wrote the description in the next section. It is background for your brief, not your task. Your task is the instructions of your brief, with the inputs that this message gives. Do only that part of the work: do not do the work of other agents, and do not start a workflow for the description. Keep your work within the scope and the limits that the description states. The approved design intent that you inherited, if any, is fixed, and your work must agree with it.";

/** Render the request part of an agent's context bundle: the framing in its
 *  own section, the request under `## Launch Description`, then what the
 *  person said in a section of its own. The framing stays out of the
 *  description's section, so the text under that heading is the description
 *  alone, and an agent that copies it verbatim copies no framing. */
export function renderWorkflowRequestSection(request: WorkflowRequest, show: ShowSection): string {
  const framing = [REQUEST_FRAMING];
  if (request.addenda.length > 0) framing.push(ADDENDA_FRAMING);
  return [
    "## How To Use The Launch Description", framing.join(" "), "## Launch Description", renderWorkflowRequest(request, show),
    ...(request.personWords === undefined ? [] : [show("person-words", { ...personWordsSection(request.personWords, "brief"), binding: true })]),
  ].join("\n\n");
}

/** Additions are always inline and in admission order. Match the recorded sequence,
 *  not later additions that became visible while the agent was stopped. The opening
 *  passes through the system-turn redactor before it commits. */
function recordedRequest(request: WorkflowRequest, opening: string): WorkflowRequest {
  // The description itself can contain a prior request, including its own additions.
  const description = `${ADDENDA_FRAMING}\n\n## Launch Description\n\n${redactSecrets(quoteRequestText(request.original))}`;
  const launch = opening.indexOf(description);
  const start = launch === -1 ? -1 : opening.indexOf(ADDENDUM_TIER_RULE, launch + description.length);
  let at = start + ADDENDUM_TIER_RULE.length;
  const addenda: ContextAddendum[] = [];
  if (start !== -1) {
    for (const [index, addition] of request.addenda.entries()) {
      const rendered = "\n\n" + redactSecrets(renderAddendum(addition, index));
      if (!opening.startsWith(rendered, at)) break;
      addenda.push(addition);
      at += rendered.length;
    }
  }
  return { ...request, addenda };
}

/** Everything the person said that `request` holds, oldest first: the words
 *  of the launch, then those of each addendum whose key `counts` admits. */
export function requestPersonWords(source: WorkflowRequest, counts: (addendumKey: string) => boolean, opening?: string | null): string | undefined {
  if (opening === null) return undefined;
  const request = opening === undefined ? source : recordedRequest(source, opening);
  const added = request.addenda.filter(({ key }) => counts(key)).map((addendum) => addendum.source.kind === "person" ? addendum.text : addendum.personWords);
  const words = [request.personWords, ...added].filter((part) => part !== undefined);
  return words.length === 0 ? undefined : words.join("\n\n");
}

/** The attachments that open an agent with `request`: the launch images, then the attachments of each addressed
 *  message that the agent reads, in recorded order (PI-INTERACTION-193). */
export function workflowRequestAttachments(request: WorkflowRequest): readonly ChatAttachment[] {
  return [...request.attachments ?? [], ...request.addenda.flatMap((addendum) => "attachments" in addendum ? addendum.attachments ?? [] : [])];
}
