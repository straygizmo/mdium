/**
 * Live check of the compat client against a running opencode 2.x server.
 * Skipped unless OPENCODE_V2_URL (e.g. http://127.0.0.1:4799) and
 * OPENCODE_V2_PASSWORD are set; it needs a model that works without
 * credentials (the server's default free model).
 */
import { describe, it, expect } from "vitest";
import { createCompatClient } from "../compat-client";

const url = process.env.OPENCODE_V2_URL;
const password = process.env.OPENCODE_V2_PASSWORD ?? "";

describe.skipIf(!url)("compat client against a live opencode 2.x server", () => {
  const client = createCompatClient({
    baseUrl: url ?? "",
    authorization: "Basic " + btoa(`opencode:${password}`),
  });

  it("runs a full turn through the translated event stream", async () => {
    const created = await client.session.create({ title: "mdium-live-test" });
    expect(created.error).toBeUndefined();
    const sessionID = created.data.id as string;

    const ac = new AbortController();
    const { stream } = await client.event.subscribe(undefined, { signal: ac.signal });
    const seen: any[] = [];
    const done = (async () => {
      try {
        for await (const ev of stream as AsyncIterable<any>) {
          if (ev.properties?.sessionID === sessionID || ev.properties?.part?.sessionID === sessionID || ev.properties?.info?.sessionID === sessionID)
            seen.push(ev);
          if (ev.type === "session.idle" && ev.properties.sessionID === sessionID) return;
        }
      } catch {
        // Aborted below.
      }
    })();

    const sent = await client.session.promptAsync({ sessionID, agent: "build", parts: [{ type: "text", text: "Reply with exactly: pong" }] });
    expect(sent.error).toBeUndefined();
    await done;

    const text = seen
      .filter((e) => e.type === "message.part.updated" && e.properties.part.type === "text")
      .map((e) => e.properties.part.text)
      .pop();
    expect(text?.toLowerCase()).toContain("pong");
    expect(seen.some((e) => e.type === "message.updated")).toBe(true);

    // Aborting must end the stream promptly.
    const started = Date.now();
    const { stream: second } = await client.event.subscribe(undefined, { signal: ac.signal });
    const ended = (async () => {
      try {
        for await (const _ of second as AsyncIterable<unknown>) {
          // drain
        }
      } catch {
        // AbortError
      }
    })();
    setTimeout(() => ac.abort(), 300);
    await ended;
    expect(Date.now() - started).toBeLessThan(5000);

    const history = await client.session.messages({ sessionID });
    expect(history.error).toBeUndefined();
    expect(history.data.map((m: any) => m.info.role)).toEqual(["user", "assistant"]);

    const list = await client.session.list();
    expect(list.data.some((s: any) => s.id === sessionID)).toBe(true);
    expect((await client.session.delete({ sessionID })).error).toBeUndefined();
  }, 120_000);

  it("lists agents, commands and files", async () => {
    const agents = await client.app.agents();
    expect(agents.data.some((a: any) => a.name === "build")).toBe(true);
    const commands = await client.command.list();
    expect(Array.isArray(commands.data)).toBe(true);
    const files = await client.find.files({ query: "a", dirs: "true" });
    expect(Array.isArray(files.data)).toBe(true);
  });

  it("reports a wrong password as an error result", async () => {
    const bad = createCompatClient({ baseUrl: url ?? "", authorization: "Basic " + btoa("opencode:wrong") });
    const res = await bad.session.list();
    expect((res.error as any)?.name).toBe("UnauthorizedError");
  });
});
