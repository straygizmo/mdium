# Release Notes — v0.4.2

## Highlights

AGENT CHAT and workflows now work with **opencode 2.x servers** as well as 1.x, and MDium talks to opencode through the **SDK v2 client**. **Codex** can run with **your own API key**, with no `codex login`: saving the AI API settings writes them to Codex's `config.toml`, and API keys can be read from environment variables with `{env:NAME}`. The **Codex and Copilot chats** now look like the opencode chat, including MCP and skill badges.

---

## New Features

### opencode 2.x

- AGENT CHAT connects to opencode 2.x servers. The installed generation is read from `opencode --version`, and a compat client translates 2.x events and histories, so the chat behaves the same on both generations
- Servers of both generations start with a random Basic-auth password (required by 2.x)
- MDium's builtin tools are registered with opencode 2.x through a plugin folder (`~/.config/opencode/plugins/mdium/`); opencode 1.x keeps loading them from the tools folder
- Workflow stages run on opencode 2.x servers, including permission requests (the shell command, reads, writes and the outside-folder check are mapped for the permission guard)
- Every opencode call uses the SDK v2 client (`@opencode-ai/sdk` 1.19.5): chat, workflow adapter, MCP sync, `@` file completion and commit-message generation. Questions are answered through `question.reply` / `question.reject`

### AI API Settings

- **Custom** provider: choose **Chat Completions** (`/chat/completions`) or **Responses** (`/responses`) as the API format
- The API key field accepts **`{env:NAME}`** to read the key from an environment variable, for every provider. The key itself is not stored, and `{env:...}` entries are not written to opencode's `auth.json`

### Codex with Your Own Key (BYOK)

- Saving the AI API settings writes them to the global `~/.codex/config.toml` (or `$CODEX_HOME`) as a `[model_providers.mdium]` provider (`wire_api = "responses"`, `env_key` from `{env:NAME}`, Azure `api-version`), plus the top-level `model_provider` / `model`. Other content of the file is kept
- Only providers with the Responses API are synced (OpenAI, Azure, Grok, Groq, Ollama, and Custom with Responses), and only when the key is an `{env:NAME}` reference (Ollama needs no key). A note under the API key field shows whether and why the settings sync
- The Codex tab counts as available when Codex is set up with your own key (an API key variable, or a custom model provider in `config.toml`), even if `codex login status` reports "Not logged in"

### Codex and Copilot Chat

- The Codex and Copilot chats use the opencode chat look: icon toolbar buttons, a tinted bubble for your messages, assistant replies rendered as Markdown, and the same input box and tabs
- MCP and skill badges under the toolbar count the enabled MCP servers and skills (global + project); hover to list them, double-click to open the matching settings tab

---

## Bug Fixes

- OpenAI: newer models (e.g. `gpt-6-luna`) that reject `max_tokens` now get `max_completion_tokens`; other OpenAI-compatible servers are retried with it when they ask for it
- opencode chat: a failed connection check is no longer shown as connected, and failed requests show the HTTP status and the server's message ("Failed to create session: ...") (#37)
- Codex tab: no longer disabled as "not signed in" for users running Codex with their own key (#36)

---

## Chores & Docs

- Verified against opencode 1.19.5: every API call MDium makes, a full workflow turn including a permission request, and a question round trip in the chat flow
