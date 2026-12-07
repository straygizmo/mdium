/**
 * An opencode 2.x client (`@opencode/client`) behind the opencode 1.x client
 * surface MDium uses (`OpencodeClientLike`): same method names, arguments and
 * `{ data, error }` results, with 2.x events and histories translated to 1.x
 * shapes. This lets the chat, completion, MCP sync and commit-message code run
 * unchanged against either server generation.
 */
import { OpenCode } from "@opencode/client";
import { abortableFetch } from "./abortable-fetch";
import { QuestionForms, V2EventTranslator, type V1Event } from "./event-translator";
import { historyToV1 } from "./history";

/** The `{ data, error }` result of a 1.x SDK call (the fields MDium reads). */
export interface CompatResult<T = unknown> {
  data?: T;
  error?: unknown;
  response?: { status?: number };
}

type Params = Record<string, any>;

/**
 * The subset of the opencode 1.x `OpencodeClient` MDium calls. Both the real
 * 1.x client and the 2.x compat client satisfy it.
 */
export interface OpencodeClientLike {
  session: {
    list(params?: Params, options?: Params): Promise<CompatResult<any>>;
    create(params?: Params, options?: Params): Promise<CompatResult<any>>;
    promptAsync(params: Params, options?: Params): Promise<CompatResult<any>>;
    abort(params: Params, options?: Params): Promise<CompatResult<any>>;
    command(params: Params, options?: Params): Promise<CompatResult<any>>;
    messages(params: Params, options?: Params): Promise<CompatResult<any>>;
    delete(params: Params, options?: Params): Promise<CompatResult<any>>;
  };
  app: { agents(params?: Params, options?: Params): Promise<CompatResult<any>> };
  command: { list(params?: Params, options?: Params): Promise<CompatResult<any>> };
  find: { files(params: Params, options?: Params): Promise<CompatResult<any>> };
  event: { subscribe(params?: Params, options?: Params): Promise<{ stream: AsyncIterable<unknown> }> };
  question: {
    reply(params: Params, options?: Params): Promise<CompatResult<any>>;
    reject(params: Params, options?: Params): Promise<CompatResult<any>>;
  };
  mcp: {
    add(params: Params, options?: Params): Promise<CompatResult<any>>;
    disconnect(params: Params, options?: Params): Promise<CompatResult<any>>;
  };
}

export interface CompatClientOptions {
  baseUrl: string;
  /** Value of the Authorization header (Basic auth for the server password). */
  authorization?: string;
  fetch?: typeof fetch;
}

/** Prefix for 2.x events with no 1.x counterpart (still delivered so any event resets the stall watchdog). */
export const PASSTHROUGH_EVENT_PREFIX = "opencode2.";

/** Express a thrown 2.x client error as the 1.x `{ error }` result read by `describeRequestError`. */
function toErrorResult(e: unknown): CompatResult<never> {
  const err = e as { _tag?: string; name?: string; message?: string; reason?: string } | null;
  const name = err?._tag ?? err?.name ?? "Error";
  const message = err?.message ?? String(e);
  return { error: { name, data: { message } } };
}

async function wrap<T>(fn: () => Promise<T>): Promise<CompatResult<T>> {
  try {
    return { data: await fn() };
  } catch (e) {
    return toErrorResult(e);
  }
}

/** 1.x MCP server config → 2.x config (`enabled` → inverse `disabled`, numeric timeout → per-purpose). */
export function toV2McpConfig(config: Params): any {
  const { enabled, timeout, ...rest } = config ?? {};
  const out: Params = { ...rest };
  if (enabled === false) out.disabled = true;
  if (typeof timeout === "number") out.timeout = { catalog: timeout, execution: timeout };
  else if (timeout && typeof timeout === "object") out.timeout = timeout;
  return out;
}

