import { describe, it, expect } from "vitest";
import { planCodexSync } from "../codex-provider-sync";
import type { AiSettings } from "@/shared/types";

const base: AiSettings = {
  provider: "openai",
  apiKey: "{env:OPENAI_API_KEY}",
  model: "gpt-5.1",
  baseUrl: "https://api.openai.com/v1",
  apiFormat: "openai",
};

describe("planCodexSync", () => {
  it("syncs a Responses-capable provider with an {env:} key", () => {
    expect(planCodexSync(base)).toEqual({
      kind: "sync",
      provider: { baseUrl: "https://api.openai.com/v1", model: "gpt-5.1", envKey: "OPENAI_API_KEY", queryParams: {} },
    });
  });

  it("requires an {env:} reference instead of a literal key", () => {
    expect(planCodexSync({ ...base, apiKey: "sk-abc" }).kind).toBe("needsEnvRef");
    expect(planCodexSync({ ...base, apiKey: "" }).kind).toBe("needsEnvRef");
  });

  it("lets Ollama sync without a key", () => {
    const plan = planCodexSync({ ...base, provider: "ollama", apiKey: "", baseUrl: "http://localhost:11434/v1", model: "llama3.2" });
    expect(plan).toEqual({
      kind: "sync",
      provider: { baseUrl: "http://localhost:11434/v1", model: "llama3.2", queryParams: {} },
    });
  });

  it("rejects providers without the Responses API", () => {
    expect(planCodexSync({ ...base, provider: "anthropic", apiFormat: "anthropic" }).kind).toBe("unsupported");
    expect(planCodexSync({ ...base, provider: "gemini" }).kind).toBe("unsupported");
    expect(planCodexSync({ ...base, provider: "custom", apiFormat: "openai" }).kind).toBe("unsupported");
    expect(planCodexSync({ ...base, provider: "custom", apiFormat: "openai-responses", baseUrl: "https://x/v1" }).kind).toBe("sync");
  });

  it("builds the Azure endpoint and a Responses-capable api-version", () => {
    const azure = { ...base, provider: "azure", apiFormat: "azure" as const, azureResourceName: "res", azureApiVersion: "2025-01-01-preview" };
    const plan = planCodexSync(azure);
    expect(plan.kind === "sync" && plan.provider.baseUrl).toBe("https://res.openai.azure.com/openai");
    expect(plan.kind === "sync" && plan.provider.queryParams["api-version"]).toBe("2025-04-01-preview");
    const newer = planCodexSync({ ...azure, azureApiVersion: "2025-05-01-preview" });
    expect(newer.kind === "sync" && newer.provider.queryParams["api-version"]).toBe("2025-05-01-preview");
    expect(planCodexSync({ ...azure, azureResourceName: "" }).kind).toBe("incomplete");
  });

  it("reports missing endpoint or model as incomplete", () => {
    expect(planCodexSync({ ...base, model: "" }).kind).toBe("incomplete");
    expect(planCodexSync({ ...base, provider: "custom", apiFormat: "openai-responses", baseUrl: "" }).kind).toBe("incomplete");
  });
});
