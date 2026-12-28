import { ASK_USER_CANCELLED_RESULT, askUserLeadingContext, normalizeAskUserInput } from "../../../../infra/substrate/output/tools/displays/ask-user.js";
import type { QuestionEntry } from "../../../../infra/substrate/events/output-blocks.js";
import { isRecord } from "../../../../infra/guards/record.js";
import { stageSessionContentBatches } from "../../../../infra/substrate/session-content.js";
import { planStoredAttachment } from "../../../../infra/substrate/stored-images.js";
import type { SessionFactWriter } from "../../../session/persistence/session-fact-writer.js";
import { shownImageSchema } from "../input/image-source.js";
import { resolveForwardedImages } from "../environment/forwarded-images.js";
import { imageDimensions } from "../read/image-resize.js";
import type { AskUserController, AskUserResult } from "./ask-user-controller.js";
import type { AgentInputDecision, AgentInputQuestion, QuestionImageReference } from "../../../session/agent-input/agent-input-facts.js";
import { questionRows } from "../../../session/agent-input/agent-input-projection.js";
import { answeredAskUserResult } from "../../../session/history/ask-user-answer.js";
import { landWorkflowChanges, type ResolveWorkflowLaunchTarget, workflowLaunchDecision, workflowRefusalText } from "../definitions/workflow-launch.js";
import { prepareWorkflowSource } from "../definitions/workflow-staging.js";
import { workflowSource } from "../../../../infra/substrate/output/tools/workflow-call-source.js";
import type { RuntimeTool, ToolContext, ToolResult } from "../types.js";

interface AskUserInput {
  [key: string]: unknown;
}

/** The image of an option or of one of `questions` (PI-INTERACTION-195). The top-level `image` field alone states
 *  how to name an image, so the schema states it once (ARCH-CONTEXT-035). */
const nestedImageField = (subject: string) => ({ type: "string", description: `One image for ${subject}, named like the top-level \`image\`.` }) as const;

const OPTION_SCHEMA = {
  type: "object",
  properties: {
    label: { type: "string", description: "1-5 words." },
    description: { type: "string", description: "One sentence." },
    recommended: { type: "boolean", description: "Your suggested default. Put it first." },
    requires_text: { type: "boolean", description: "The user must add text when choosing this option." },
    image: nestedImageField("this option"),
  },
  required: ["label"],
  additionalProperties: false,
} as const;

const HEADER_FIELD = { type: "string", description: "Short tab label, at most 12 characters." } as const;

const QUESTION_SCHEMA = {
  type: "object",
  properties: {
    question: { type: "string", description: "Phrase it to stand on its own." },
    header: HEADER_FIELD,
    image: nestedImageField("this question"),
    options: { type: "array", minItems: 1, items: OPTION_SCHEMA },
    multi_select: { type: "boolean" },
  },
  required: ["question", "options"],
  additionalProperties: false,
} as const;

const DEFINITION_OVERRIDE_DECISION_FIELD = {
  definition_override: {
    type: "object",
    properties: { preparation_id: { type: "string" } },
    required: ["preparation_id"],
    additionalProperties: false,
  },
} as const;

const WORKFLOW_LAUNCH_DECISION_FIELD = {
  workflow_launch: {
    type: "object",
    description: "Approve one workflow launch. Flywheel writes the question and choices from the workflow file; approval returns the confirmation_id that the workflow call must carry.",
    properties: {
      source: {
        type: "object",
        description: "Exactly as the workflow call names it.",
        properties: {
          kind: { type: "string", enum: ["path", "content"] },
          path: { type: "string", description: "Required when kind is path: the workflow file." },
          content: { type: "string", description: "Required when kind is content: the workflow YAML." },
        },
        required: ["kind"],
        additionalProperties: false,
      },
    },
    required: ["source"],
    additionalProperties: false,
  },
} as const;

/** The typed decisions available in this session. A decision kind appears only
 *  when its surface exists, and a session with no decision kind advertises no
 *  `decision` property at all rather than an empty shell. */
