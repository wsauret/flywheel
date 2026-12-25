# Custom Model Providers

Flywheel can use models from any server that speaks the OpenAI chat-completions API. This includes self-hosted servers such as Ollama, llama.cpp, LM Studio, and vLLM, and hosted endpoints such as Groq, Together, or a company proxy. You declare the endpoint once in your config file, and its models then appear in Flywheel like any built-in provider's models.

You do not write any code. A provider is a few lines of TOML in your Flywheel config file, `flywheel.toml`, in your Flywheel data directory (`~/.flywheel/flywheel.toml` unless you moved it).

There are two tables:

- `[local_providers.<id>]` is for a self-hosted server that takes no API key. You give only its address.
- `[custom_providers.<id>]` is for an endpoint that takes an API key, which you store once in Flywheel.

The `<id>` is a short name you choose. It must be lowercase, start with a letter, and use only letters, digits, `_`, or `-`. Each id can be used only once, in one of the two tables, and it cannot be the id of a built-in provider.

## Local providers

### Add local server

The easiest way to add a local server is from Flywheel itself. You do not edit a file.

1. Start the server, for example `ollama serve`.
2. Open `/auth` and select **Add local server** at the end of **Model Providers**. In the web client, select **Add local server** in the Authentication sheet.
3. Flywheel looks for a server on the usual ports of this machine (11434 for Ollama, 1234 for LM Studio, 8080 for llama.cpp, and 8000 for vLLM) and fills in the first one that answers. You can type any other address, such as `192.168.1.20:11434`.
4. Press Enter. Flywheel asks the server for its model list. When the server answers, Flywheel writes the `[local_providers.<id>]` table to `flywheel.toml` and shows `Added <id>: N models`. When it does not answer, Flywheel writes nothing and tells you why.

Flywheel adds `http://` when the address has no scheme. When the address has no path, Flywheel tries `<address>/v1` first and then the address itself. The id comes from the port (`ollama`, `lmstudio`, `llamacpp`, or `vllm`), or is `local` for another port. When that id is in use, Flywheel adds `-2`, `-3`, and so on. Flywheel refuses an address that an entry already uses, and names that entry.

To remove a local server, select its row in `/auth` and press `d`, or select **Remove** on its card in the web client. This also works for an entry that Flywheel could not load. Flywheel removes only its table from `flywheel.toml`.

The same actions are available on the command line:

```sh
flywheel auth add-local localhost:11434
flywheel auth add-local 192.168.1.20:8000 --id gpu-box
flywheel auth remove-local ollama
```

`add-local` prints the id and the models that the server lists. Both commands exit with status 1 and print the reason when they change nothing.

Each action changes only the table of its entry. The rest of `flywheel.toml`, including comments and formatting, stays the same.

### Write the table yourself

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

In `/auth`, a local provider shows under **Model Providers** as `no key needed`. It has no login or logout, so `flywheel auth login --provider <id>` does not apply to it.

Ollama does not report the context window that it serves through its OpenAI-compatible API. Set `context_limit` to the context that your Ollama server serves (for example its `num_ctx` or `OLLAMA_CONTEXT_LENGTH`). Otherwise Flywheel uses its default of 128000 tokens, and a long chat can overflow the context that Ollama really serves.

## Custom providers

A custom provider is an endpoint that takes an API key:

```toml
[custom_providers.groq]
display_name = "Groq"
base_url = "https://api.groq.com/openai/v1"
models = ["llama-3.3-70b-versatile", "qwen-2.5-coder-32b"]
```

### Store the API key

Keys never go in `flywheel.toml`. Open Flywheel, type `/auth`, and your provider appears under **Model Providers**. Select it, paste the key, and press Enter. The list shows it as `stored`. To remove the key, highlight the provider and press `d`.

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
| `base_url` | yes | The endpoint's OpenAI-compatible base URL. Flywheel sends requests to `<base_url>/chat/completions`. |
| `models` | no | The exact model ids this endpoint serves. Only these models route to this provider. When you omit it, Flywheel uses the models that the endpoint lists at `<base_url>/models`. |
| `display_name` | no | The name shown in Flywheel. Defaults to the id. |
| `catalog_id` | no | A [models.dev](https://models.dev) provider key. When set (or when your `<id>` matches one, like `groq` above), Flywheel reads that provider's real context limits and reference pricing for your models. |
| `context_limit` | no | Context window in tokens for models that models.dev does not know. Defaults to 128000. |

When an endpoint's model list fails, for example because the server is not running, Flywheel keeps the last list that it got from that endpoint. Set `models` when the endpoint has no model list, or to use only some of its models.

If an entry has a valid schema shape but fails a semantic check, such as an invalid provider id, an id that is already used, or a non-HTTP URL, Flywheel logs a warning that names the entry and ignores only that entry. An unknown field or an invalid schema shape is a strict configuration error, so Flywheel rejects the whole file and starts with its fallback configuration.

You can edit the config while Flywheel is running: the auth list picks up new, changed, and removed entries without a restart. If an entry is invalid, it appears in the list as `misconfigured`; selecting it shows exactly what is wrong so you can fix the TOML.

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

If Flywheel finds your model in the models.dev catalog (directly, or through `catalog_id`), it uses that entry's real context limit, output limit, effort levels, and API-equivalent pricing.

Of any other model, Flywheel knows only the `context_limit` that you configured:

- The model is accounted at zero cost. Zero cost does not mean free; it means Flywheel does not know your endpoint's prices.
- The model takes no effort level, so Flywheel shows none and sends none. An effort that you saved for a role stays saved, and applies again when you pick a model that takes one.
- The request carries no output cap, so the server's own limit applies.

## Limits

- Only OpenAI chat-completions endpoints are supported. Anthropic-style and Gemini-style wires are not.
- A custom provider takes an API key only. OAuth device flows are not available for custom providers. A local provider takes no key.
- Custom and local providers have no toggle in the Settings screen; the config entry's presence is their enablement.
- Config edits apply to the running app for the auth list and for new chats. A chat that is already open keeps the providers it started with; press ctrl+n for a fresh one.

## Troubleshooting

- Provider shows `misconfigured` in `/auth`: select it to see the exact reason, then fix the entry in `flywheel.toml`. The row updates when you save the file.
- Provider missing from `/auth`: the `[custom_providers.<id>]` or `[local_providers.<id>]` table is missing, or the whole config file failed to parse. Check the file for TOML syntax errors.
- Model missing from the picker: confirm that the endpoint lists the model at `<base_url>/models`, or that the model id is listed in `models` exactly. For a custom provider, also confirm that `/auth` shows the provider as `stored`.
- Requests fail against a local server: confirm the server is running and that `base_url` includes the `/v1` prefix your server expects.
