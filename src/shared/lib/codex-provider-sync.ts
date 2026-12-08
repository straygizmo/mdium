import { invoke } from "@tauri-apps/api/core";
import type { AiSettings } from "@/shared/types";
import { apiKeyEnvName } from "@/shared/lib/ai-api-key-env";
import { joinPath } from "@/features/claude-config/lib/config-paths";

/** What MDium writes to Codex's `[model_providers.mdium]` (see codex_write_model_provider). */
export interface CodexModelProvider {
  baseUrl: string;
  model: string;
  envKey?: string;
  queryParams: Record<string, string>;
}

/**
 * Result of mapping the AI API settings onto Codex:
 * - sync: write this provider to ~/.codex/config.toml
 * - unsupported: the provider has no Responses API, which is all Codex speaks
 * - needsEnvRef: the key is not an `{env:NAME}` reference; keys are never written to the file
 * - incomplete: required settings (endpoint, model, Azure resource name) are missing
 */
export type CodexSyncPlan =
  | { kind: "sync"; provider: CodexModelProvider }
  | { kind: "unsupported" }
  | { kind: "needsEnvRef" }
  | { kind: "incomplete" };

/** Providers whose API offers the Responses endpoint Codex requires. */
const RESPONSES_PROVIDERS = new Set(["openai", "azure", "grok", "groq", "ollama"]);
/** Providers that run without an API key. */
const KEYLESS_PROVIDERS = new Set(["ollama"]);
/** Oldest Azure api-version that serves the Responses API. */
const AZURE_MIN_RESPONSES_VERSION = "2025-03-01-preview";
const AZURE_DEFAULT_RESPONSES_VERSION = "2025-04-01-preview";

export function planCodexSync(ai: AiSettings): CodexSyncPlan {
  const supported =
    RESPONSES_PROVIDERS.has(ai.provider) ||
    (ai.provider === "custom" && ai.apiFormat === "openai-responses");
  if (!supported) return { kind: "unsupported" };

  const envKey = apiKeyEnvName(ai.apiKey) ?? undefined;
  if (!envKey && !KEYLESS_PROVIDERS.has(ai.provider)) return { kind: "needsEnvRef" };

  const model = ai.model.trim();
  let baseUrl = ai.baseUrl.trim();
  const queryParams: Record<string, string> = {};
  if (ai.provider === "azure") {
    const resource = ai.azureResourceName?.trim();
    if (!resource) return { kind: "incomplete" };
    baseUrl = `https://${resource}.openai.azure.com/openai`;
    const version = ai.azureApiVersion?.trim() ?? "";
    // Date-stamped versions compare correctly as strings.
    queryParams["api-version"] =
      version && version >= AZURE_MIN_RESPONSES_VERSION ? version : AZURE_DEFAULT_RESPONSES_VERSION;
  }
  if (!baseUrl || !model) return { kind: "incomplete" };

  return { kind: "sync", provider: { baseUrl, model, ...(envKey ? { envKey } : {}), queryParams } };
}

async function codexConfigPath(): Promise<string> {
  let home = "";
  try {
    home = (await invoke<string>("get_env_var", { name: "CODEX_HOME" })).trim();
  } catch {
    // Not set: Codex uses ~/.codex
  }
  if (!home) home = joinPath(await invoke<string>("get_home_dir"), ".codex");
  return joinPath(home, "config.toml");
}

/**
 * Write the AI API settings to Codex's global config.toml so Codex runs with the
 * user's own key (no `codex login`). Does nothing unless the plan is "sync".
 * Codex ignores model providers in project-local config, so only the global file is used.
 */
export async function syncProviderToCodex(ai: AiSettings): Promise<CodexSyncPlan> {
  const plan = planCodexSync(ai);
  if (plan.kind === "sync") {
    await invoke("codex_write_model_provider", { path: await codexConfigPath(), provider: plan.provider });
  }
  return plan;
}
