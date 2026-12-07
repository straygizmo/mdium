/**
 * Convert an opencode 2.x session history (`message.list`) into the opencode
 * 1.x `session.messages` shape (`{ info, parts }[]`) that `doLoadSession`
 * renders. Only user and assistant entries are kept; markers such as `idle`,
 * `model-switched` or `agent-switched` have no 1.x counterpart.
 */
import type { Part } from "@opencode-ai/sdk/v2/client";
import {
  makeReasoningPart,
  makeTextPart,
  makeToolPart,
  toolOutputText,
  type ToolCallState,
  type ToolStatus,
} from "./v1-shapes";

export interface V1HistoryEntry {
  info: Record<string, any>;
  parts: Part[];
}

const TOOL_STATUSES: ToolStatus[] = ["pending", "running", "completed", "error"];

function toolState(item: any): ToolCallState {
  const state = item.state ?? {};
  const status: ToolStatus = TOOL_STATUSES.includes(state.status) ? state.status : "completed";
  const err = state.error;
  return {
    callID: String(item.id ?? ""),
    name: String(item.name ?? "tool"),
    status,
    input: state.input && typeof state.input === "object" ? state.input : {},
    output: toolOutputText(state.content),
    error: typeof err === "string" ? err : String(err?.message ?? err?.type ?? ""),
    metadata: state.metadata && typeof state.metadata === "object" ? state.metadata : undefined,
    start: Number(item.time?.created ?? 0),
    end: item.time?.completed !== undefined ? Number(item.time.completed) : undefined,
  };
}

export function historyToV1(sessionID: string, messages: unknown[]): V1HistoryEntry[] {
  const out: V1HistoryEntry[] = [];
  for (const raw of messages) {
    const m = raw as any;
    if (!m || typeof m !== "object") continue;
    const created = Number(m.time?.created ?? 0);
    if (m.type === "user") {
      out.push({
        info: { id: m.id, sessionID, role: "user", time: { created } },
        parts: [makeTextPart(sessionID, m.id, 0, String(m.text ?? ""))],
      });
    } else if (m.type === "assistant") {
      const parts: Part[] = [];
      let textOrdinal = 0;
      let reasoningOrdinal = 0;
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (c?.type === "text") parts.push(makeTextPart(sessionID, m.id, textOrdinal++, String(c.text ?? "")));
        else if (c?.type === "reasoning")
          parts.push(makeReasoningPart(sessionID, m.id, reasoningOrdinal++, String(c.text ?? ""), Number(c.time?.created ?? created)));
        else if (c?.type === "tool") parts.push(makeToolPart(sessionID, m.id, toolState(c)));
      }
      out.push({
        info: {
          id: m.id,
          sessionID,
          role: "assistant",
          providerID: m.model?.providerID ?? "unknown",
          modelID: m.model?.id ?? "unknown",
          cost: typeof m.cost === "number" ? m.cost : 0,
          ...(m.tokens ? { tokens: m.tokens } : {}),
          time: { created, ...(m.time?.completed ? { completed: m.time.completed } : {}) },
        },
        parts,
      });
    }
  }
  return out;
}
