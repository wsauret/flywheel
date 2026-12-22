import type { FrontendOutputBlock } from "../runtime/app-service-types.js"

const utf8Encoder = new TextEncoder()

function frontendUtf8Bytes(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

export function frontendOutputBlockBytes(block: FrontendOutputBlock): number {
  switch (block.kind) {
    case "text":
    case "thinking":
    case "userMessage":
      return frontendUtf8Bytes(block.content) + 64
    case "system":
      return frontendUtf8Bytes(block.message) + 64
    case "divider":
      return frontendUtf8Bytes(block.label) + 64
    case "degraded":
      return frontendUtf8Bytes(block.notice) + frontendUtf8Bytes(block.eventType) + 64
    case "tool":
      return frontendUtf8Bytes(block.name) + frontendUtf8Bytes(block.presentation.name) + frontendUtf8Bytes(block.presentation.detail) + (block.presentation.summary ? frontendUtf8Bytes(block.presentation.summary) : 0) + (block.invocationBody ? frontendUtf8Bytes(block.invocationBody.content) : 0) + (block.content ? frontendUtf8Bytes(block.content) : 0) + (block.imageText ? frontendUtf8Bytes(block.imageText) : 0) + (block.diff ? frontendUtf8Bytes(block.diff) : 0) + 128
    case "agentGroup":
      return block.label.length + block.description.length + (block.status === "error" ? block.failure.title.length + block.failure.message.length + block.failure.guidance.length + (block.failure.detail?.length ?? 0) : 0) + block.children.reduce((sum, child) => sum + frontendOutputBlockBytes(child), 128)
    case "question":
      return block.questions.reduce((sum, question) => sum + question.question.length + question.choices.reduce((choiceSum, choice) => choiceSum + choice.label.length, 0), 128)
  }
}