function decisionSchema(deps: AskUserToolDeps): AskUserInput | undefined {
  const properties = {
    ...(deps.definitionOverrideProposal === undefined ? {} : DEFINITION_OVERRIDE_DECISION_FIELD),
    ...(deps.workflowLaunch === undefined ? {} : WORKFLOW_LAUNCH_DECISION_FIELD),
  };
  if (Object.keys(properties).length === 0) return undefined;
  return {
    type: "object",
    description: "Name exactly one typed decision that this question decides.",
    properties,
    additionalProperties: false,
  };
}

function askUserInputSchema(deps: AskUserToolDeps): AskUserInput {
  const decision = decisionSchema(deps);
  return {
    type: "object",
    properties: {
      question: { type: "string", description: "One question, phrased to stand on its own. For 2-5 questions, use `questions` instead." },
      header: HEADER_FIELD,
      image: shownImageSchema("this question"),
      options: { type: "array", minItems: 1, items: OPTION_SCHEMA },
      multi_select: { type: "boolean" },
      context: { type: "string", description: "Everything the user needs to answer, addressed to the user. It renders as your reply above the question and is the only text sure to reach the user: other prose in your turn can land in thinking, which the user never sees. When the question decides a proposal, plan, or design, put the complete proposal here. Never point to material that the user has not received, such as 'the design above' or 'as before'." },
      questions: { type: "array", minItems: 1, maxItems: 5, items: QUESTION_SCHEMA },
      ...(decision === undefined ? {} : { decision }),
    },
    required: ["context"],
    additionalProperties: false,
  };
}

/** When a chat agent may ask through the decision UI. This tool's description states it; the chat body states it
 *  only for a host that serves its own ask tool. */
export const ASK_USER_DISCUSSION_RULE = "While the user is asking questions or discussing, reply in prose and keep the discussion going. Call `ask_user` only after the discussion settles, for a final confirmation or a decision you cannot make yourself.";

const ASK_USER_BASE: Pick<RuntimeTool, "name" | "action" | "description" | "unboundedDuration" | "isConcurrencySafe" | "deferUntilAssistantCommitted" | "directOnly"> = {
  name: "ask_user",
  action: "ask_user",
  description: [
    "Ask the user multiple-choice questions.",
    ASK_USER_DISCUSSION_RULE,
    "When you need the answer to continue, call this tool in the same turn as your explanation. Do not end that turn with a prose request for the user to reply.",
    // The call stops the turn, so a question comes last and a small choice gets no question (PI-AGENT-137).
    "This call blocks: your turn stops until the user answers, and the user can be away for a long time. Only work that already runs in the background continues. So ask only when you cannot continue without the answer, and ask last: first finish all other work that does not depend on the answer, or start it in the background when it runs long. Do not ask about a small or reversible choice: decide it, continue, and report the choice in your final message.",
    "The UI adds an \"Other\" option, so do not add one.",
  ].join(" "),
  // Legitimately blocks on a human, which can take far longer than any
  // other tool call; the dispatcher's generic inactivity watchdog would
  // otherwise kill a question the user simply hasn't answered yet.
  unboundedDuration: true,
  // Doesn't mutate shared state; runs freely alongside anything else.
  isConcurrencySafe: true,
  deferUntilAssistantCommitted: true,
  directOnly: "It stops the turn until the person answers.",
};

const ASK_USER_NEEDS_VISIBLE_TEXT =
  "This question was not shown: the turn that asked it carried no visible reply text, and the user never sees your thinking. Call ask_user again with the `context` field set to everything the user needs to answer, addressed to the user, including the complete proposal or plan being decided; it renders as your reply text above the question and is the only text guaranteed to reach the user. An identical retry without `context` or visible text fails again.";

export interface AskUserToolDeps {
  /** Resolves the workflow file one launch approval names. Wired only
   *  while Workflows is in ASK, which is the only mode where a launch needs an
   *  approval to carry. */
  workflowLaunch?: ResolveWorkflowLaunchTarget;
  definitionOverrideProposal?: (preparationId: string) => { readonly summary?: string } | undefined;
}

