# Models

Offer free inference presets through providers.list. Pollinations Classic supports keyless experiments on public data. OpenRouter Free, NVIDIA NIM for prototyping and Groq require a key. Connect only on explicit selection and scope the provider to the selected space. Use its first model as the Pi default only for a space without a configured harness or with Pi and no selected model. Never change an explicit model or fall back to a different public service on failure.

Server Edition connects agents to external providers, including inference endpoints managed by the operator. It does not host chat models. There is no local chat model picker, catalogue/download/import UI, prewarming, placement, load/unload control or generation benchmark. Existing chat weights are left on disk and are never loaded or resumed automatically. Existing `local/` chat selections must be changed to a provider; they are never silently replaced by a potentially billable provider.

## 1. Kinds of model

Provider models use organization or space keys through the cluster endpoint. TurnPanel-hosted models use the add-on and the account's entitlement. Subscription harnesses use their own services. Providers can point at an internal Ollama, vLLM, llama.cpp or other OpenAI-compatible service managed outside TurnPanel; air-gapped deployments can use these internal endpoints.

### 1.1 Custom models through any OpenAI-compatible API (ticket #151)

An organization admin adds their own models, served by anything that speaks OpenAI's API: self-hosted (vLLM, llama.cpp's server, Ollama, LM Studio, TGI, SGLang), gateways (OpenRouter, LiteLLM, Together, Groq, Fireworks, DeepInfra) or a company endpoint. They are providers of kind `openai_compatible` (data-schemas.md §2, `model_providers`).

**Setup** (Organization, Models, Providers, "Custom models", "Add OpenAI-compatible provider"; or `providers.set`):

- **Display name** (`label`, such as "Office vLLM"), which the picker groups the models under, and an **id** (`name`, lowercase, made from the display name), which model ids start with: `office-vllm/qwen3-32b`.
- **Base URL**, ending in `/v1`. **API key**, optional: a server with no key sends no `authorization` header. **Extra headers**, such as OpenRouter's `HTTP-Referer` or an organization or project id; a header marked secret is kept like the key. `authorization`, `content-type`, `content-length` and `host` are refused: TurnPanel sets them.
- **Models:** "Discover models" asks `GET <base>/models` (`providers.discover`) and lists what the provider serves to tick; a model can also be added by its id. A click on a discovered checkbox or its label and Space on the focused checkbox each toggle exactly once. Adding or changing a provider in the editor requires at least one model, including keyboard submission. Discovery fills in what the provider reports: OpenAI's bare list; OpenRouter's `context_length`, `top_provider.max_completion_tokens`, `architecture.input_modalities`, `supported_parameters` and per-token prices; vLLM's `max_model_len`; llama.cpp's `meta.n_ctx_train`; Together's per-million prices.
- **Per-model settings** (`providerModel`): display name, context window, max output tokens, uses tools (default on), sees images, reasons and how (`reasoning_effort` as OpenAI's field, `reasoning` as OpenRouter's `{ reasoning: { effort } }`, `think_tags` for `<think>...</think>` in the answer, or `none`), streams (default on), takes a `system` message (default on), and an optional price per million input and output tokens for usage estimates.
- **Test connection** (`providers.test`): a tiny chat completion on the chosen model, then a tool call when the model is marked as using tools. Each step says passed or failed, its latency, and in plain words what went wrong: no answer at the address, a refused key (401 or 403), nothing at that path (404, the base address usually ends in `/v1`), an unknown model, rate limiting, or a model that answered without calling the tool (for vLLM, `--enable-auto-tool-choice` with a `--tool-call-parser`). Discovery and the test work on what is in the form before it is saved; a blank key or secret header uses the saved one.
- **Responses API:** with "Also serves the Responses API", the model endpoint passes `/v1/responses` through to `<base>/responses` for that provider's models. Chat completions are what harnesses use and are always there.
- **Who can use it:** an organization provider is for every space, or only the spaces listed (`allowedSpaces`); a space's own provider is for that space only and replaces an organization one of the same id there. Only organization admins add, change or remove providers (`workspace_admin`).