export function createCompatClient(options: CompatClientOptions): OpencodeClientLike {
  const fetchImpl = abortableFetch(options.fetch ?? globalThis.fetch.bind(globalThis));
  const client = OpenCode.make({
    baseUrl: options.baseUrl,
    fetch: fetchImpl,
    ...(options.authorization ? { headers: { authorization: options.authorization } } : {}),
  });
  const forms = new QuestionForms();
  // Agent most recently selected per session (2.x selects the agent per session, not per prompt).
  const sessionAgents = new Map<string, string>();

  async function* translated(signal?: AbortSignal): AsyncGenerator<V1Event> {
    const translator = new V2EventTranslator(forms);
    for await (const ev of client.event.subscribe(signal ? { signal } : undefined)) {
      const out = translator.translate(ev as any);
      if (out.length > 0) yield* out;
      else yield { type: PASSTHROUGH_EVENT_PREFIX + (ev as { type: string }).type, properties: {} };
    }
  }

  return {
    session: {
      list: () =>
        wrap(async () => {
          const res = await client.session.list({ limit: 100, order: "desc" });
          return res.data.map((s) => ({ ...s, title: s.title ?? "" }));
        }),
      create: (params) => wrap(() => client.session.create({ title: params?.title })),
      promptAsync: (params) =>
        wrap(async () => {
          const sessionID = String(params.sessionID);
          const agent = typeof params.agent === "string" ? params.agent : undefined;
          if (agent && sessionAgents.get(sessionID) !== agent) {
            await client.session.switchAgent({ sessionID, agent });
            sessionAgents.set(sessionID, agent);
          }
          const parts: any[] = Array.isArray(params.parts) ? params.parts : [];
          const text = parts
            .filter((p) => p?.type === "text")
            .map((p) => String(p.text ?? ""))
            .join("\n\n");
          const files = parts
            .filter((p) => p?.type === "file" && typeof p.url === "string")
            .map((p) => ({ uri: p.url as string, ...(p.filename ? { name: String(p.filename) } : {}), source: { type: "inline" as const } }));
          return client.session.prompt({ sessionID, text, ...(files.length > 0 ? { files } : {}) });
        }),
      abort: (params) => wrap(() => client.session.interrupt({ sessionID: String(params.sessionID) })),
      command: (params) =>
        wrap(() =>
          client.session.command({
            sessionID: String(params.sessionID),
            name: String(params.command),
            text: String(params.arguments ?? ""),
          }),
        ),
      messages: (params) =>
        wrap(async () => {
          const sessionID = String(params.sessionID);
          const all: unknown[] = [];
          const limit = 200;
          let cursor: string | undefined;
          // Page through the whole history (bounded). The server always returns
          // a next cursor, so a short page marks the end; a cursor already
          // encodes the order and must not be combined with it.
          for (let page = 0; page < 50; page++) {
            const res = await client.message.list(
              cursor ? { sessionID, limit, cursor } : { sessionID, limit, order: "asc" },
            );
            all.push(...res.data);
            const next = res.cursor?.next;
            if (!next || res.data.length < limit) break;
            cursor = next;
          }
          return historyToV1(sessionID, all);
        }),
      delete: (params) =>
        wrap(async () => {
          await client.session.remove({ sessionID: String(params.sessionID) });
          sessionAgents.delete(String(params.sessionID));
          return true;
        }),
    },
    app: {
      agents: () =>
        wrap(async () => {
          const res = await client.agent.list();
          return res.data.map((a) => ({
            name: a.id,
            description: a.description ?? "",
            mode: a.mode,
            hidden: a.hidden,
          }));
        }),
    },
    command: {
      list: () =>
        wrap(async () => {
          const res = await client.command.list();
          return res.data.map((c) => ({ name: c.name, description: c.description }));
        }),
    },
    find: {
      files: (params) =>
        wrap(async () => {
          const res = await client.file.find({
            query: String(params.query ?? ""),
            limit: 50,
            ...(params.directory ? { location: { directory: String(params.directory) } } : {}),
            ...(params.dirs === "true" || params.dirs === true ? {} : { type: "file" as const }),
          });
          return res.data.map((e) => (e.type === "directory" ? `${e.path}/` : e.path));
        }),
    },
    event: {
      subscribe: async (_params, opts) => ({ stream: translated(opts?.signal as AbortSignal | undefined) }),
    },
    question: {
      reply: (params) =>
        wrap(async () => {
          const formID = String(params.requestID);
          const form = forms.get(formID);
          if (!form) throw new Error(`Unknown question form: ${formID}`);
          const answers: string[][] = Array.isArray(params.answers) ? params.answers : [];
          const answer: Record<string, string | string[]> = {};
          form.fields.forEach((field, i) => {
            const values = (answers[i] ?? []).map(String);
            answer[field.key] = field.type === "multiselect" ? values : (values[0] ?? "");
          });
          await client.session.form.reply({ sessionID: form.sessionID, formID, answer });
          return true;
        }),
      reject: (params) =>
        wrap(async () => {
          const formID = String(params.requestID);
          const form = forms.get(formID);
          if (!form) throw new Error(`Unknown question form: ${formID}`);
          await client.session.form.cancel({ sessionID: form.sessionID, formID });
          return true;
        }),
    },
    mcp: {
      add: (params) =>
        wrap(async () => {
          await client.experimental.mcp.add({ server: String(params.name), config: toV2McpConfig(params.config) });
          return true;
        }),
      disconnect: (params) =>
        wrap(async () => {
          await client.experimental.mcp.disconnect({ server: String(params.name) });
          return true;
        }),
    },
  };
}