export function createAskUserTool(controller: AskUserController, deps: AskUserToolDeps): RuntimeTool {
  return {
    ...ASK_USER_BASE,
    inputSchema: askUserInputSchema(deps),
    prepareAdmission: async (input, context) => {
      let changed = false;
      const options = (value: unknown) => {
        if (!Array.isArray(value)) return value;
        return value.map(option => {
          if (typeof option !== "string") return option;
          changed = true;
          return { label: option };
        });
      };
      const repaired = {
        ...input,
        ...(input.options === undefined ? {} : { options: options(input.options) }),
        ...(Array.isArray(input.questions) ? { questions: input.questions.map(question =>
          typeof question === "object" && question !== null && !Array.isArray(question)
            ? { ...question, ...("options" in question && Object.hasOwn(question, "options") ? { options: options(question.options) } : {}) }
            : question) } : {}),
      };
      const notices = changed ? ["Note: string options were read as option labels."] : [];
      const { decision } = input;
      const launch = isRecord(decision) && isRecord(decision.workflow_launch) ? (await prepareWorkflowSource(decision.workflow_launch, context)).repair : undefined;
      if (launch) notices.push(launch.notice);
      if (notices.length === 0) return {};
      return { repair: { input: { ...repaired, ...(launch && isRecord(decision) ? { decision: { ...decision, workflow_launch: launch.input } } : {}) }, notice: notices.join("\n") } };
    },
    async execute(input: AskUserInput, context: ToolContext): Promise<ToolResult> {
      const bound = await resolveDecision(input, deps, context);
      if (bound && "error" in bound) return { content: bound.error, outcome: "error" };
      // A bound decision drops every question the model wrote, so an image in
      // either input shape would vanish without a word: refuse both.
      const named = [input, ...(Array.isArray(input.questions) ? input.questions : [])];
      if (bound && named.some((question) => questionImageSources(question, 0).length > 0)) return { content: BOUND_DECISION_IMAGE_REFUSAL, outcome: "error" };
      const sources = Array.isArray(input.questions) ? input.questions.flatMap(questionImageSources) : questionImageSources(input, 0);
      // Every question depends on visible explanation the user can read:
      // either the turn's committed reply text or the call's own `context`
      // field, which renders as reply text above the question. This includes
      // bound decisions: Flywheel composes their question text, but the
      // agent's own reasoning for asking now must still reach the user, or a
      // launch approval arrives with no visible reply at all. When neither
      // exists (the prose lived in thinking), reject before recording so the
      // model re-asks with context instead of the user meeting a bare question.
      if (askUserLeadingContext(input) === undefined && context.turnHasVisibleText?.() === false) {
        return { content: ASK_USER_NEEDS_VISIBLE_TEXT, outcome: "error" };
      }
      const normalized = bound ? { success: true as const, questions: [bound.question] } : normalizeAskUserInput(input);
      if (!normalized.success) return { content: normalized.message, outcome: "error" };
      const toolUseId = context.toolUseId;
      if (!toolUseId) return { content: "Ask User requires a tool call id.", outcome: "error" };
      if (!context.sessionEventWriter || !context.conversationId) {
        return { content: "Ask User requires durable session context.", outcome: "error" };
      }
      const images = await resolveQuestionImages(sources, context);
      if ("error" in images) return { content: images.error, outcome: "error" };
      const shown = (question: number, choice?: number) => images.find((image) => image.question === question && image.choice === choice);
      // Normalization reads no image, so its questions carry none to drop.
      const request: AgentInputQuestion[] = normalized.questions.map(({ image: _none, choices, ...question }, index) => withImage({
        ...question,
        choices: choices.map((choice, choiceIndex) => {
          if (choice.kind === "freeform") return choice
          const { image: _noImage, choiceId, ...option } = choice
          if (!choiceId) throw new Error("Ask User normalization omitted a choice id.")
          return withImage({ ...option, choiceId }, shown(index, choiceIndex)?.reference)
        }),
      }, shown(index)?.reference))
      try {
        await stageQuestionImages(images, context.sessionEventWriter);
        const stored = await context.sessionEventWriter.record({
          type: "agent_input.requested",
          version: 3,
          actor: "agent",
          payload: {
            interactionId: toolUseId,
            conversationId: context.conversationId,
            toolUseId,
            request,
            ...(bound ? { decision: bound.decision } : {}),
          },
        });
        if (!stored) return { content: "Ask User could not save the question.", outcome: "error" };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { content: `Ask User could not save the question: ${message}`, outcome: "error" };
      }

      const result: AskUserResult = await controller.ask(toolUseId, questionRows(request), context.signal);
      if (result.kind === "suspended") return { content: "", outcome: "interrupted", suspendTurn: true };
      if (result.kind === "cancelled") {
        // "cancelled", not "error": the user declined, nothing failed. The
        // model still sees is_error so it never treats this as an answer.
        return { content: ASK_USER_CANCELLED_RESULT, outcome: "cancelled" };
      }
      return answeredAskUserResult(request, result.answers, bound && !("error" in bound) ? bound.decision : undefined, toolUseId);
    },
  };
}

