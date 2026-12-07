import { describe, it, expect } from "vitest";
import {
  basicAuthHeader,
  generateServerPassword,
  isPortInUse,
  isServerReady,
  protocolFromVersion,
  serverEnv,
} from "../opencode-server-protocol";

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const html = (status = 200) => new Response("<html></html>", { status, headers: { "content-type": "text/html" } });

describe("protocolFromVersion", () => {
  it("reads 1.x and 2.x version output", () => {
    expect(protocolFromVersion("1.18.32")).toBe("v1");
    expect(protocolFromVersion("opencode v2.3.0")).toBe("v2");
    expect(protocolFromVersion("2.4.5\n")).toBe("v2");
    expect(protocolFromVersion("10.0.1")).toBe("v2");
  });

  it("falls back to 1.x when the output has no version", () => {
    expect(protocolFromVersion("")).toBe("v1");
    expect(protocolFromVersion("unknown")).toBe("v1");
  });
});

describe("credentials", () => {
  it("generates distinct url-safe passwords", () => {
    const a = generateServerPassword();
    const b = generateServerPassword();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("builds the Basic header for the opencode user", () => {
    expect(basicAuthHeader("pw")).toBe("Basic " + btoa("opencode:pw"));
  });

  it("sets the password for both generations and pins the username", () => {
    expect(serverEnv("pw")).toEqual({
      OPENCODE_SERVER_PASSWORD: "pw",
      OPENCODE_PASSWORD: "pw",
      OPENCODE_SERVER_USERNAME: "opencode",
    });
  });
});

describe("isServerReady", () => {
  it("checks /api/info with auth for 2.x", async () => {
    const seen: Array<[string, string | undefined]> = [];
    const ok = await isServerReady("http://h", "v2", "pw", async (url, init) => {
      seen.push([url, (init.headers as Record<string, string>).authorization]);
      return json({ version: "2.4.5" });
    });
    expect(ok).toBe(true);
    expect(seen).toEqual([["http://h/api/info", basicAuthHeader("pw")]]);
  });

  it("checks /session for 1.x", async () => {
    const urls: string[] = [];
    const ok = await isServerReady("http://h", "v1", "pw", async (url) => {
      urls.push(url);
      return json([]);
    });
    expect(ok).toBe(true);
    expect(urls).toEqual(["http://h/session"]);
  });

  it("is not ready on HTML, 401 or a connection failure", async () => {
    expect(await isServerReady("http://h", "v1", "pw", async () => html())).toBe(false);
    expect(await isServerReady("http://h", "v2", "pw", async () => json({ _tag: "UnauthorizedError" }, 401))).toBe(false);
    expect(await isServerReady("http://h", "v2", "pw", async () => json({ no: "version" }))).toBe(false);
    expect(
      await isServerReady("http://h", "v2", "pw", async () => {
        throw new Error("refused");
      }),
    ).toBe(false);
  });
});

describe("isPortInUse", () => {
  it("counts any HTTP answer as in use", async () => {
    expect(await isPortInUse("http://h", async () => html(404))).toBe(true);
    expect(await isPortInUse("http://h", async () => json({}, 401))).toBe(true);
  });

  it("is free when the connection fails", async () => {
    expect(
      await isPortInUse("http://h", async () => {
        throw new Error("refused");
      }),
    ).toBe(false);
  });
});
