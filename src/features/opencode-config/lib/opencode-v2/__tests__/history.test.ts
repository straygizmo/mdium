import { describe, it, expect } from "vitest";
import { historyToV1 } from "../history";
import textFx from "./fixtures/text.json";
import toolsFx from "./fixtures/tools.json";
import errorFx from "./fixtures/error.json";
import imageFx from "./fixtures/image.json";
import questionCancelFx from "./fixtures/question-cancel.json";

describe("historyToV1", () => {
  it("keeps user and assistant entries with 1.x roles and text parts", () => {
    const out = historyToV1(textFx.sessionID, textFx.history);
    expect(out.map((m) => m.info.role)).toEqual(["user", "assistant"]);
    const user = out[0];
    expect(user.parts).toEqual([
      expect.objectContaining({ type: "text", text: (textFx.history[0] as any).text, sessionID: textFx.sessionID }),
    ]);
    const assistantText = out[1].parts.filter((p) => p.type === "text").map((p: any) => p.text).join("");
    expect(assistantText).toBe((textFx.history[1] as any).content.find((c: any) => c.type === "text").text);
  });

  it("carries usage on assistant entries for session totals", () => {
    const out = historyToV1(textFx.sessionID, textFx.history);
    const src = textFx.history[1] as any;
    expect(out[1].info).toMatchObject({
      role: "assistant",
      providerID: "opencode",
      modelID: "subq-savant-1.4-free",
      cost: src.cost,
      tokens: src.tokens,
    });
  });

  it("converts tool items into tool parts with status, input, output and error", () => {
    const tools = historyToV1(toolsFx.sessionID, toolsFx.history).flatMap((m) => m.parts).filter((p: any) => p.type === "tool") as any[];
    const shell = tools.find((t) => t.tool === "shell");
    const read = tools.find((t) => t.tool === "read");
    expect(shell.state).toMatchObject({ status: "completed", input: { command: "echo hi" }, output: "hi\n" });
    expect(read.state).toMatchObject({ status: "error", error: "File not found: missing-file.txt" });
  });

  it("drops idle and model-switched markers", () => {
    const out = historyToV1(errorFx.sessionID, errorFx.history);
    expect(out.map((m) => m.info.role)).toEqual(["user"]);
  });

  it("keeps only the text of a user message with an image", () => {
    const out = historyToV1(imageFx.sessionID, imageFx.history);
    expect(out[0].parts).toHaveLength(1);
    expect((out[0].parts[0] as any).text).toBe("What is in this image? One word.");
  });

  it("reads a dismissed question tool as an error part", () => {
    const tool = historyToV1(questionCancelFx.sessionID, questionCancelFx.history)
      .flatMap((m) => m.parts)
      .find((p: any) => p.type === "tool") as any;
    expect(tool.tool).toBe("question");
    expect(tool.state.status).toBe("error");
    expect(tool.state.error).toBe("The user dismissed this question");
  });

  it("ignores malformed entries", () => {
    expect(historyToV1("s", [null, 1, { type: "assistant" }])).toEqual([
      expect.objectContaining({ info: expect.objectContaining({ role: "assistant" }), parts: [] }),
    ]);
  });
});
