import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { tool, objectSchema } from "../plugin/plugin-shim";
import { toV2Tool, type V2Tool } from "../plugin/index";
import { buildV2PluginFiles, rewriteToolSource } from "../plugin-files";
import { BUILTIN_CUSTOM_TOOLS } from "../../builtin-registry";

/**
 * Install the plugin folder exactly as MDium does (into a temp dir), run its
 * setup against a fake 2.x plugin context and return the tools it registers.
 */
async function installAndLoad(): Promise<Record<string, V2Tool>> {
  const dir = mkdtempSync(join(tmpdir(), "mdium-plugin-"));
  for (const file of buildV2PluginFiles(Object.values(BUILTIN_CUSTOM_TOOLS))) {
    mkdirSync(dirname(join(dir, file.path)), { recursive: true });
    writeFileSync(join(dir, file.path), file.content);
  }
  const plugin = (await import(/* @vite-ignore */ pathToFileURL(join(dir, "index.ts")).href)).default;
  const added: Record<string, V2Tool> = {};
  await plugin.setup({
    location: { directory: "C:/w" },
    tool: { transform: async (cb: any) => cb({ add: (t: V2Tool) => (added[t.name] = t) }) },
  });
  return added;
}

describe("plugin shim", () => {
  it("builds JSON Schema for the zod subset the tools use", () => {
    const s = tool.schema;
    expect(
      objectSchema({
        pattern: s.string().describe("p"),
        limit: s.number().optional().describe("l"),
        mode: s.enum(["a", "b"]).optional(),
        list: s.array(s.object({ v: s.union([s.string(), s.boolean()]) })),
      }),
    ).toEqual({
      type: "object",
      properties: {
        pattern: { type: "string", description: "p" },
        limit: { type: "number", description: "l" },
        mode: { type: "string", enum: ["a", "b"] },
        list: {
          type: "array",
          items: {
            type: "object",
            properties: { v: { anyOf: [{ type: "string" }, { type: "boolean" }] } },
            required: ["v"],
          },
        },
      },
      required: ["pattern", "list"],
    });
  });
});

describe("builtin tools as 2.x tools", () => {
  it("registers every builtin tool from the installed folder as a direct tool with a JSON input schema", async () => {
    const tools = await installAndLoad();
    expect(Object.keys(tools).sort()).toEqual(Object.keys(BUILTIN_CUSTOM_TOOLS).sort());
    for (const t of Object.values(tools)) {
      expect(t.description.length).toBeGreaterThan(0);
      expect(t.options).toEqual({ codemode: false });
      expect(t.input.type).toBe("object");
      for (const prop of Object.values(t.input.properties as Record<string, any>)) {
        expect(typeof prop.type === "string" || Array.isArray(prop.anyOf)).toBe(true);
      }
    }
    expect(tools.folder_grep.input.required).toEqual(["pattern"]);
    expect((tools.vba_run.input.properties as any).macros.items.properties.args.items.anyOf).toHaveLength(3);
  });

  it("passes the input and the opened folder to the 1.x execute and wraps the text", async () => {
    const execute = vi.fn(async (args: any, ctx: any) => `${args.q}@${ctx.worktree}/${ctx.sessionID}`);
    const t = toV2Tool("x", { description: "d", args: { q: tool.schema.string() }, execute }, "C:/w");
    const signal = new AbortController().signal;
    const res = await t.execute({ q: "hi" }, { sessionID: "ses_1", messageID: "msg_1", agent: "build", signal });
    expect(res).toEqual({ content: "hi@C:/w/ses_1" });
    expect(execute.mock.calls[0][1].abort).toBe(signal);
    expect(execute.mock.calls[0][1].directory).toBe("C:/w");
  });
});

describe("plugin folder files", () => {
  it("points the 1.x plugin import at the shim", () => {
    expect(rewriteToolSource(`import { tool } from "@opencode-ai/plugin";\nimport x from "y";`)).toBe(
      `import { tool } from "../plugin-shim.ts";\nimport x from "y";`,
    );
  });

  it("lays out package.json, the loader, the shim and every tool", () => {
    const files = buildV2PluginFiles(Object.values(BUILTIN_CUSTOM_TOOLS));
    const paths = files.map((f) => f.path);
    expect(paths.slice(0, 3)).toEqual(["package.json", "index.ts", "plugin-shim.ts"]);
    expect(paths).toContain("tools/rag_search.ts");
    expect(JSON.parse(files[0].content)).toMatchObject({ type: "module", main: "index.ts" });
    for (const f of files.filter((f) => f.path.startsWith("tools/"))) {
      expect(f.content).not.toContain("@opencode-ai/plugin");
      expect(f.content).toContain(`from "../plugin-shim.ts"`);
    }
  });
});
