# Custom Model Providers

Flywheel can use models from any server that speaks the OpenAI Chat Completions API or the OpenAI Responses API. This includes self-hosted servers such as Ollama, llama.cpp, LM Studio, and vLLM, and hosted endpoints such as Groq, Together, or a company proxy. You declare the endpoint once in your config file, and its models then appear in Flywheel like any built-in provider's models.

You do not write any code. A provider is a few lines of TOML in your Flywheel config file, `flywheel.toml`, in your Flywheel data directory (`~/.flywheel/flywheel.toml` unless you moved it).

There are two tables:

- `[local_providers.<id>]` is for a self-hosted server that takes no API key. You give only its address.
- `[custom_providers.<id>]` is for an endpoint that takes an API key, which you store once in Flywheel.

The `<id>` is a short name you choose. It must be lowercase, start with a letter, and use only letters, digits, `_`, or `-`. Each id can be used only once, in one of the two tables, and it cannot be the id of a built-in provider.

## Add a server

The easiest way to add a server is from Flywheel itself. You do not edit a file.

1. Start the server, for example `ollama serve`, or get the address and the API key of the endpoint.
2. Open `/auth` and select **Add server** at the end of **Add a provider**. In the web client, select **Add server** in the Authentication sheet.
3. Flywheel looks for a server on the usual ports of this machine (11434 for Ollama, 1234 for LM Studio, 8080 for llama.cpp, and 8000 for vLLM) and fills in the first one that answers. You can type any other address, such as `192.168.1.20:11434` or `https://llm.corp.example/v1`.
4. Press Enter. Flywheel asks the server for its model list. When the server asks for an API key, Flywheel asks you for it and tries again with the key. You can type `$` and the name of an environment variable instead, as "Store the API key" below describes.
5. Flywheel finds out which API the server speaks. It sends an empty request to the Chat Completions route and, when that route does not exist, to the Responses route. An empty request names no model, so no model runs.
6. Flywheel shows `Added <id>: N models`.

Flywheel saves the entry and the key only after the server answers with its models. When the server does not answer or refuses the key, Flywheel saves nothing and tells you why. When Flywheel cannot store the key, it removes the new entry again.

A server without a key becomes a `[local_providers.<id>]` table in `flywheel.toml`. A server with a key becomes a `[custom_providers.<id>]` table, and its key goes into the profile that you use, never into `flywheel.toml`. The table states `api = "responses"` only when the server speaks the Responses API and not Chat Completions. Flywheel does not look for the API again later.

Flywheel adds `http://` when the address has no scheme. When the address has no path, Flywheel tries `<address>/v1` first and then the address itself. The id of a server without a key comes from a usual port (`ollama`, `lmstudio`, `llamacpp`, or `vllm`), else from the host name. The id of a server with a key comes from the host name first, so `https://llm.corp.example` gives `corp`, and then from a usual port. When neither gives a name, such as for an IP address on another port, the id is `local`, or `custom` for a server with a key. When that id is in use, Flywheel adds `-2`, `-3`, and so on. Flywheel refuses an address that an entry already uses, and names that entry.

### Disconnect or remove a server

Select the row of the server in `/auth` and press `d`. In the web client, use the action on its card.

- On a server with a key, this disconnects it: Flywheel removes the key and keeps the entry in `flywheel.toml`.
- On a server without a key, this removes its entry from `flywheel.toml`. This also works for an entry that Flywheel could not load.

All profiles share `flywheel.toml`. When another profile still holds the key of the server, Flywheel keeps the entry and names that profile. Disconnect the server there first.

### Use the command line

```sh
flywheel auth add-server localhost:11434
flywheel auth add-server https://llm.corp.example --id corp
flywheel auth logout --provider corp
flywheel auth remove-server corp
```

`add-server` asks for the API key when the server wants one, and never shows it. You can also pipe the key in, for example from a password manager. It prints the id and the models that the server lists. Both commands exit with status 1 and print the reason when they change nothing. The older names `add-local` and `remove-local` still work.

