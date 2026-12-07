import { describe, it, expect } from "vitest";
import { legacyPermissionFromV2, V2RunnerEventTranslator, createOpencodeV2Client } from "../opencode-v2-client";
import { toolRequestsFromOpencode, type OpencodePermissionLike } from "../permissions";
import capture from "./fixtures/opencode2-permissions.json";

// Recorded from opencode 2.4.5: the runner's guarded agent reading, globbing, grepping, writing,
// editing, running a compound shell command and reading outside the folder (each approved once).
const events = capture.events as Array<{ id: string; type: string; data: any }>;
const paths = { directory: "C:/work", worktree: "C:/work" };

function translateAll() {
  const t = new V2RunnerEventTranslator();
  return events.flatMap((ev) => t.translate(ev as any));
}

function asked() {
  return translateAll()
    .filter((e) => e.type === "permission.asked")
    .map((e) => e.properties as any);
}

/** The 1.x-normalized request as the adapter passes it to the guard mapping. */
function toLike(p: any): OpencodePermissionLike {
  return { type: p.permission, pattern: p.patterns, ...(p.metadata ? { metadata: p.metadata } : {}) };
}

describe("legacyPermissionFromV2 on recorded requests", () => {
  it("gives the guard the full shell command from the tool call, not the split sub-commands", () => {
    const shell = asked().find((p) => p.permission === "bash");
    expect(shell.metadata.command).toBe("echo hi && echo there");
    expect(toolRequestsFromOpencode(toLike(shell), paths)).toEqual([
      { kind: "shell", summary: "echo hi && echo there", shell: "posix", rawKind: "bash" },
    ]);
  });

  it("maps reads, writes, edits and the outside-folder check to absolute paths", () => {
    const summaries = asked().map((p) => {
      const [r] = toolRequestsFromOpencode(toLike(p), paths);
      return `${p.permission} ${r.kind} ${r.summary}`;
    });
    expect(summaries).toEqual([
      "read read C:\\work\\a.txt",
      "glob read C:\\work",
      "grep read C:\\work/*.txt",
      "edit write C:\\work\\b.txt",
      "edit write C:\\work\\b.txt",
      "bash shell echo hi && echo there",
      "external_directory write C:/Windows",
      "read read C:/Windows/win.ini",
      "read read C:\\work\\sub\\c.txt",
    ]);
  });

  it("keeps a shell request opaque when the tool call input is unknown", () => {
    const p = legacyPermissionFromV2({ id: "per_1", sessionID: "ses_1", action: "shell", resources: ["rm -rf x", "echo y"] });
    const [r] = toolRequestsFromOpencode(toLike(p), paths);
    expect(r).toMatchObject({ kind: "shell", opaque: true, summary: "rm -rf x\necho y" });
  });
});

describe("V2RunnerEventTranslator", () => {
  it("announces each step's assistant message before its parts and ends the turn with session.idle", () => {
    const out = translateAll();
    const firstUpdate = out.findIndex((e) => e.type === "message.updated");
    const firstPart = out.findIndex((e) => e.type === "message.part.updated");
    expect(firstUpdate).toBeGreaterThanOrEqual(0);
    expect(firstUpdate).toBeLessThan(firstPart);
    expect((out[firstUpdate].properties as any).info).toMatchObject({ role: "assistant", sessionID: capture.sessionID });
    expect(out.at(-1)).toEqual({ type: "session.idle", properties: { sessionID: capture.sessionID } });
  });

  it("attaches text deltas to the translated text part", () => {
    const withDelta = translateAll().filter((e) => e.type === "message.part.updated" && typeof e.properties.delta === "string");
    expect(withDelta.length).toBeGreaterThan(0);
  });

  it("reports sub-agent sessions with their parent", () => {
    const t = new V2RunnerEventTranslator();
    expect(t.translate({ id: "e", type: "session.created", data: { sessionID: "ses_child", parentID: "ses_root" } } as any)).toEqual([
      { type: "session.created", properties: { info: { id: "ses_child", parentID: "ses_root" } } },
    ]);
  });
});

describe("createOpencodeV2Client permission replies", () => {
  it("replies on the request's session route with the decision", async () => {
    const calls: Array<{ path: string; body: any }> = [];
    const ask = events.find((e) => e.type === "permission.asked")!;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const text = await req.text();
      calls.push({ path, body: text ? JSON.parse(text) : undefined });
      if (path === "/api/event") {
        return new Response(`data: ${JSON.stringify(ask)}\n\n`, { headers: { "content-type": "text/event-stream" } });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch;
    const client = createOpencodeV2Client(
      { baseUrl: "http://127.0.0.1:1", directory: "C:/work", headers: { Authorization: "Basic x" } },
      fetchImpl,
    );
    const { stream } = await client.event.subscribe({}, { signal: new AbortController().signal });
    for await (const _ of stream) {
      // drain
    }
    const result = await client.permission.reply({ requestID: ask.data.id, reply: "once" });
    expect(result.error).toBeUndefined();
    expect(calls.at(-1)).toEqual({
      path: `/api/session/${ask.data.sessionID}/permission/${ask.data.id}/reply`,
      body: { decision: "once" },
    });
  });

  it("fails a reply to an unknown request", async () => {
    const client = createOpencodeV2Client(
      { baseUrl: "http://127.0.0.1:1", directory: "C:/work", headers: { Authorization: "Basic x" } },
      (async () => new Response(null, { status: 204 })) as typeof fetch,
    );
    expect((await client.permission.reply({ requestID: "per_x", reply: "once" })).error).toBeDefined();
  });
});
