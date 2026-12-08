const ENV_REF = /^\{env:\s*[^}]+\}$/;

/**
 * True when the API key field holds an `{env:NAME}` reference rather than a key.
 * The backend resolves the reference when it sends a request.
 */
export function isApiKeyEnvRef(apiKey: string): boolean {
  return ENV_REF.test(apiKey.trim());
}

/** The variable name of an `{env:NAME}` reference, or null for anything else. */
export function apiKeyEnvName(apiKey: string): string | null {
  const m = apiKey.trim().match(/^\{env:\s*([^}]+?)\s*\}$/);
  return m ? m[1] : null;
}
