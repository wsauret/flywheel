import { Schema } from "effect"
import { redactSecrets } from "../../../infra/redact-secrets.js"

const noSecret = Schema.makeFilter((text: string) => redactSecrets(text) === text)

// Accept service credentials, not arbitrary process settings, executable paths or the logins of the host.
const reserved = /(?:^|[._/-])(?:aws|flywheel|mcp|git|github|gitlab|gh|glab|copilot|openai|anthropic|claude|chatgpt|deepseek|google|gcloud|gemini|vertex|antigravity|opencode|omp|openrouter|xai|grok|supergrok|ssh|gnupg|gnome-keyring|keychains?|cache|sso)(?:[._/-]|$)/i
const setting = /^(?:LD_|DYLD_|BASH|ENV_|SHELL_|NODE_|BUN_|PYTHON|RUBY|PERL|JAVA_|XDG_|NPM_CONFIG_|GIT_|SSL_|CURL_|SYSTEMD_|SUDO_)/i
const credential = /(?:^|_)(?:KEY|TOKEN|PASSWORD|PASS|SECRET|CREDENTIALS?|AUTH|URL|URI|DSN|USER|USERNAME|ACCOUNT|ID|PAT|PASSPHRASE)$/
const variable = Schema.String.check(Schema.isPattern(/^[A-Z][A-Z0-9_]{1,127}$/), noSecret, Schema.makeFilter((name) =>
  name.includes("_") && credential.test(name) && !setting.test(name) && !reserved.test(name)))
const relative = Schema.String.check(Schema.isMaxLength(240), Schema.isPattern(/^[.a-zA-Z0-9_-]+(?:\/[.a-zA-Z0-9_-]+)*$/),
  noSecret, Schema.makeFilter((path) => path.split("/").every((part) => !part.endsWith(".") && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part)) && !reserved.test(path)))
const environmentFile = relative.check(Schema.isPattern(/(?:^|\/)\.env(?:\.[^/]+)?$/i))
// A single data file in a CLI's home directory. Never a shell profile or an arbitrary home file.
const portableFile = relative.check(Schema.isPattern(/^\.[a-zA-Z0-9][\w.-]*\/(?:[\w.-]+\/)*(?:[\w.-]+\.(?:json|ya?ml|toml|ini|cfg|conf|properties|txt|pem|key|p8)|credentials?|token|config|auth)$/i))
const profile = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/), noSecret)

/** An exact source on the project computer. Environment files are project-relative, portable files home-relative. */
export const AccessSourceSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("env"), name: variable, file: Schema.optionalKey(environmentFile) }),
  Schema.Struct({ kind: Schema.Literal("file"), path: portableFile }),
  Schema.Struct({ kind: Schema.Literal("aws"), profile }),
])
export type AccessSource = typeof AccessSourceSchema.Type

/** A machine can receive only one value at each destination, even from different source files. */
export function accessDestination(source: AccessSource): string {
  switch (source.kind) {
    case "env": return `env:${source.name}`
    case "aws": return `aws:${source.profile}`
    case "file": return `file:${source.path}`
  }
}

// Short labels, not commands, assignments, URLs, log excerpts or encoded blobs.
const description = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9 .,()_+/-]{0,159}$/),
  noSecret, Schema.makeFilter((value) => !/[A-Za-z0-9_-]{32}/.test(value)))
const AccessProposalSchema = Schema.Struct({ source: AccessSourceSchema, purpose: description })
export type AccessProposal = typeof AccessProposalSchema.Type

export const AccessAssessmentSchema = Schema.Struct({
  digest: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_.-]{1,128}$/), noSecret),
  proposals: Schema.Array(AccessProposalSchema).check(Schema.isMaxLength(32), Schema.makeFilter((items) => new Set(items.map(({ source }) => accessDestination(source))).size === items.length)),
  gaps: Schema.Array(description).check(Schema.isMaxLength(32)),
})
export type AccessAssessment = typeof AccessAssessmentSchema.Type
