import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { OpenCode } from "@opencode/client";
import { abortableFetch } from "../../src/features/opencode-config/lib/opencode-v2/abortable-fetch";
import { QuestionForms, V2EventTranslator, type V2Event } from "../../src/features/opencode-config/lib/opencode-v2/event-translator";
import type { OpencodeClientLike, OpencodeClientOptions } from "./opencode-adapter";

/*
 * The adapter's client surface (`OpencodeClientLike`, shaped after the opencode 1.x SDK) on an
 * opencode 2.x server, which moved its API under /api/ and changed the contracts.
 *
 * Verified against opencode 2.4.5:
 * - The dedicated server's 1.x-style OPENCODE_CONFIG_CONTENT (`agent`, `permission`, `bash`) is
 *   normalized by 2.x (`agents`, `permissions` rules, `shell`); OPENCODE_DISABLE_PROJECT_CONFIG and
 *   OPENCODE_SERVER_PASSWORD keep working, and `serve` still prints "listening on <url>".
 * - A session is bound to its directory at creation (`location`); there is no per-request scope.
 * - Events of one turn: session.execution.started … step.started (assistantMessageID) … text/
 *   reasoning/tool events … execution.succeeded|failed|interrupted. The PR 1 translator turns them
 *   into 1.x events; this client adds what the adapter's turn logic reads besides (see below).
 * - Permission requests (`permission.asked`) carry `action`, `resources`, optional `metadata` and
 *   `source.id` (the tool call). They differ from 1.x (see legacyPermissionFromV2) and are
 *   answered through POST /api/session/{sessionID}/permission/{requestID}/reply.
 */

type Scope = { directory?: string };
type ClientResult<T = unknown> = { data?: T; error?: unknown };

/** The 2.x permission request fields read here. */
export interface V2PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources?: readonly string[];
  metadata?: Record<string, unknown>;
  source?: { type?: string; id?: string };
}

/** A permission request in the 1.18 `permission.asked` shape the adapter normalizes. */
export interface LegacyPermission {
  id: string;
  sessionID: string;
  permission: string;
  patterns: string[];
  metadata?: Record<string, unknown>;
}

function stringField(record: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = record?.[name];
  return typeof value === "string" && value ? value : undefined;
}

/**
 * A 2.x permission request in the 1.x form the adapter's guard mapping reads. Verified shapes:
 * - shell: `resources` are the command split into sub-commands, so the full command line is
 *   taken from the tool call's input (`toolInput.command`); without it the request stays opaque.
 * - read: `resources` = the path as the tool received it (relative to the session directory).
 * - write and edit: action `edit`, `resources` = the file, `metadata.files[].file`.
 * - external_directory: `resources` = a directory glob (`C:/Windows/*`), reduced to the directory.
 * - glob and grep: `resources` = the pattern, `metadata.root` = the searched directory (1.x `path`),
 *   plus `metadata.include` for grep.
 */
