import type { QuestionBlock, QuestionImage } from "@infra/substrate/events/output-blocks"
import { questionRecordDetail, questionRecordState } from "../../../../protocol/client/chat/questions/question-settlement.js"

/** Present the actual question and its answer as a nested Ask User result. */
export function adaptQuestionHistoryRows(block: QuestionBlock) {
  return block.questions.map(({ question }) => ({
    name: question,
    ...questionRecordDetail(questionRecordState(block, question), block.chosen?.[question]),
  }))
}

/** The chosen options of one answered question that carry an image, in the
 *  order the question lists them. History shows only what the person chose. */
export function chosenImageChoices(block: QuestionBlock, questionIndex: number): { choiceId: string; label: string; image: QuestionImage }[] {
  const question = block.questions[questionIndex]
  const chosen = question ? block.chosen?.[question.question] : undefined
  if (!question || !chosen) return []
  return question.choices.flatMap((choice) => choice.kind === "option" && choice.image && choice.choiceId !== undefined && chosen.includes(choice.choiceId)
    ? [{ choiceId: choice.choiceId, label: choice.label, image: choice.image }]
    : [])
}
