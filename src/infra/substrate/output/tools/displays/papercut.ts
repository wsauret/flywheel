import { strField, type ToolInput } from "../detail-helpers.js";
import { authoredText } from "../invocation-body.js";
import { redactSecrets } from "../../../../redact-secrets.js";
import type { ToolDisplay, ToolPresentationResolution } from "../types.js";

const TITLE_LIMIT = 96;

function papercutTitle(observation: string): string {
  const singleLine = redactSecrets(observation).replace(/\s+/gu, " ").trim();
  if (singleLine.length <= TITLE_LIMIT) return singleLine;
  return `${singleLine.slice(0, TITLE_LIMIT - 1).trimEnd()}…`;
}

function papercutPresentation(input: ToolInput): ToolPresentationResolution {
  const observation = strField(input, "observation");
  if (!observation) return "input_not_ready";
  return { name: "Papercut", detail: papercutTitle(observation) };
}

export const papercutDisplay: ToolDisplay = {
  name: "papercut_log",
  action: "ui_meta",
  displayName: "Papercut",
  isOptimistic: false,
  invocationBody: (input) => authoredText(strField(input, "observation")),
  getPresentation: papercutPresentation,
};

export const papercutDisposeDisplay: ToolDisplay = {
  name: "papercut_dispose",
  action: "ui_meta",
  displayName: "Close Papercut",
  isOptimistic: false,
  getDetail: (input) => strField(input, "disposition") ?? null,
};
