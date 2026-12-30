import { singleLine, strField } from "../detail-helpers.js";
import type { ToolDisplay } from "../types.js";

/** The experiment tools: starting and settling an experiment are bookkeeping,
 *  and a measurement run is a command whose output the row keeps. */
export const experimentDisplays: readonly ToolDisplay[] = [
  {
    name: "optimize",
    action: "shell_exec",
    displayName: "Optimize",
    isOptimistic: false,
    getDetail: (input) => singleLine(strField(input, "idea") ?? strField(input, "brief") ?? strField(input, "action") ?? "") ?? null,
  },
  {
    name: "init_experiment",
    action: "ui_meta",
    displayName: "Start Experiment",
    isOptimistic: false,
    getDetail: (input) => singleLine(strField(input, "name") ?? "") ?? null,
  },
  {
    name: "run_experiment",
    action: "shell_exec",
    displayName: "Run Experiment",
    isOptimistic: false,
    getDetail: () => null,
  },
  {
    name: "log_experiment",
    action: "ui_meta",
    displayName: "Log Experiment",
    isOptimistic: false,
    getDetail: (input) => {
      const status = strField(input, "status")?.replaceAll("_", " ");
      const description = singleLine(strField(input, "description") ?? "");
      return [status, description].filter(Boolean).join(": ") || null;
    },
  },
];
