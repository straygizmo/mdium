const ENV_REF = /^\{env:\s*[^}]+\}$/;

/**
 * True when the API key field holds an `{env:NAME}` reference rather than a key.
 * The backend resolves the reference when it sends a request.
 */
export function isApiKeyEnvRef(apiKey: string): boolean {
  return ENV_REF.test(apiKey.trim());
}
