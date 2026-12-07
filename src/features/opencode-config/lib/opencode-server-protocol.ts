/**
 * Which opencode server generation MDium talks to, and how it authenticates to
 * the servers it starts.
 *
 * opencode 1.x serves its API at the root (`/session`, ...). opencode 2.x moved
 * it under `/api/` and answers old paths with its web UI (HTML), which the 1.x
 * SDK rejects with "Request is not supported by this version of OpenCode
 * Server". Both generations accept HTTP Basic auth with the username
 * `opencode` and the password from `OPENCODE_SERVER_PASSWORD`; 2.x always
 * requires it.
 *
 * The generation is decided from `opencode --version` before the server is
 * started, and readiness is then checked only on that generation's API: a 1.x
 * server forwards unknown paths (such as `/api/info`) to app.opencode.ai, which
 * can stall for a long time behind a proxy or on a closed network.
 */

export type ServerProtocol = "v1" | "v2";

export const SERVER_USERNAME = "opencode";

/**
 * The server generation from `opencode --version` output ("1.18.32",
 * "opencode v2.3.0"). Unparseable output falls back to 1.x, the behavior
 * before 2.x support.
 */
export function protocolFromVersion(output: string): ServerProtocol {
  const major = output.match(/\bv?(\d+)\.\d+\.\d+/)?.[1];
  return major !== undefined && Number(major) >= 2 ? "v2" : "v1";
}

/** A fresh random server password (32 bytes, base64url). */
export function generateServerPassword(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function basicAuthHeader(password: string): string {
  return "Basic " + btoa(`${SERVER_USERNAME}:${password}`);
}

/** Environment for `opencode serve` so both generations require our password. */
export function serverEnv(password: string): Record<string, string> {
  return {
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_PASSWORD: password,
    // 1.x lets this override the username; pin it so a user setting cannot break auth.
    OPENCODE_SERVER_USERNAME: SERVER_USERNAME,
  };
}

type ProbeFetch = (url: string, init: RequestInit) => Promise<Response>;

function isJson(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").toLowerCase().includes("application/json");
}

/**
 * Whether our server of the given generation answers on `baseUrl` with our
 * password: 2.x via `/api/info`, 1.x via `/session`, each as JSON.
 */
export async function isServerReady(
  baseUrl: string,
  protocol: ServerProtocol,
  password: string | undefined,
  fetchFn: ProbeFetch,
): Promise<boolean> {
  const headers: Record<string, string> = password ? { authorization: basicAuthHeader(password) } : {};
  const path = protocol === "v2" ? "/api/info" : "/session";
  try {
    const res = await fetchFn(`${baseUrl}${path}`, { method: "GET", headers });
    if (!res.ok || !isJson(res)) return false;
    if (protocol === "v1") return true;
    const body = (await res.json().catch(() => null)) as { version?: unknown } | null;
    return typeof body?.version === "string";
  } catch {
    return false;
  }
}

/**
 * Whether anything listens on `baseUrl`. Any HTTP answer counts (an opencode
 * server with another password answers 401, another app may answer 404/HTML),
 * so only a failed connection means the port is free.
 */
export async function isPortInUse(baseUrl: string, fetchFn: ProbeFetch): Promise<boolean> {
  try {
    await fetchFn(`${baseUrl}/session`, { method: "GET" });
    return true;
  } catch {
    return false;
  }
}
