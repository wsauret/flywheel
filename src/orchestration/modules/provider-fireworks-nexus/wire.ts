/** The origin that serves Nexus accounts: inference, the model list, and the plan usage. */
export const FIREWORKS_ORIGIN = "https://api.fireworks.ai";
/** The root of the OpenAI Chat Completions wire. */
export const FIREWORKS_V1_BASE = `${FIREWORKS_ORIGIN}/inference/v1`;
/** Where a person manages the plan, its extra usage, and its keys. */
export const NEXUS_BILLING_URL = "https://nexus.fireworks.ai/settings/billing";
/** Where a person makes a key of the plan. */
export const NEXUS_KEYS_URL = "https://nexus.fireworks.ai/settings/api-keys";
/** The models.dev provider whose rows describe the models that Nexus serves. */
export const FIREWORKS_METADATA_PROVIDER = "fireworks-ai";
/** The wire id of Nexus Auto, the router that picks a model for each turn. */
export const NEXUS_AUTO_WIRE_ID = "auto";
/** Limits Nexus Auto to models that Fireworks hosts. Without it, Auto can spend on the Anthropic or OpenAI account that
 *  a person connected to Nexus (PI-MODEL-121). */
export const FIREWORKS_HOSTED_ONLY = { "x-nexus-providers": "fireworks" } as const;