const BOUND_DECISION_IMAGE_REFUSAL = "A typed decision shows only the question and choices that Flywheel writes, so it takes no `image`. Call ask_user again without `image`.";

/** Where the call puts one image: the index of its question, and the index of
 *  its option for an option's image. The indexes follow the normalized
 *  questions and choices, which keep the order of the input. */
interface ImageSource {
  readonly question: number;
  readonly choice?: number;
  readonly source: unknown;
}

/** Every `image` that one question of the input names, on the question and
 *  on its options. `questions` replaces the top-level question when both are
 *  present, as normalization reads them, so a caller picks one shape. */
function questionImageSources(question: unknown, index: number): ImageSource[] {
  if (!isRecord(question)) return [];
  const options: unknown[] = Array.isArray(question.options) ? question.options : [];
  return [
    ...(question.image === undefined ? [] : [{ question: index, source: question.image }]),
    ...options.flatMap((option, choice) => isRecord(option) && option.image !== undefined ? [{ question: index, choice, source: option.image }] : []),
  ];
}

interface QuestionImageCopy {
  readonly question: number;
  readonly choice?: number;
  readonly reference: QuestionImageReference;
  readonly nodes: ReturnType<typeof planStoredAttachment>["nodes"];
}

/** Loads every image of the call as forwarded images load, with the same read grant and the same downscale, and
 *  plans its copy into the session content tree, so the question keeps showing it after its file changes
 *  (PI-INTERACTION-195). The first image that cannot load refuses the whole call before anything is stored. */
async function resolveQuestionImages(sources: readonly ImageSource[], context: ToolContext): Promise<QuestionImageCopy[] | { error: string }> {
  const copies: QuestionImageCopy[] = [];
  for (const { question, choice, source } of sources) {
    if (typeof source !== "string" || source.trim().length === 0) return { error: "`image` must be an image id or an image file path." };
    const resolved = await resolveForwardedImages([source], context);
    if (!resolved.ok) return { error: resolved.error };
    const [attachment] = resolved.attachments;
    if (!attachment) return { error: `Cannot show ${source}: it holds no image.` };
    const size = await imageDimensions(attachment.data);
    if (!size) return { error: `Cannot show ${source}: its width and height cannot be read.` };
    const planned = planStoredAttachment(attachment);
    copies.push({
      question,
      ...(choice === undefined ? {} : { choice }),
      reference: { attachment: planned.stored, ...size },
      nodes: planned.nodes,
    });
  }
  return copies;
}

/** Stages the bytes of each image before the request fact that references them, which the writer proves. */
async function stageQuestionImages(images: readonly QuestionImageCopy[], writer: SessionFactWriter): Promise<void> {
  for (const image of images) await stageSessionContentBatches(image.nodes, (nodes) => writer.stageSessionContentNodes(nodes));
}

