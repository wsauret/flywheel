import { parseDuration } from "./duration.ts";

export interface Settings {
  readonly sessionTimeoutSeconds: number;
  readonly retentionDays: number;
}

/** Resolves the settings of one deployment from its config file values. */
export function loadSettings(config: { readonly sessionTimeout?: string; readonly retentionDays?: number }): Settings {
  if (config.retentionDays === undefined) throw new Error("retentionDays is required");
  return {
    sessionTimeoutSeconds: parseDuration(config.sessionTimeout ?? "30m"),
    retentionDays: config.retentionDays,
  };
}
