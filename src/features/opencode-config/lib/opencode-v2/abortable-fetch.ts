/**
 * Wrap a fetch so that aborting the request's signal reliably ends a response
 * body that is already being read.
 *
 * The opencode 2.x client reads its event stream with `body.getReader()`. With
 * some fetch implementations (verified with Node's fetch) firing the request's
 * AbortSignal after the response arrived does not reject the pending
 * `reader.read()`, so the event loop never ends and a disconnect leaks the
 * stream. Here the body is re-exposed through our own ReadableStream, which is
 * errored on abort while the underlying body is cancelled.
 */
export function abortableFetch(base: typeof fetch): typeof fetch {
  return async (input, init) => {
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const response = await base(input, init);
    if (!signal || !response.body) return response;

    const source = response.body.getReader();
    const abortError = () =>
      signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error("The operation was aborted."), { name: "AbortError" });

    let onAbort: (() => void) | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        onAbort = () => {
          controller.error(abortError());
          source.cancel().catch(() => undefined);
        };
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      },
      async pull(controller) {
        try {
          const { value, done } = await source.read();
          if (signal.aborted) return;
          if (done) {
            signal.removeEventListener("abort", onAbort!);
            controller.close();
          } else {
            controller.enqueue(value);
          }
        } catch (e) {
          if (signal.aborted) return;
          signal.removeEventListener("abort", onAbort!);
          controller.error(e);
        }
      },
      cancel(reason) {
        signal.removeEventListener("abort", onAbort!);
        return source.cancel(reason);
      },
    });

    return new Response(body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