function withImage<Value extends object, Image>(value: Value, image: Image | undefined): Value | (Value & { image: Image }) {
  return image === undefined ? value : { ...value, image };
}

type BoundDecision = { decision: AgentInputDecision; question: QuestionEntry } | { error: string };
interface DefinitionOverrideDecisionInput {
  preparation_id?: string;
}

interface WorkflowLaunchDecisionInput {
  source?: unknown;
}


/** Bind this question to the one typed decision it decides. The model names the
 *  kind and the intent; every word the user reads and every stable choice id
 *  comes from Flywheel's own record of what that intent is. */
async function resolveDecision(input: AskUserInput, deps: AskUserToolDeps, context: ToolContext): Promise<BoundDecision | undefined> {
  const raw = input.decision;
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null) return { error: "decision must be an object naming one decision kind." };
  if ("definition_override" in raw && raw.definition_override !== undefined) {
    if (typeof raw.definition_override !== "object" || raw.definition_override === null) return { error: "definition_override requires preparation_id." };
    return resolveDefinitionOverrideDecision(raw.definition_override, deps.definitionOverrideProposal);
  }
  if ("workflow_launch" in raw && raw.workflow_launch !== undefined) {
    if (typeof raw.workflow_launch !== "object" || raw.workflow_launch === null) return { error: "workflow_launch must be an object with source." };
    return await resolveWorkflowLaunchDecision(raw.workflow_launch, deps.workflowLaunch, context);
  }
  return { error: "decision requires one decision kind." };
}

function resolveDefinitionOverrideDecision(raw: DefinitionOverrideDecisionInput, resolve: AskUserToolDeps["definitionOverrideProposal"]): BoundDecision {
  if (!resolve) return { error: "This session has no definition override proposal surface." };
  if (typeof raw.preparation_id !== "string" || !raw.preparation_id) return { error: "definition_override requires preparation_id." };
  const preparationId = raw.preparation_id;
  const proposal = resolve(preparationId);
  if (!proposal?.summary) return { error: `No prepared definition override ${preparationId}. Prepare it again.` };
  const question = `Apply this definition override resolution?\n\n${proposal.summary}`;
  const approve = { choiceId: "approve", label: "Approve the override resolution" } as const;
  const reject = { choiceId: "reject", label: "Reject the override resolution" } as const;
  return {
    decision: { kind: "definition_override", preparationId, question, approve, reject },
    question: { question, header: "Override", choices: [{ kind: "option", ...approve }, { kind: "option", ...reject }, { kind: "freeform", label: "Other" }], multiSelect: false },
  };
}

/** Compose the launch approval of one source. The model names only the
 *  source; Flywheel resolves it and owns the question and choices, so an
 *  approval can only authorize that workflow file as it is now. */
async function resolveWorkflowLaunchDecision(launch: WorkflowLaunchDecisionInput, workflowLaunch: ResolveWorkflowLaunchTarget | undefined, context: ToolContext): Promise<BoundDecision> {
  if (workflowLaunch === undefined) return { error: "This session does not ask before launching a workflow, so a workflow_launch decision is not available. Call workflow directly." };
  const source = workflowSource(launch.source);
  if (source === undefined) return { error: "workflow_launch requires source with kind 'path' and a path, or kind 'content' and content." };
  if (source.kind === "path") {
    const refusal = await landWorkflowChanges(context);
    if (refusal) return refusal;
  }
  const target = await workflowLaunch(source);
  if ("error" in target) return { error: workflowRefusalText(target) };
  const launchDecision = workflowLaunchDecision(target);
  return {
    decision: { ...launchDecision.decision, kind: "workflow_launch" },
    question: {
      ...launchDecision.question,
      choices: launchDecision.question.choices.map((choice) => choice.kind === "option"
        ? { ...choice, kind: "option" }
        : { ...choice, kind: "freeform" }),
    },
  };
}
