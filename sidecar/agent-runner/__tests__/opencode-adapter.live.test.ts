/**
 * Live check of the opencode adapter against the opencode on PATH. Skipped unless
 * OPENCODE_ADAPTER_LIVE_DIR names a scratch folder to work in. The adapter starts its own
 * dedicated server (as in MDium), so run it with the opencode generation to check first on PATH
 * and, to keep the user's config untouched, XDG_* pointing at a scratch config. It needs a model
 * that works without credentials (the server's default free model) and may take minutes.
 */
import { describe, it, expect } from "vitest";
import type { AgentEvent, ToolRequest } from "../../../src/shared/types/agent-runner";
import { OpencodeAdapter } from "../opencode-adapter";

const dir = process.env.OPENCODE_ADAPTER_LIVE_DIR;
// Optional "provider/model", e.g. a free model when the scratch config has no credentials.
const model = process.env.OPENCODE_ADAPTER_LIVE_MODEL;

describe.skipIf(!dir)("opencode adapter against a live server", () => {
  it("runs a guarded turn: the guard sees the full shell command and the user approves it", async () => {
    const adapter = new OpencodeAdapter();
    const events: AgentEvent[] = [];
    const checked: ToolRequest[] = [];
    const asked: ToolRequest[] = [];
    try {
      const session = await adapter.startSession(
        { workingDirectory: dir!, permission: "cli-default", guarded: true, ...(model ? { model } : {}) },
        {
          onEvent: (e) => events.push(e),
          checkTool: (r) => {
            checked.push(r);
            return true;
          },
          requestPermission: async (r) => {
            asked.push(r);
            return true;
          },
        },
      );
      const text = await session.runTurn(
        "Run this shell command with your shell tool: echo live-ok && echo second. Then reply with exactly the first line it printed.",
        new AbortController().signal,
      );
      expect(text).toContain("live-ok");
      expect(checked).toContainEqual(expect.objectContaining({ kind: "shell", summary: "echo live-ok && echo second" }));
      expect(asked).toContainEqual(expect.objectContaining({ kind: "shell", summary: "echo live-ok && echo second" }));
      expect(events.some((e) => e.type === "tool_finished" && e.ok)).toBe(true);
      expect(events.some((e) => e.type === "assistant_message")).toBe(true);
    } finally {
      await adapter.dispose();
    }
  }, 900_000);
});