export function legacyPermissionFromV2(request: V2PermissionRequest, toolInput?: Record<string, unknown>): LegacyPermission {
  const resources = (request.resources ?? []).filter((r): r is string => typeof r === "string" && r !== "");
  const metadata: Record<string, unknown> = { ...(request.metadata ?? {}) };
  let permission = request.action;
  let patterns = [...resources];
  switch (request.action) {
    case "shell": {
      permission = "bash";
      const command = stringField(toolInput, "command");
      if (command) metadata.command = command;
      break;
    }
    case "edit": {
      const files = Array.isArray(metadata.files)
        ? (metadata.files as Array<{ file?: unknown }>).map((f) => f?.file).filter((f): f is string => typeof f === "string" && f !== "")
        : [];
      if (files.length > 0) patterns = files;
      delete metadata.files;
      break;
    }
    case "external_directory":
      patterns = resources.map((r) => r.replace(/[\\/]\*+$/, ""));
      break;
    case "glob":
    case "grep": {
      const root = stringField(request.metadata, "root");
      if (root) metadata.path = root;
      break;
    }
  }
  return {
    id: request.id,
    sessionID: request.sessionID,
    permission,
    patterns,
    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

/** Data URI of a local image (the prompt's `file://` URL), since 2.x takes inline files. */
async function inlineFile(url: string, mime: string): Promise<string> {
  const data = await readFile(fileURLToPath(url));
  return `data:${mime};base64,${data.toString("base64")}`;
}

/**
 * Translate a 2.x event into the 1.x events the adapter's turn logic reads:
 * the PR 1 translation, plus
 * - `message.updated` (role assistant, created now) when a step starts, so the turn knows the
 *   assistant message before its text arrives;
 * - the text delta on the translated text part (`properties.delta`) for streaming;
 * - `session.created` with `parentID` for sub-agent sessions;
 * - `permission.asked` in the 1.18 shape (see legacyPermissionFromV2).
 */
export class V2RunnerEventTranslator {
  private readonly translator = new V2EventTranslator(new QuestionForms());
  /** Tool call inputs by call ID, for permission requests that name their tool call. */
  private readonly toolInputs = new Map<string, Record<string, unknown>>();
  /** Session of each pending permission request (the reply route needs it). */
  readonly permissionSessions = new Map<string, string>();

  translate(ev: V2Event): Array<{ type: string; properties: Record<string, unknown> }> {
    const d = (ev.data ?? {}) as Record<string, any>;
    switch (ev.type) {
      case "session.created":
        return [{ type: "session.created", properties: { info: { id: d.sessionID, parentID: d.parentID } } }];
      case "session.tool.called":
        if (typeof d.id === "string" && d.input && typeof d.input === "object") this.toolInputs.set(d.id, d.input);
        break;
      case "permission.asked": {
        const request = d as V2PermissionRequest;
        if (!request.id || !request.sessionID) return [];
        this.permissionSessions.set(request.id, request.sessionID);
        const input = request.source?.id ? this.toolInputs.get(request.source.id) : undefined;
        return [{ type: "permission.asked", properties: { ...legacyPermissionFromV2(request, input) } }];
      }
      case "permission.replied":
        if (typeof d.requestID === "string") this.permissionSessions.delete(d.requestID);
        return [];
    }
    const out = this.translator.translate(ev) as Array<{ type: string; properties: Record<string, unknown> }>;
    if (ev.type === "session.step.started" && typeof d.assistantMessageID === "string") {
      out.unshift({
        type: "message.updated",
        properties: { info: { id: d.assistantMessageID, sessionID: d.sessionID, role: "assistant", time: { created: Date.now() } } },
      });
    }
    if (ev.type === "session.text.delta" && typeof d.delta === "string") {
      for (const e of out) if (e.type === "message.part.updated") e.properties.delta = d.delta;
    }
    return out;
  }
}

function errorResult(e: unknown): ClientResult<never> {
  const err = e as { _tag?: string; name?: string; message?: string } | null;
  return { error: { name: err?._tag ?? err?.name ?? "Error", data: { message: err?.message ?? String(e) } } };
}

async function wrap<T>(fn: () => Promise<T>): Promise<ClientResult<T>> {
  try {
    return { data: await fn() };
  } catch (e) {
    return errorResult(e);
  }
}

/** The adapter's client on an opencode 2.x server. */
export function createOpencodeV2Client(options: OpencodeClientOptions, fetchImpl: typeof fetch = globalThis.fetch): OpencodeClientLike {
  const client = OpenCode.make({
    baseUrl: options.baseUrl,
    fetch: abortableFetch(fetchImpl.bind(globalThis)),
    headers: { authorization: options.headers.Authorization },
  });
  // Agent and model most recently selected per session (2.x selects them per session, not per prompt).
  const agents = new Map<string, string>();
  const models = new Map<string, string>();
  // Shared by every stream of this client: permission replies need the request's session.
  const permissionSessions = new Map<string, string>();
  const directoryOf = (scope: Scope) => scope.directory ?? options.directory;

  return {
    path: {
      get: (scope) =>
        wrap(async () => {
          const info = await client.location.get({ location: { directory: directoryOf(scope) } });
          // Tool paths are relative to the session directory in 2.x, so it serves as both.
          return { directory: info.directory, worktree: info.directory };
        }),
    },
    session: {
      create: (params) =>
        wrap(async () => {
          const session = await client.session.create({ title: params.title, location: { directory: directoryOf(params) } });
          return { id: session.id };
        }),
      promptAsync: (params) =>
        wrap(async () => {
          const { sessionID, agent, model, parts } = params;
          if (agents.get(sessionID) !== agent) {
            await client.session.switchAgent({ sessionID, agent });
            agents.set(sessionID, agent);
          }
          const modelKey = model ? `${model.providerID}/${model.modelID}` : undefined;
          if (model && models.get(sessionID) !== modelKey) {
            await client.session.switchModel({ sessionID, model: { providerID: model.providerID, id: model.modelID } });
            models.set(sessionID, modelKey!);
          }
          const text = parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("\n\n");
          const files = await Promise.all(
            parts
              .filter((p): p is Extract<typeof p, { type: "file" }> => p.type === "file")
              .map(async (p) => ({ uri: await inlineFile(p.url, p.mime), name: p.filename, source: { type: "inline" as const } })),
          );
          await client.session.prompt({ sessionID, text, ...(files.length > 0 ? { files } : {}) });
          return true;
        }),
      abort: (params) => wrap(() => client.session.interrupt({ sessionID: params.sessionID })),
    },
    event: {
      async subscribe(_scope, subscribeOptions) {
        const translator = new V2RunnerEventTranslator();
        async function* stream() {
          for await (const ev of client.event.subscribe({ signal: subscribeOptions.signal })) {
            const out = translator.translate(ev as V2Event);
            for (const [id, sid] of translator.permissionSessions) permissionSessions.set(id, sid);
            // Untranslated events are still delivered: the first one (server.connected) starts the turn.
            if (out.length === 0) yield { type: `opencode2.${(ev as { type: string }).type}`, properties: {} };
            else yield* out;
          }
        }
        return { stream: stream() };
      },
    },
    permission: {
      reply: (params) =>
        wrap(async () => {
          const sessionID = permissionSessions.get(params.requestID);
          if (!sessionID) throw new Error(`Unknown permission request: ${params.requestID}`);
          await client.permission.reply({ sessionID, requestID: params.requestID, decision: params.reply });
          permissionSessions.delete(params.requestID);
          return true;
        }),
      // 1.x-only route of older servers; a 2.x server never emits `permission.updated`.
      respond: async () => ({ error: { name: "Unsupported", data: { message: "permission.respond is not available on opencode 2.x" } } }),
    },
  };
}