**How requests go** (the model gateway, `apps/server/src/models/compat.ts`): every request reaches the provider from TurnPanel's server, through the cluster model endpoint (§4), never from a VM. The request is fitted to the model: `developer` messages become `system`; with no system role, system messages go ahead of the first user message; reasoning is passed the way the model takes it, or dropped; `max_tokens` is kept within the model's output limit; tools are dropped for a model without them; a streamed request asks for usage (`stream_options.include_usage`), and is asked again without it when the server refuses that field. The answer is put back into OpenAI's shape: tool-call deltas without an `index`, or in the old `function_call` form, get OpenAI's, arguments given as an object become a string, `<think>` text becomes `reasoning_content`, and a model that can't stream is asked for the whole answer, which is then sent on as an event stream.

**Safety:** the key and secret header values are secrets (secrets.md, broker-only delivery) in the organization's or the space's store. They are never returned (`hasKey`, and `hasValue` for a secret header), never in the audit (`auditInput` leaves them out), never in a job's process, files, transcript or events (pi only has the job token), and any provider answer or error passed on has them replaced with `[hidden]`. Removing a provider deletes its key and secret headers, takes its models out of every picker at once, and a job still on one of them gets a clear error ("its provider may have been removed") from the endpoint, or at start from the pi adapter.

**Charges:** a price, set or discovered, shows in the picker and the provider's card, and a model with a price makes the editor say it costs money per token. Nothing switches a job to a custom model on its own: the fallback model (§5) and the background model are only what an admin chose.

**Usage:** after every answer the gateway records the tokens per space, model and day (`provider_usage`): the provider's `usage` when it gave one, otherwise an estimate from the text (about four characters a token), counted as estimated. `providers.usage` sums them over a number of days with the cost from the price; a space's members see that space's, organization admins every space's. The provider cards show the last 30 days, and the right sidebar's Usage widget shows the open space's custom models apart from subscription accounts. A job's own `usage` events stay what the harness reports from the stream, never an estimate (job-events.md).

**Harness support:**

| Harness | Custom models | How |
|---|---|---|
| pi | Yes | Every custom model the space may use is in the job's `models.json` (harnesses.md §4) with its reasoning, vision, context window, output limit and price, reached through the cluster model endpoint with the job token. Streaming, tool calls and TurnPanel's tools work as with any model. |
| Claude Code, Codex, ACP harnesses (Cursor, Grok Build, Antigravity, OpenCode and the rest) | Not yet | They choose their own models. Their picker says how many custom models are available in Pi. Codex's `model_providers` config and OpenCode's custom providers could take them later. |

The model list a pi job gets is built when it starts, so a provider or model added or changed is there for the next job without restarting the space; a job switches only among the models it started with (harnesses.md §4).

**Local endpoints:** the server makes the calls, so the base URL is as TurnPanel's server sees it. A model server on the same computer as TurnPanel is `http://localhost:<port>/v1` (or `127.0.0.1`), whether the job runs in a space VM, a container or Computer, because no request comes from inside them. When TurnPanel's server itself runs in Docker, a model server on the Docker host is `http://host.docker.internal:<port>/v1` (on Linux, start the container with `--add-host=host.docker.internal:host-gateway`). A model server on another machine on the network is reached by that machine's address; bind it to that address, not only to `127.0.0.1` (vLLM and llama.cpp `--host 0.0.0.0`, Ollama `OLLAMA_HOST=0.0.0.0`, LM Studio "Serve on local network").

## 2. Memory embedding engine

The bundled llama.cpp `llama-server` is retained solely for memory embeddings in this pass. Only rows marked as embedding models are configured or loaded by the manager. The gateway refuses chat and Responses requests routed to a local embedding model. `models.list` excludes all local models for model selection; the authenticated embeddings endpoint can enumerate embedding models when requested internally.

`TURNPANEL_MEMORY_EMBEDDING_FILE` (`memory_embedding_file`) optionally names a 384-dimensional GGUF embedding model on the server. When no embedding model is installed, startup imports this file without moving it. The engine keeps the embedding model available. Existing installed embedding models continue working. Model downloads, metadata parsing and the manager remain internal implementation details until the dedicated embedding replacement pass; there are no public local-model management tools.

