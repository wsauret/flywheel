# Boundaries Architecture Intent

This file states how Flywheel normalizes external input, keeps its own state strict, and handles secrets.

## ARCH-BOUNDARIES-001: Liberal at external boundaries, strict inside

External input, such as user config, provider streams, model tool-call arguments, network and SDK responses, and subprocess output, may vary. One boundary adapter accepts recoverable variation, normalizes it once into Flywheel's canonical typed shape, and returns a clear typed error when meaning is missing, ambiguous, or unsafe. Once data is Flywheel-owned state, current writers, workflow control, and post-recovery execution parse it strictly. Tolerant parsing exists only at external normalization and at the historical recovery boundary.
Not: Repair, normalization, or legacy branches on internal data downstream of its writer.

## ARCH-BOUNDARIES-002: Normalization lives in the adapter and repairs only clear meaning

Tolerance belongs in the boundary adapter, never in downstream consumers, and what the adapter publishes satisfies the internal contract. The adapter repairs only syntax, framing, ordering, or representation damage whose meaning is unambiguous. Otherwise it rejects the input or routes it through an explicit retry or clarification path. It never invents intent or defaults. Raw external evidence may be kept for audit but never becomes an alternate source of truth. Data that Flywheel sends to an external system uses the narrowest complete documented shape.
Not: Handling provider or model quirks after canonicalization, or relying on a receiver's tolerance for malformed output.

## ARCH-BOUNDARIES-004: The writer enforces invariants and the reader fails loudly

One strict schema gates every write before append, with no passthrough fields and no default on a field that the current producer always sets. Store constraints and workflow control gates reject illegal writes, and cross-event invariants live with the writer. Readers of owned facts, projections, workflow views, conversation trees, handoffs, and internal IPC treat malformed input as an invariant violation that names the position, the fact type, and a producer hint.
Because: A substrate that silently swallows malformed facts cannot honestly support replay, fork, or diff, and a default on an always-set field hides a writer that stopped setting it.
Not: Tolerant parsing, silent empty results, or skipped rows when reading Flywheel's own store.

## ARCH-BOUNDARIES-005: Durable user state is converted, never discarded

Credentials, model preferences, saved provider catalogs, configuration keys, and model and provider identifiers belong to the user and outlive the binary. A change to one of their shapes ships one idempotent conversion beside the owning store, which runs under that store's lock before any reader opens the file. A conversion is removed one month after the first release that no longer writes the old shape. A reader that meets an unknown shape warns and publishes nothing it did not read. Internal strictness never licenses treating user state as empty.

## ARCH-BOUNDARIES-006: Rebuildable caches convert first and never publish empty state

A rebuildable cache converts a known previous shape in place before its first read. A cache that is unreadable and cheap to rebuild may be rebuilt, and the rebuild is recorded, but its owner never silently publishes empty state. A saved provider catalog of a version whose conversion was removed is such a cache: it counts as absent, and the next model listing writes it again.

## ARCH-BOUNDARIES-007: A workflow file is an external boundary

A workflow file is untrusted external input. It is read once, bounded in size, from inside the launching session's workflow directory without following links, and parsed without unbounded alias expansion. A boundary repair applies only to a mistake with exactly one reading and reports a warning; an ambiguous mistake is a refusal.

## ARCH-BOUNDARIES-008: External packages are untrusted at every crossing

An external skill package is untrusted content that stays the source of its own bytes (ARCH-CONTEXT-023) under the contained-directory authority (ARCH-DIRECTORIES-012). Each load uses only bytes from the directory identity it bound when reading the package. A platform that cannot make this binding serves no filesystem package. A package's prompt contribution is marked as third-party data, and its provenance never names a local absolute path. No package helper outlives its run as a durable copy. When a person makes a package entry a directory link, the load binds to the target's identity. Flywheel's skill writes never pass through the link.
Not: Vendoring or translating external package bodies into local skills.

## ARCH-BOUNDARIES-009: Secrets stay redacted outside one crossing

API keys, OAuth tokens, credentials, connection tokens of cloud machines, the runtime identity key, the push signing key, and live pairing secrets are held redacted in memory from their earliest resolution point. They are unwrapped only at the adapter that makes the provider or cloud call, at the signing step, or at one explicit serialization boundary that converts through a plain typed record. The headers of a script's request cross to a cloud machine only through such a boundary. No secret appears in errors, traces, logs, or snapshots. Log scrubbing is defense in depth, not the primary guard.

## ARCH-BOUNDARIES-010: Secrets are redacted at egress before the conversation tree

