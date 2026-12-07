/**
 * Translate the opencode 2.x event stream (`GET /api/event`) into the opencode
 * 1.x events MDium's chat code already handles (`message.part.updated`,
 * `message.updated`, `session.idle`, `session.error`, `question.asked`, ...).
 *
 * 2.x streams fine-grained events per step (`session.text.delta`,
 * `session.tool.called`, ...); 1.x sends whole parts that replace the previous
 * version of the same part. The translator therefore keeps the parts being
 * built and emits the full part on every change. One translator is used per
 * event stream.
 */
import {
  makeReasoningPart,
  makeTextPart,
  makeToolPart,
  toolOutputText,
  toV1Error,
  type StructuredError,
  type ToolCallState,
} from "./v1-shapes";

/** A 2.x event as received from the stream (only the fields read here). */
export interface V2Event {
  type: string;
  created?: number;
  data?: any;
}

/** A 1.x event in the shape the chat code reads (`{ type, properties }`). */
export interface V1Event {
  type: string;
  properties: Record<string, any>;
}

/** A 2.x form field (only the fields the question card needs). */
export interface FormField {
  key: string;
  type: string;
  title?: string;
  description?: string;
  options?: Array<{ value?: string; label?: string; description?: string }>;
  custom?: boolean;
}

/** Question forms awaiting an answer, so `question.reply` can map answers to form fields. */
export class QuestionForms {
  private forms = new Map<string, { sessionID: string; fields: FormField[] }>();

  register(formID: string, sessionID: string, fields: FormField[]): void {
    this.forms.set(formID, { sessionID, fields });
  }

  get(formID: string): { sessionID: string; fields: FormField[] } | undefined {
    return this.forms.get(formID);
  }

  remove(formID: string): void {
    this.forms.delete(formID);
  }
}

interface StepInfo {
  providerID: string;
  modelID: string;
  started: number;
}

export class V2EventTranslator {
  private texts = new Map<string, string>();
  private reasonings = new Map<string, { text: string; start: number }>();
  private tools = new Map<string, ToolCallState>();
  private steps = new Map<string, StepInfo>();

  constructor(private readonly forms: QuestionForms = new QuestionForms()) {}

