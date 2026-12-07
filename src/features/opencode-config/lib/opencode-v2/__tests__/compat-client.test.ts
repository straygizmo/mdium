import { describe, it, expect } from "vitest";
import { createCompatClient, PASSTHROUGH_EVENT_PREFIX, toV2McpConfig } from "../compat-client";
import questionFx from "./fixtures/question.json";
import textFx from "./fixtures/text.json";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  body: any;
  auth: string | null;
}

type Responder = (call: Call) => Response | undefined;

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
const empty = () => new Response(null, { status: 204 });

function sse(events: unknown[]): Response {
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function harness(responder: Responder) {
  const calls: Call[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const req = input instanceof Request ? input : new Request(input, init);
    const url = new URL(req.url);
    const text = await req.text();
    const call: Call = {
      method: req.method,
      path: url.pathname,
      query: url.searchParams,
      body: text ? JSON.parse(text) : undefined,
      auth: req.headers.get("authorization"),
    };
    calls.push(call);
    return responder(call) ?? json({ _tag: "NotFound", message: "unexpected " + call.path }, 404);
  };
  const client = createCompatClient({ baseUrl: "http://127.0.0.1:4799", authorization: "Basic abc", fetch: fetchImpl });
  return { client, calls };
}

const session = (id: string, title?: string) => ({
  id,
  projectID: "p",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  ...(title ? { title } : {}),
  location: { directory: "/x" },
});

describe("createCompatClient", () => {
  it("sends the Authorization header and returns 1.x-shaped sessions", async () => {
    const { client, calls } = harness((c) =>
      c.path === "/api/session" ? json({ data: [session("ses_1", "Hello"), session("ses_2")], cursor: {} }) : undefined,
    );
    const res = await client.session.list();
    expect(calls[0].auth).toBe("Basic abc");
    expect(calls[0].query.get("order")).toBe("desc");
    expect(res.error).toBeUndefined();
    expect(res.data.map((s: any) => [s.id, s.title, s.time.updated])).toEqual([
      ["ses_1", "Hello", 2],
      ["ses_2", "", 2],
    ]);
  });

  it("creates a session with the title", async () => {
    const { client, calls } = harness((c) => (c.method === "POST" && c.path === "/api/session" ? json({ data: session("ses_9", "t") }) : undefined));
    const res = await client.session.create({ title: "t" });
    expect(calls[0].body).toEqual({ title: "t" });
    expect(res.data.id).toBe("ses_9");
  });

  it("prompts with joined text and inline files, switching the agent only when it changes", async () => {
    const { client, calls } = harness((c) => {
      if (c.path === "/api/session/ses_1/agent") return empty();
      if (c.path === "/api/session/ses_1/prompt") return json({ data: { id: "msg_1", type: "user" } });
      return undefined;
    });
    const parts = [
      { type: "text", text: "hello" },
      { type: "file", mime: "image/png", url: "data:image/png;base64,AAA", filename: "a.png" },
    ];
    await client.session.promptAsync({ sessionID: "ses_1", agent: "plan", parts });
    await client.session.promptAsync({ sessionID: "ses_1", agent: "plan", parts: [{ type: "text", text: "again" }] });
    expect(calls.map((c) => c.path)).toEqual(["/api/session/ses_1/agent", "/api/session/ses_1/prompt", "/api/session/ses_1/prompt"]);
    expect(calls[0].body).toEqual({ agent: "plan" });
    expect(calls[1].body).toEqual({
      text: "hello",
      files: [{ uri: "data:image/png;base64,AAA", name: "a.png", source: { type: "inline" } }],
    });
    expect(calls[2].body).toEqual({ text: "again" });
  });

  it("interrupts on abort and maps command arguments", async () => {
    const { client, calls } = harness((c) => {
      if (c.path === "/api/session/ses_1/interrupt") return json({ data: { interrupted: true } });
      if (c.path === "/api/session/ses_1/command") return empty();
      return undefined;
    });
    await client.session.abort({ sessionID: "ses_1" });
    await client.session.command({ sessionID: "ses_1", command: "review", arguments: "branch" });
    expect(calls[0].method).toBe("POST");
    expect(calls[1].body).toEqual({ name: "review", text: "branch" });
  });

  it("pages through the history and converts it", async () => {
    // A full first page (200 entries: the user message plus idle markers), then the rest.
    const [user, ...rest] = textFx.history as any[];
    const filler = Array.from({ length: 199 }, (_, i) => ({ id: `idle_${i}`, type: "idle", time: { created: 0 } }));
    const { client, calls } = harness((c) => {
      if (c.path !== `/api/session/${textFx.sessionID}/message`) return undefined;
      return c.query.get("cursor")
        ? json({ data: rest, cursor: { next: "c3" } })
        : json({ data: [user, ...filler], cursor: { next: "c2" } });
    });
    const res = await client.session.messages({ sessionID: textFx.sessionID });
    expect(calls).toHaveLength(2);
    expect(calls[0].query.get("order")).toBe("asc");
    expect(calls[1].query.get("cursor")).toBe("c2");
    expect(calls[1].query.get("order")).toBeNull();
    expect(res.data.map((m: any) => m.info.role)).toEqual(["user", "assistant"]);
  });

  it("lists agents by id and commands by name", async () => {
    const { client } = harness((c) => {
      if (c.path === "/api/agent")
        return json({ location: {}, data: [{ id: "build", name: "Build", description: "d", mode: "primary", hidden: false }] });
      if (c.path === "/api/command") return json({ location: {}, data: [{ name: "init", description: "x" }] });
      return undefined;
    });
    expect((await client.app.agents()).data).toEqual([{ name: "build", description: "d", mode: "primary", hidden: false }]);
    expect((await client.command.list()).data).toEqual([{ name: "init", description: "x" }]);
  });

  it("finds files, marking directories with a trailing slash", async () => {
    const { client, calls } = harness((c) =>
      c.path === "/api/fs/find"
        ? json({ location: {}, data: [{ path: "src/a.ts", type: "file" }, { path: "src", type: "directory" }] })
        : undefined,
    );
    const res = await client.find.files({ query: "a", dirs: "true" });
    expect(calls[0].query.get("query")).toBe("a");
    expect(calls[0].query.get("type")).toBeNull();
    expect(res.data).toEqual(["src/a.ts", "src/"]);
  });

  it("returns thrown client errors as { error } readable by describeRequestError", async () => {
    const { client } = harness((c) =>
      c.path === "/api/session/ses_x/interrupt" ? json({ _tag: "SessionNotFoundError", sessionID: "ses_x" }, 404) : undefined,
    );
    const res = await client.session.abort({ sessionID: "ses_x" });
    expect(res.data).toBeUndefined();
    expect((res.error as any).name).toBe("SessionNotFoundError");
    expect(typeof (res.error as any).data.message).toBe("string");
  });

  it("streams translated events and answers a question form by field", async () => {
    const created = (questionFx.events as any[]).find((e) => e.type === "form.created");
    const form = created.data.form;
    const { client, calls } = harness((c) => {
      if (c.path === "/api/event") return sse([{ id: "e0", type: "server.connected", data: {} }, created]);
      if (c.path === `/api/session/${form.sessionID}/form/${form.id}/reply`) return empty();
      return undefined;
    });
    const { stream } = await client.event.subscribe(undefined, { signal: new AbortController().signal });
    const seen: any[] = [];
    for await (const ev of stream) seen.push(ev);
    expect(seen[0].type).toBe(PASSTHROUGH_EVENT_PREFIX + "server.connected");
    expect(seen[1]).toMatchObject({ type: "question.asked", properties: { id: form.id } });

    const res = await client.question.reply({ requestID: form.id, answers: [["Blue"], ["Apple", "Grape"]] });
    expect(res.error).toBeUndefined();
    const reply = calls.find((c) => c.path.endsWith("/reply"))!;
    expect(reply.body).toEqual({ answer: { q0: "Blue", q1: ["Apple", "Grape"] } });
  });

  it("fails a reply to an unknown form instead of guessing the session", async () => {
    const { client } = harness(() => undefined);
    const res = await client.question.reply({ requestID: "frm_unknown", answers: [["x"]] });
    expect(res.error).toBeDefined();
  });

  it("syncs MCP servers through the experimental endpoints", async () => {
    const { client, calls } = harness((c) => (c.path.startsWith("/api/experimental/mcp") ? empty() : undefined));
    await client.mcp.add({ name: "pw", config: { type: "local", command: ["npx", "x"], enabled: true } });
    await client.mcp.disconnect({ name: "pw" });
    expect(calls.map((c) => c.path)).toEqual(["/api/experimental/mcp/pw", "/api/experimental/mcp/pw/disconnect"]);
    expect(calls[0].body).toEqual({ config: { type: "local", command: ["npx", "x"] } });
  });
});

describe("toV2McpConfig", () => {
  it("inverts enabled and splits a numeric timeout", () => {
    expect(toV2McpConfig({ type: "remote", url: "u", enabled: false, timeout: 5000 })).toEqual({
      type: "remote",
      url: "u",
      disabled: true,
      timeout: { catalog: 5000, execution: 5000 },
    });
  });
});