Secrets are redacted at the egress boundary before content reaches the conversation tree, the provider prompt, audit records, or settled output. While a model still writes its prose or a tool call, live output can show that text unmasked, and the settled output masks it. An Agent Client Protocol client cannot take back text that it received. Provider deliberation is also exempt, and durable deliberation can retain secret text for the life of the project store.
Because: Masking provider deliberation breaks same-provider replay.

## ARCH-BOUNDARIES-011: Each output channel is redacted as one whole stream

Each output channel of a tool is redacted as one whole stream before it is combined with other channels, so the framing of one channel cannot change redaction in another. Structured output is redacted after it is decoded, so an encoding escape cannot hide a secret from the redactor.

## ARCH-BOUNDARIES-012: External logins keep their secrets outside Flywheel

A program that owns the login of a model provider or MCP server runs the sign-in and stores and refreshes its token. Flywheel never reads, stores, copies, logs, or sends that token or its credential store. It reads only the program's token-free account record and passes a pasted code to the program without keeping it. The one exception is a setup token that the person gives it. Flywheel keeps it only in that login's owner-only folder or a headless run's one-use auth snapshot, and gives it only to that program. The runtime credential of such a login is its location.

## ARCH-BOUNDARIES-013: Request evidence holds only declared nonsensitive config

A configuration section enters request evidence only through a nonsensitive projection that the section explicitly declares over its own schema. Request evidence is frozen at the provider request boundary and read back only through the owning section's schema. Undeclared sections and secret sections never enter request evidence. Client settings use a separate declared UI-safe projection.
Not: Copying whole configuration sections into request evidence or client snapshots.

## ARCH-BOUNDARIES-014: Published config snapshots carry no secrets or authored content

A published config snapshot is secret-free. Its diagnostics carry only a closed setting identity from the setting catalog and a reason, never prose, authored paths or values, decode exceptions, or credentials. Raw retained values, document-wide diagnostics, and diagnostics for settings outside the catalog stay inside the runtime boundary.

## ARCH-BOUNDARIES-015: Notification facts carry only a closed presentation contract

A notification fact holds only curated presentation fields: source, title, message, severity, an optional action from a closed variant set, optional source-session provenance, and timestamps. It never carries commands, raw UI payloads, errors, credentials, account subject data, runtime instance identity, or raw provider errors, and an account-targeted action carries only provider identity and opaque correlation identity.
Because: Durable presentation history must not become an arbitrary command, error, or secret channel.

## ARCH-BOUNDARIES-016: Script variables belong to one engine build

Script variables are working state of one script engine build, not durable user state. A build that cannot read them says so, names them, and leaves the stored bytes unchanged. A variable that holds a recognized secret is never saved.

## ARCH-BOUNDARIES-017: Text that an MCP server sends about itself is untrusted

The MCP module cleans it to one bounded line before it enters a system prompt, and the person's own description of the server replaces it. A server's instructions reach the model only as the result of a script that searches that server's namespace.
Not: Placing server instructions in the system prompt.

## ARCH-BOUNDARIES-018: A cloud machine is an untrusted boundary

Everything that a cloud machine returns is external input, because an agent's commands run beside the tool host. One adapter on the project's computer decodes each message with a versioned schema. It accepts files only for the agent's work tree and session scratch folders. It refuses Git metadata, Flywheel state, and a path that leaves these folders through a link.
Not: Trusting the tool host because it runs Flywheel's own code.

## ARCH-BOUNDARIES-019: Cloud infrastructure runs on an identity of its own

For cloud infrastructure, only account setup and removal use the person's cloud sign-in, through short-lived credentials from the provider's own command-line program. All other infrastructure work uses one narrow identity for each installation, account, and region. Its private key is made on the project's computer, kept in owner-only account state, and never sent anywhere, a cloud machine and a copied project included. Flywheel proves the key to get short-lived credentials, holds them redacted, and never writes them.
Because: A person's sign-in ends after a fixed time, also while it is in use.
Not: Work that waits for the person's sign-in, or a stored access key.

## ARCH-BOUNDARIES-020: Cloud machines receive only the project access identified by setup

The project runtime validates setup's named sources for this project and destination. It resolves credentials and sends them directly to each new machine after setup. No delivered value enters the image, project store or diagnostics. The machine receives no Flywheel identity, model, MCP or Git login, or project store. It reaches bulk data only through addresses that expire. In each cloud account and region Flywheel makes one private store whose content expires and one role that only image builds use. Each upload has an address that cannot be guessed and is deleted after its use.
Because: An agent's commands and a project's setup script can read everything that a machine holds.

## ARCH-BOUNDARIES-021: A cloud machine makes no trusted identity

An identity that must be unique outside one cloud machine comes from the project's computer or from the provider's identity of the machine. A random value that the tool host makes is never one.
Because: Machines start from one memory image, so their random sources can return equal values.
