import { describe, it, expect } from "vitest";
import { isApiKeyEnvRef } from "../ai-api-key-env";

describe("isApiKeyEnvRef", () => {
  it("detects {env:NAME} references", () => {
    expect(isApiKeyEnvRef("{env:MY_KEY}")).toBe(true);
    expect(isApiKeyEnvRef(" {env:MY_KEY} ")).toBe(true);
    expect(isApiKeyEnvRef("sk-abc")).toBe(false);
    expect(isApiKeyEnvRef("")).toBe(false);
    expect(isApiKeyEnvRef("{env:}")).toBe(false);
  });
});
