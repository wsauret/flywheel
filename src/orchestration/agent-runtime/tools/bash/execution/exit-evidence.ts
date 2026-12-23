/** What the exit code of a settled command does not say: a failure that its
 *  last pipeline hides (PI-AGENT-180), and a search that found nothing
 *  (PI-INTERACTION-238). */

import { exitStatusPath, isWindows, type RuntimePlatform } from "../bash-script.js";
import { readShellStatusSource } from "../policy/bash-command-policy.js";
import type { ShellStatusSource } from "../policy/bash-status-source.js";

export interface ExitEvidence {
  /** The line that names the failures of earlier stages behind exit code 0. */
  readonly hiddenFailure?: string;
  /** The command is a search that ran correctly and found no match. */
  readonly noMatch?: true;
}

/** 128 + SIGPIPE: the next stage had read enough. */
const READER_STOPPED = 141;
/** What a search that found nothing, or a comparison that found a difference, exits with. GNU `xargs` reports 123 for it. */
const ANSWER_CODES = new Set([1, 123]);
/** The exit code, then at least two stages, each ended by a space, as the script writes them. */
const RECORDED_PIPELINE = /^\d{1,3} (?:\d{1,3} ){2,}$/;

/** The recorded statuses of the last pipeline. None when the script recorded
 *  nothing or something else, which never fails a command. */
async function recordedPipeline(logPath: string): Promise<readonly number[]> {
  const recorded = await Bun.file(exitStatusPath(logPath)).text().catch(() => "");
  return RECORDED_PIPELINE.test(recorded) ? recorded.trimEnd().split(" ").slice(1).map(Number) : [];
}

function hiddenFailureNote(codes: readonly number[]): string {
  const [earlier, noun] = codes.length === 1 ? ["An earlier command", "code"] : ["Earlier commands", "codes"];
  return `[${earlier} of the last pipeline failed with exit ${noun} ${new Intl.ListFormat("en", { type: "conjunction" }).format(codes.map(String))}. Exit code 0 is from its last command.]`;
}

export async function exitEvidence({ exitCode, command, logPath, statusSource, silent, platform = process.platform }: {
  readonly exitCode: number | null;
  readonly command: string;
  readonly logPath: string;
  /** The policy's parse of the command. Absent, the command is parsed here once the answer needs it. */
  readonly statusSource: ShellStatusSource | undefined;
  /** The command printed nothing. */
  readonly silent: boolean;
  /** The platform whose shell ran the command; this host's by default. */
  readonly platform?: RuntimePlatform | undefined;
}): Promise<ExitEvidence> {
  const source = async (): Promise<ShellStatusSource> => statusSource ?? await readShellStatusSource(command) ?? {};
  if (exitCode === 0) {
    const pipeline = await recordedPipeline(logPath);
    const earlier = pipeline.slice(0, -1);
    if (earlier.every((code) => code === 0 || code === READER_STOPPED)) return {};
    const { answeringStages } = await source();
    const matched = answeringStages?.length === pipeline.length ? answeringStages : undefined;
    const failed = earlier.filter((code, stage) => code !== 0 && code !== READER_STOPPED && !(matched ? matched[stage] && ANSWER_CODES.has(code) : code === 1));
    return failed.length === 0 ? {} : { hiddenFailure: hiddenFailureNote(failed) };
  }
  if (exitCode === null || !ANSWER_CODES.has(exitCode)) return {};
  const { finalSearch } = await source();
  // PowerShell exits with 1 for a program that it cannot find. Whatever else fails with the code of an empty search
  // prints its reason, so a command that printed nothing searched and found nothing.
  const certain = finalSearch === "direct" && !isWindows(platform);
  return finalSearch !== undefined && (certain || silent) ? { noMatch: true } : {};
}
