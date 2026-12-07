/**
 * Builders for the opencode 1.x shapes (`@opencode-ai/sdk/v2/client` types)
 * that MDium's chat code consumes, from opencode 2.x data. Shared by the event
 * translator (live stream) and the history converter (loaded sessions) so both
 * render identically.
 */
import type { Part, ReasoningPart, TextPart, ToolPart, ToolState } from "@opencode-ai/sdk/v2/client";

export type ToolStatus = "pending" | "running" | "completed" | "error";

/** Tool call state accumulated from 2.x events or read from a history entry. */
export interface ToolCallState {
  callID: string;
  name: string;
  status: ToolStatus;
  input: Record<string, unknown>;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  start: number;
  end?: number;
}

export function textPartId(messageID: string, ordinal: number): string {
  return `${messageID}:text:${ordinal}`;
}

export function reasoningPartId(messageID: string, ordinal: number): string {
  return `${messageID}:reasoning:${ordinal}`;
}

export function makeTextPart(sessionID: string, messageID: string, ordinal: number, text: string): TextPart {
  return { id: textPartId(messageID, ordinal), sessionID, messageID, type: "text", text };
}

export function makeReasoningPart(
  sessionID: string,
  messageID: string,
  ordinal: number,
  text: string,
  start: number,
): ReasoningPart {
  return { id: reasoningPartId(messageID, ordinal), sessionID, messageID, type: "reasoning", text, time: { start } };
}

/** Join the text items of a 2.x tool result (`ToolContent[]`) into one output string. */
export function toolOutputText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content
    .map((c) => (c && typeof c === "object" && (c as { type?: unknown }).type === "text" ? String((c as { text?: unknown }).text ?? "") : ""))
    .join("");
}

function toolTitle(state: ToolCallState): string {
  const title = state.metadata?.title;
  return typeof title === "string" ? title : "";
}

export function makeToolPart(sessionID: string, messageID: string, state: ToolCallState): ToolPart {
  let s: ToolState;
  switch (state.status) {
    case "pending":
      s = { status: "pending", input: state.input, raw: "" };
      break;
    case "running":
      s = { status: "running", input: state.input, time: { start: state.start } };
      break;
    case "completed":
      s = {
        status: "completed",
        input: state.input,
        output: state.output ?? "",
        title: toolTitle(state),
        metadata: state.metadata ?? {},
        time: { start: state.start, end: state.end ?? state.start },
      };
      break;
    case "error":
      s = {
        status: "error",
        input: state.input,
        error: state.error ?? "",
        time: { start: state.start, end: state.end ?? state.start },
      };
      break;
  }
  return {
    id: `${messageID}:tool:${state.callID}`,
    sessionID,
    messageID,
    type: "tool",
    callID: state.callID,
    tool: state.name,
    state: s,
  };
}

/** The 2.x `SessionStructuredError`. */
export interface StructuredError {
  type?: string;
  message?: string;
  status?: number;
}

/**
 * Convert a 2.x structured error into the 1.x error object read by
 * `formatSessionError` / `applySessionError` (`{ name, data }`).
 */
export function toV1Error(err: StructuredError | null | undefined): { name: string; data: Record<string, unknown> } {
  const type = typeof err?.type === "string" ? err.type : "";
  const message = typeof err?.message === "string" ? err.message : "";
  if (type === "aborted") return { name: "MessageAbortedError", data: { message } };
  if (typeof err?.status === "number") return { name: "APIError", data: { statusCode: err.status, message } };
  if (type.startsWith("provider.auth")) return { name: "ProviderAuthError", data: { providerID: "?", message } };
  return { name: "UnknownError", data: { message: type && message ? `${type}: ${message}` : message || type } };
}

export type { Part };