  translate(ev: V2Event): V1Event[] {
    const d = ev.data ?? {};
    const now = typeof ev.created === "number" ? ev.created : Date.now();
    switch (ev.type) {
      case "session.step.started":
        this.steps.set(d.assistantMessageID, {
          providerID: d.model?.providerID ?? "unknown",
          modelID: d.model?.id ?? "unknown",
          started: typeof d.started === "number" ? d.started : now,
        });
        return [];

      case "session.text.started":
      case "session.text.delta":
      case "session.text.ended": {
        const key = `${d.assistantMessageID}:${d.ordinal}`;
        let text = this.texts.get(key) ?? "";
        if (ev.type === "session.text.delta") text += String(d.delta ?? "");
        if (ev.type === "session.text.ended") text = String(d.text ?? text);
        if (ev.type === "session.text.ended") this.texts.delete(key);
        else this.texts.set(key, text);
        return [partUpdated(makeTextPart(d.sessionID, d.assistantMessageID, d.ordinal, text))];
      }

      case "session.reasoning.started":
      case "session.reasoning.delta":
      case "session.reasoning.ended": {
        const key = `${d.assistantMessageID}:${d.ordinal}`;
        const cur = this.reasonings.get(key) ?? { text: "", start: now };
        if (ev.type === "session.reasoning.delta") cur.text += String(d.delta ?? "");
        if (ev.type === "session.reasoning.ended") cur.text = String(d.text ?? cur.text);
        if (ev.type === "session.reasoning.ended") this.reasonings.delete(key);
        else this.reasonings.set(key, cur);
        return [partUpdated(makeReasoningPart(d.sessionID, d.assistantMessageID, d.ordinal, cur.text, cur.start))];
      }

      case "session.tool.input.started":
      case "session.tool.called":
      case "session.tool.progress":
      case "session.tool.success":
      case "session.tool.failed":
        return [partUpdated(makeToolPart(d.sessionID, d.assistantMessageID, this.updateTool(ev.type, d, now)))];

      case "session.step.ended":
      case "session.step.failed": {
        const step = this.steps.get(d.assistantMessageID);
        this.steps.delete(d.assistantMessageID);
        // Usage accounting only. A failed step may be retried (e.g. on 429), so
        // terminal errors are reported from session.execution.failed instead.
        if (!d.tokens) return [];
        return [
          {
            type: "message.updated",
            properties: {
              info: {
                id: d.assistantMessageID,
                sessionID: d.sessionID,
                role: "assistant",
                providerID: step?.providerID ?? "unknown",
                modelID: step?.modelID ?? "unknown",
                cost: typeof d.cost === "number" ? d.cost : 0,
                tokens: d.tokens,
                time: { created: step?.started ?? now, completed: now },
              },
            },
          },
        ];
      }

      case "session.execution.succeeded":
      case "session.execution.interrupted":
        this.clearSession(d.sessionID);
        return [idle(d.sessionID)];

      case "session.execution.failed":
        this.clearSession(d.sessionID);
        return [
          { type: "session.error", properties: { sessionID: d.sessionID, error: toV1Error(d.error as StructuredError) } },
          idle(d.sessionID),
        ];

      case "form.created": {
        const form = d.form;
        if (!form || form.metadata?.kind !== "question") return [];
        const fields: FormField[] = Array.isArray(form.fields) ? form.fields : [];
        this.forms.register(form.id, form.sessionID, fields);
        return [
          {
            type: "question.asked",
            properties: {
              id: form.id,
              sessionID: form.sessionID,
              questions: fields.map((f) => ({
                question: f.description ?? f.title ?? "",
                header: f.title,
                options: (f.options ?? []).map((o) => ({
                  label: o.label ?? o.value ?? "",
                  description: o.description,
                })),
                multiple: f.type === "multiselect",
                custom: f.custom !== false,
              })),
            },
          },
        ];
      }

      case "form.replied":
      case "form.cancelled": {
        if (!this.forms.get(d.id)) return [];
        this.forms.remove(d.id);
        return [
          {
            type: ev.type === "form.replied" ? "question.replied" : "question.rejected",
            properties: { id: d.id, requestID: d.id, sessionID: d.sessionID },
          },
        ];
      }

      default:
        return [];
    }
  }

  private updateTool(type: string, d: any, now: number): ToolCallState {
    const callID = String(d.id);
    const cur: ToolCallState = this.tools.get(callID) ?? {
      callID,
      name: "tool",
      status: "pending",
      input: {},
      start: now,
    };
    switch (type) {
      case "session.tool.input.started":
        cur.name = String(d.name ?? cur.name);
        break;
      case "session.tool.called":
        cur.status = "running";
        if (d.input && typeof d.input === "object") cur.input = d.input;
        break;
      case "session.tool.progress":
        cur.status = "running";
        cur.metadata = { ...(cur.metadata ?? {}), ...(d.metadata ?? {}) };
        break;
      case "session.tool.success":
        cur.status = "completed";
        cur.output = toolOutputText(d.content);
        cur.metadata = { ...(cur.metadata ?? {}), ...(d.metadata ?? {}) };
        cur.end = now;
        break;
      case "session.tool.failed":
        cur.status = "error";
        cur.error = String(d.error?.message ?? d.error?.type ?? "");
        cur.end = now;
        break;
    }
    if (cur.status === "completed" || cur.status === "error") this.tools.delete(callID);
    else this.tools.set(callID, cur);
    return { ...cur };
  }

  /** Drop the in-progress state of a session whose turn ended. */
  private clearSession(_sessionID: string): void {
    // Parts are keyed by message/call IDs, which never recur, and finished parts
    // are removed as they complete; only interrupted leftovers remain. They are
    // few and small, so a full reset when no turn is open keeps memory bounded.
    if (this.steps.size === 0) {
      this.texts.clear();
      this.reasonings.clear();
      this.tools.clear();
    }
  }
}

function partUpdated(part: unknown): V1Event {
  return { type: "message.part.updated", properties: { part } };
}

function idle(sessionID: string): V1Event {
  return { type: "session.idle", properties: { sessionID } };
}