Memory's `Embedder` interface remains the boundary. With no installed embedding model, the existing deterministic hashing embedder is used; it captures vocabulary rather than semantic meaning. Changing the embedder ID rebuilds vectors. Search combines SQLite FTS5 and sqlite-vec results; an unavailable embedding engine leaves keyword search usable.

## 3. Resources

The Resources page reports the host, space and embedding memory budget. Local chat generation benchmarks and loaded-chat-model widgets are removed.

## 4. Cluster endpoint

`/v1/models`, `/v1/chat/completions`, `/v1/responses` and `/v1/embeddings` remain authenticated with a job or run token, scoped to one space. Providers are resolved through the same broker-owned credentials and gateway. No provider key is delivered to a harness. Local inference accepts only `/v1/embeddings`; it cannot be used as chat hosting by sending a different request path.

## 5. Availability

Unavailable provider endpoints fail explicitly. Removed local chat selections fail explicitly; no paid fallback is chosen automatically. Memory embeddings are local to each node and can fall back to keyword search while unavailable.

## 6. TurnPanel-hosted models (client side)

- Available when the TurnPanel add-on is here and the organization's account connection reports `features.hostedModels.available` (config-and-air-gap.md §4).
- The model gateway routes `hosted/<id>` to the add-on (`/v1/hosted/models`, `/v1/hosted/chat/completions`, `/v1/hosted/embeddings`, addon.md §5) with the organization's account token; the add-on forwards to TurnPanel's hosted-models service, whose catalogue, billing and spend limit apply. Streams are passed through as they arrive. Every answer is audited as `hosted_model.used` with the tokens it reported, and streamed requests ask for usage so the figure is there.
- **Who may use them:** organization admins choose which spaces can use hosted models (core's setting, `settings.hostedModels.allowedSpaces`); the account's monthly limit and usage go through the add-on (`/v1/account/hosted-limit`, `/v1/account/usage`).
- **Without the add-on** the picker's hosted section says "This needs the TurnPanel add-on, which comes with TurnPanel's official builds." (reason `addon_missing`, addon.md §9). In air-gapped mode they're unavailable.

## 7. Management

Administrators manage external connections with `providers.list`, `providers.set`, `providers.remove`, `providers.discover`, `providers.test` and usage tools. The retired `models.search`, `models.files`, `models.download`, `models.cancelDownload`, `models.import`, `models.place`, `models.keepLoaded`, `models.remove`, `models.unload`, `models.warm` and `hardware.benchmark` tools are absent from the registry.

## 8. Picker and background work

One picker lists permitted provider and hosted models. It filters by capabilities and reports provider availability; it has no local download, hardware-fit or load controls. Organization Models (`/settings/models`) has Providers and Background sections. **Settings > Models > Background** (`/settings/models?tab=background`, with optional `?space=<spaceId>` highlight) is the single settings home for background agents across spaces, presenting visual choice tiles per space (signed-in harnesses plus Off, inline model tiles, and crosslinks to each space's Harnesses and Space models). Space Settings > Models shows a read-only background-agent status summary linking directly there, and both Space Memory settings and the space setup banner crosslink to `/settings/models?tab=background&space=<spaceId>` so there is no second background-agent picker in settings. Background memory and skill upkeep prefers a signed-in agent selected by a space admin. Every installed harness can run background turns. Vendor harnesses use the selecting admin's sign-in. OpenCode uses its sign-in in that space, with separate background configuration. Pi uses the space's permitted models through a temporary credential limited to the selected chat model. Background turns use separate working folders, receive no TurnPanel tools, and cannot receive interactive approvals. TurnPanel checks the administrator and applicable sign-in before each launch. The selection can include a model and its harness options. Job titles use a local heuristic. Background work can send job text to the harness provider and consume account usage.

Existing `background_model` provider selections continue working until a background agent or Off is chosen. An absent `background_agent` prompts space admins in the space and in agent onboarding. The space banner links directly to Settings > Models > Background (`?tab=background&space=<spaceId>`). Space model settings keeps a Background agent summary at the top with Chat defaults configured separately below it. JSON null records Off and prevents background execution. The legacy provider picker is available in model settings. Selecting a legacy provider resumes that path.
