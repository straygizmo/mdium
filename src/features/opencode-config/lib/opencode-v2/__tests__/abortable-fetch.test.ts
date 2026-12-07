import { describe, it, expect } from "vitest";
import { abortableFetch } from "../abortable-fetch";

/** A fetch whose body yields the given chunks, then never ends (like an SSE stream). */
function endlessFetch(chunks: string[], onCancel?: () => void): typeof fetch {
  return async () => {
    const enc = new TextEncoder();
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (i < chunks.length) {
          controller.enqueue(enc.encode(chunks[i++]));
          return;
        }
        // Never resolves: a pending read that only cancel() can end.
        return new Promise<void>(() => undefined);
      },
      cancel() {
        onCancel?.();
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
}

describe("abortableFetch", () => {
  it("ends a pending read when the signal is aborted", async () => {
    let cancelled = false;
    const f = abortableFetch(endlessFetch(["data: 1\n\n"], () => (cancelled = true)));
    const ac = new AbortController();
    const res = await f("http://x/api/event", { signal: ac.signal });
    const reader = res.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("data: 1\n\n");
    const pending = reader.read();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(cancelled).toBe(true);
  });

  it("passes the body through when not aborted", async () => {
    const base: typeof fetch = async () => new Response("hello", { status: 201, headers: { "x-a": "1" } });
    const res = await abortableFetch(base)("http://x", { signal: new AbortController().signal });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-a")).toBe("1");
    expect(await res.text()).toBe("hello");
  });

  it("returns the original response when there is no signal", async () => {
    const original = new Response("x");
    const res = await abortableFetch(async () => original)("http://x");
    expect(res).toBe(original);
  });

  it("errors immediately when the signal was aborted before the body is read", async () => {
    const ac = new AbortController();
    const f = abortableFetch(endlessFetch(["a"]));
    const res = await f("http://x", { signal: ac.signal });
    ac.abort();
    await expect(res.body!.getReader().read()).rejects.toMatchObject({ name: "AbortError" });
  });
});
