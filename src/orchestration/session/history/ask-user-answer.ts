import type { AgentInputAnswers } from "../../../protocol/session/question-protocol-types.js";
import type { AgentInputDecision, AgentInputQuestion } from "../agent-input/agent-input-facts.js";

const ANSWERED = "User answered:\n";

/** Whether the text of an `ask_user` result holds what the person answered. An answer that did not approve a decision
 *  is one too, although the model reads it as an error; a skipped or failed question is not. */
export function isAskUserAnswer(text: string): boolean {
  return text.startsWith(ANSWERED);
}

/** Render one answer set as the model reads it, one line for each question
 *  the call asked. A question without an answer is one the person skipped. */
function formatAskUserAnswers(request: readonly AgentInputQuestion[], answers: AgentInputAnswers): string {
  const lines = request.map(({ question }) => `- ${question}: ${answers[question]?.text ?? "(cancelled by the user)"}`);
  return `${ANSWERED}${lines.join("\n")}`;
}

export type AnsweredAskUserResult =
  | { readonly content: string; readonly outcome: "ok" }
  | { readonly content: string; readonly outcome: "cancelled" };

/** Build the model-visible result from the durable answer authority. Only the
 *  decision's one exact approving choice returns a usable confirmation id. */
export function answeredAskUserResult(
  request: readonly AgentInputQuestion[],
  answers: AgentInputAnswers,
  decision: AgentInputDecision | undefined,
  confirmationId: string,
): AnsweredAskUserResult {
  const content = formatAskUserAnswers(request, answers);
  if (!decision) return { content, outcome: "ok" };
  const answer = answers[decision.question];
  const approved = answer?.kind === "choice"
    && answer.selections.length === 1
    && answer.selections[0]?.choiceId === decision.approve.choiceId;
  return approved
    ? { content: `${content}\n\nConfirmation id for this decision: ${confirmationId}`, outcome: "ok" }
    : { content: `${content}\n\nThe user did not approve this decision.`, outcome: "cancelled" };
}