Each action changes only the table of its entry. The rest of `flywheel.toml`, including comments and formatting, stays the same.

## Local providers

A local provider needs only its address:

```toml
[local_providers.ollama]
base_url = "http://localhost:11434/v1"
context_limit = 32768
```

That is all. A local provider needs no API key and no sign-in. Flywheel sends no key to it. Its models are the models that the server lists at `<base_url>/models`, so a model that you pull or load on the server appears in Flywheel the next time the model list refreshes.

The same works for any engine. For example, llama.cpp's `llama-server` and LM Studio:

```toml
[local_providers.llamacpp]
display_name = "llama.cpp"
base_url = "http://localhost:8080/v1"

[local_providers.lmstudio]
display_name = "LM Studio"
base_url = "http://localhost:1234/v1"
```

In `/auth`, a local provider shows under **API keys and servers** as `No key needed`. It has no login or logout, so `flywheel auth login --provider <id>` does not apply to it.

Ollama does not report the context window that it serves through its OpenAI-compatible API. Set `context_limit` to the context that your Ollama server serves (for example its `num_ctx` or `OLLAMA_CONTEXT_LENGTH`). Otherwise Flywheel uses its default of 128000 tokens, and a long session can overflow the context that Ollama really serves.

## Custom providers

A custom provider is an endpoint that takes an API key:

```toml
[custom_providers.groq]
display_name = "Groq"
base_url = "https://api.groq.com/openai/v1"
models = ["llama-3.3-70b-versatile", "qwen-2.5-coder-32b"]
```

### Store the API key

Keys never go in `flywheel.toml`. When you add a server with **Add server**, Flywheel stores its key for you. For a table that you wrote yourself, open Flywheel, type `/auth`, and your provider appears under **API keys and servers**. Select it, paste the key, and press Enter. The list shows it as `Connected`. To remove the key, highlight the provider and press `d`.

Instead of the key, you can type `$` and the name of an environment variable, such as `$GROQ_API_KEY`. This works for every provider that takes an API key. Flywheel stores only the name. It reads the variable from its own environment, and else from your login shell, so export it in a startup file such as `~/.zshrc`. On Windows, Flywheel reads only its own environment. When the variable is not set, Flywheel refuses the login and says so. After you change the value, restart Flywheel, because it keeps the value that it read.

The same works from the command line if you prefer it:

```
flywheel auth login --provider groq
flywheel auth status
flywheel auth logout --provider groq
```

## Fields

Both tables take the same fields:

| Field | Required | Meaning |
|---|---|---|
| `base_url` | yes | The endpoint's OpenAI-compatible base URL. Flywheel sends requests to `<base_url>/chat/completions`, or to `<base_url>/responses` with `api = "responses"`. |
| `api` | no | The API that the endpoint speaks: `"chat-completions"` or `"responses"`. Defaults to `"chat-completions"`. |
| `models` | no | The models that this endpoint serves. Each item is the exact model id, or a table with the id and what this model takes. Only these models route to this provider. When you omit it, Flywheel uses the models that the endpoint lists at `<base_url>/models`. |
| `display_name` | no | The name shown in Flywheel. Defaults to the id. |
| `catalog_id` | no | A [models.dev](https://models.dev) provider key. When set (or when your `<id>` matches one, like `groq` above), Flywheel reads that provider's real context limits and reference pricing for your models. |
| `context_limit` | no | Context window in tokens for models that models.dev does not know. Defaults to 128000. |
| `output_limit` | no | Most output tokens for models that models.dev does not know. When no source states a limit, the request carries no output cap. |
| `efforts` | no | Reasoning efforts for models that models.dev does not know, from `low`, `medium`, `high`, `xhigh`, `max`, and `ultra`. An empty list states that the models take none. |

### State the facts of one model

An item of `models` can be a table with an `id` and any of `context_limit`, `output_limit`, and `efforts`:

```toml
[custom_providers.corp]
base_url = "https://llm.corp.example/v1"
api = "responses"
context_limit = 200000
models = [
  "corp-small",
  { id = "corp-alias", context_limit = 400000, output_limit = 16000, efforts = ["low", "high"] },
]
```

What a table states about its model wins over models.dev. What the entry states for all its models fills only what models.dev does not know. The model picker, every label, and every request use the same facts.

When an endpoint's model list fails, for example because the server is not running, Flywheel keeps the last list that it got from that endpoint. Set `models` when the endpoint has no model list, or to use only some of its models.

If an entry has a valid schema shape but fails a semantic check, such as an invalid provider id, an id that is already used, or a non-HTTP URL, Flywheel logs a warning that names the entry and ignores only that entry. An unknown field or an invalid schema shape is a strict configuration error, so Flywheel rejects the whole file and starts with its fallback configuration.

You can edit the config while Flywheel is running: the auth list picks up new, changed, and removed entries without a restart. If an entry is invalid, it appears in the list as `Misconfigured`; selecting it shows exactly what is wrong so you can fix the TOML.

## Use the models

Your provider's models now behave like any other model:

- They appear in the model picker, grouped under your provider.
- You can assign them to roles in `flywheel.toml`, for example `[profiles.default.roles.chat] model = "llama-3.3-70b-versatile"`.
- Requests route through the standard provider chain. A model that only your provider serves always routes to it. A model that a built-in provider also serves (for example, declaring `gpt-4o` behind a proxy) prefers the built-in provider first.

### Send request options

A role can send more request options to your endpoint. This example sends `verbosity`, `parallel_tool_calls`, and one field of the server's own:

```toml
[profiles.default.roles.chat]
model = "llama-3.3-70b-versatile"

[profiles.default.roles.chat.provider_options.openai]
text_verbosity = "low"
parallel_tool_calls = false

[profiles.default.roles.chat.provider_options.openai.extra_body]
user = "my-team"
```

`extra_body` takes any field that your server accepts. A field that Flywheel sets itself, such as `model` or `messages`, always wins over the same field in `extra_body`. Flywheel sends `parallel_tool_calls` only with a request that has tools.

## What Flywheel knows about a model

If Flywheel finds your model in the models.dev catalog (directly, or through `catalog_id`), it uses that entry's real context limit, output limit, effort levels, and API-equivalent pricing, except for what a table in `models` states.

Of any other model, Flywheel knows only what your entry states:

- The model is accounted at zero cost. Zero cost does not mean free; it means Flywheel does not know your endpoint's prices.
- Without `efforts`, the model takes no effort level, so Flywheel shows none and sends none. An effort that you saved for a role stays saved, and applies again when you pick a model that takes one.
- Without `output_limit`, the request carries no output cap, so the server's own limit applies.
- Flywheel sends every tool as a JSON function, whatever the name of the model, because an endpoint can serve any model under any name.

## Limits

- Only endpoints that speak OpenAI's Chat Completions or Responses API are supported. Anthropic-style and Gemini-style wires are not.
- A custom provider takes an API key only. OAuth device flows are not available for custom providers. A local provider takes no key.
- Custom and local providers have no toggle in the Settings screen; the config entry's presence is their enablement.
- Config edits apply to the running app for the auth list and for new sessions. A session that is already open keeps the providers it started with; press ctrl+n for a new one.

## Troubleshooting

- Provider shows `Misconfigured` in `/auth`: select it to see the exact reason, then fix the entry in `flywheel.toml`. The row updates when you save the file.
- Provider missing from `/auth`: the `[custom_providers.<id>]` or `[local_providers.<id>]` table is missing, or the whole config file failed to parse. Check the file for TOML syntax errors.
- Model missing from the picker: confirm that the endpoint lists the model at `<base_url>/models`, or that the model id is listed in `models` exactly. For a custom provider, also confirm that `/auth` shows the provider as `Connected`.
- A message fails with HTTP 404, or the error names the `api` field: the server may not have the route of the API that its entry states. When the server speaks only the other API, set `api` as the error says, and start a new session. A server can also answer 404 for a model that it does not have.
- Requests fail against a local server: confirm the server is running and that `base_url` includes the `/v1` prefix your server expects.
