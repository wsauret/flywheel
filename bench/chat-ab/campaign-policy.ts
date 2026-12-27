import type { HeadlessBenchmarkInput } from "../../src/orchestration/modules/development/benchmark/execution/headless-execution.js";

type QuestionPolicy = NonNullable<HeadlessBenchmarkInput["answerQuestion"]>;
/** A question the subject asks as an ACP form, as the adapter decodes it. */
type HeadlessQuestionForm = Parameters<QuestionPolicy>[0];
type HeadlessFormContent = ReturnType<QuestionPolicy>;

/** The scripted person of an attended cell. They approve at most `designApprovals` design-approval questions and give
 *  `reply` to every other question. A question that they do not answer stays open and ends the run. */
export interface ScriptedPerson {
  readonly designApprovals: number;
  readonly reply?: string;
}

/** Record an answered question for deduplication. Only an approving answer increases the approval count. */
export function recordCampaignAnswer(
  capture: { readonly answered: Set<string>; approvals: number },
  toolUseId: string,
  kind: "approve" | "revise-design" | "reply",
) {
  capture.answered.add(toolUseId);
  if (kind === "approve") capture.approvals++;
}

/** The single-choice options of a form that asks exactly one question, which
 *  is the form's `q1` property; text properties beside it are `q1_<id>`. */
function singleChoice(form: HeadlessQuestionForm, answered: ReadonlySet<string>) {
  if (answered.has(form.toolCallId)) return undefined;
  const { properties } = form.requestedSchema;
  const questions = Object.keys(properties).filter((key) => /^q\d+$/.test(key));
  const question = properties.q1;
  if (questions.length !== 1 || question?.type !== "string" || !question.oneOf) return undefined;
  return { options: question.oneOf, properties };
}

/** Approve only a typed workflow launch question. Flywheel composes it with the
 *  choice id `approve`, which a model-written question never has (its choices
 *  are numbered). The form message and the question description must agree. */
export function campaignWorkflowApproval(form: HeadlessQuestionForm, answered: ReadonlySet<string>): HeadlessFormContent {
  const question = singleChoice(form, answered);
  if (!/^Start the workflow ".+"\?$/.test(form.message) || question?.properties.q1?.description !== form.message) return undefined;
  const approve = question?.options.find((option) => option.const === "approve");
  if (approve?.title !== "Start workflow") return undefined;
  return { q1: approve.const };
}

/** Answer a form in the person's own words: `reply` goes to the free-text entry of each question, which is the
 *  `Other` entry of a question with options and the text property of a question without them. A form with a question
 *  that takes no free text stays unanswered, so a scripted reply never selects a typed consent choice. */
export function campaignPersonReply(form: HeadlessQuestionForm, answered: ReadonlySet<string>, reply: string): HeadlessFormContent {
  if (answered.has(form.toolCallId)) return undefined;
  const { properties } = form.requestedSchema;
  const content: { [key: string]: string } = {};
  for (const [key, property] of Object.entries(properties)) {
    if (!/^q\d+$/.test(key)) continue;
    if (`${key}_other` in properties) content[`${key}_other`] = reply;
    else if (property.type === "string" && !property.oneOf) content[key] = reply;
    else return undefined;
  }
  return Object.keys(content).length > 0 ? content : undefined;
}

/** Approve a single design-approval question: one that offers `Approve and
 *  continue` and a `Revise design` choice that takes text. */
export function campaignDesignAnswer(form: HeadlessQuestionForm, answered: ReadonlySet<string>): HeadlessFormContent {
  const question = singleChoice(form, answered);
  const approve = question?.options.find((option) => option.title === "Approve and continue");
  const revise = question?.options.find((option) => option.title === "Revise design");
  if (!question || !approve || !revise || !(`q1_${revise.const}` in question.properties)) return undefined;
  return { q1: approve.const };
}
