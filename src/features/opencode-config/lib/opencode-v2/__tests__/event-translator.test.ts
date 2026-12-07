import { describe, it, expect } from "vitest";
import { QuestionForms, V2EventTranslator, type V1Event } from "../event-translator";
import { toV1Error } from "../v1-shapes";
import textFx from "./fixtures/text.json";
import toolsFx from "./fixtures/tools.json";
import questionFx from "./fixtures/question.json";
import questionCancelFx from "./fixtures/question-cancel.json";
import permissionFx from "./fixtures/permission.json";
import interruptFx from "./fixtures/interrupt.json";
import errorFx from "./fixtures/error.json";

function run(fx: { events: unknown[] }, forms = new QuestionForms()): V1Event[] {
  const t = new V2EventTranslator(forms);
  return fx.events.flatMap((e) => t.translate(e as any));
}

/** Last version of every part, keyed by part id (1.x parts replace earlier versions). */
function finalParts(out: V1Event[]): Map<string, any> {
  const parts = new Map<string, any>();
  for (const e of out) if (e.type === "message.part.updated") parts.set(e.properties.part.id, e.properties.part);
  return parts;
}

describe("V2EventTranslator", () => {
  it("builds the full assistant text and ends the turn with session.idle", () => {
    const out = run(textFx);
    const texts = [...finalParts(out).values()].filter((p) => p.type === "text");
    expect(texts).toHaveLength(1);
    const ended = (textFx.events as any[]).find((e) => e.type === "session.text.ended");
    expect(texts[0].text).toBe(ended.data.text);
    expect(texts[0].sessionID).toBe(textFx.sessionID);
    expect(out[out.length - 1]).toEqual({ type: "session.idle", properties: { sessionID: textFx.sessionID } });
    expect(out.filter((e) => e.type === "session.idle")).toHaveLength(1);
    expect(out.some((e) => e.type === "session.error")).toBe(false);
  });

  it("emits the growing text on every delta", () => {
    const t = new V2EventTranslator();
    const base = { sessionID: "s", assistantMessageID: "m", ordinal: 0 };
    t.translate({ type: "session.text.started", data: base });
    const a = t.translate({ type: "session.text.delta", data: { ...base, delta: "Hel" } });
    const b = t.translate({ type: "session.text.delta", data: { ...base, delta: "lo" } });
    expect(a[0].properties.part.text).toBe("Hel");
    expect(b[0].properties.part.text).toBe("Hello");
    expect(a[0].properties.part.id).toBe(b[0].properties.part.id);
  });

  it("tracks tool calls through to completed and error states", () => {
    const parts = [...finalParts(run(toolsFx)).values()].filter((p) => p.type === "tool");
    const shell = parts.find((p) => p.tool === "shell");
    const read = parts.find((p) => p.tool === "read");
    expect(shell.state).toMatchObject({ status: "completed", input: { command: "echo hi" }, output: "hi\n" });
    expect(read.state).toMatchObject({ status: "error", input: { path: "missing-file.txt" } });
    expect(read.state.error).toContain("File not found");
    expect(shell.callID).not.toBe(read.callID);
  });

  it("reports pending then running before a tool finishes", () => {
    const t = new V2EventTranslator();
    const base = { sessionID: "s", assistantMessageID: "m", id: "call_1" };
    const started = t.translate({ type: "session.tool.input.started", data: { ...base, name: "shell" } });
    const called = t.translate({ type: "session.tool.called", data: { ...base, input: { command: "ls" } } });
    expect(started[0].properties.part.state.status).toBe("pending");
    expect(called[0].properties.part).toMatchObject({ tool: "shell", state: { status: "running", input: { command: "ls" } } });
  });

  it("records usage per step as message.updated with the step's model", () => {
    const usage = run(toolsFx).filter((e) => e.type === "message.updated");
    const steps = (toolsFx.events as any[]).filter((e) => e.type === "session.step.ended");
    expect(usage).toHaveLength(steps.length);
    expect(usage[0].properties.info).toMatchObject({
      id: steps[0].data.assistantMessageID,
      sessionID: toolsFx.sessionID,
      role: "assistant",
      providerID: "opencode",
      modelID: "subq-savant-1.4-free",
      tokens: steps[0].data.tokens,
    });
  });

  it("turns a question form into question.asked and registers the form", () => {
    const forms = new QuestionForms();
    const t = new V2EventTranslator(forms);
    const created = (questionFx.events as any[]).find((e) => e.type === "form.created");
    const [asked] = t.translate(created);
    expect(asked.type).toBe("question.asked");
    expect(asked.properties.id).toBe(created.data.form.id);
    expect(asked.properties.sessionID).toBe(questionFx.sessionID);
    const qs = asked.properties.questions;
    expect(qs).toHaveLength(2);
    expect(qs[0]).toMatchObject({ multiple: false, custom: true });
    expect(qs[0].options.map((o: any) => o.label)).toEqual(["Red", "Blue"]);
    expect(qs[1].multiple).toBe(true);
    expect(qs[0].question).toBe(created.data.form.fields[0].description);
    expect(qs[0].header).toBe(created.data.form.fields[0].title);
    expect(forms.get(created.data.form.id)?.fields.map((f) => f.key)).toEqual(["q0", "q1"]);
  });

  it("maps form.replied and form.cancelled to question.replied / question.rejected", () => {
    const replied = run(questionFx).find((e) => e.type === "question.replied");
    expect(replied?.properties.sessionID).toBe(questionFx.sessionID);
    const rejected = run(questionCancelFx).find((e) => e.type === "question.rejected");
    expect(rejected?.properties.sessionID).toBe(questionCancelFx.sessionID);
  });

  it("ignores non-question forms", () => {
    const t = new V2EventTranslator();
    expect(t.translate({ type: "form.created", data: { form: { id: "f", sessionID: "s", metadata: { kind: "other" }, fields: [] } } })).toEqual([]);
  });

  it("ends an interrupted turn with session.idle and no error", () => {
    const out = run(interruptFx);
    expect(out.some((e) => e.type === "session.error")).toBe(false);
    expect(out[out.length - 1].type).toBe("session.idle");
  });

  it("reports a failed execution as session.error followed by session.idle", () => {
    const out = run(errorFx);
    const errIdx = out.findIndex((e) => e.type === "session.error");
    expect(errIdx).toBeGreaterThanOrEqual(0);
    expect(out[errIdx].properties.error).toEqual({
      name: "UnknownError",
      data: { message: "provider.no-route: Model unavailable: openai/no-such-model" },
    });
    expect(out[errIdx + 1]).toEqual({ type: "session.idle", properties: { sessionID: errorFx.sessionID } });
  });

  it("completes a turn that waited for a permission", () => {
    const out = run(permissionFx);
    const shell = [...finalParts(out).values()].find((p) => p.tool === "shell");
    expect(shell.state.status).toBe("completed");
    expect(out[out.length - 1].type).toBe("session.idle");
  });
});

describe("toV1Error", () => {
  it("maps HTTP statuses to APIError (429 kept for the rate-limit message)", () => {
    expect(toV1Error({ type: "provider.http", status: 429, message: "slow down" })).toEqual({
      name: "APIError",
      data: { statusCode: 429, message: "slow down" },
    });
  });

  it("maps provider auth and abort errors", () => {
    expect(toV1Error({ type: "provider.auth.missing", message: "no key" }).name).toBe("ProviderAuthError");
    expect(toV1Error({ type: "aborted", message: "Step interrupted" }).name).toBe("MessageAbortedError");
  });

  it("falls back to UnknownError with the type and message", () => {
    expect(toV1Error({ type: "x.y", message: "boom" })).toEqual({ name: "UnknownError", data: { message: "x.y: boom" } });
    expect(toV1Error(undefined)).toEqual({ name: "UnknownError", data: { message: "" } });
  });
});
