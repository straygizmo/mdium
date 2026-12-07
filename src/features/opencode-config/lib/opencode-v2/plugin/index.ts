// mdium-plugin-version: 1
// mdium opencode 2.x plugin: registers MDium's builtin tools with opencode 2.x.
//
// opencode 2.x no longer loads `~/.config/opencode/tools/*.ts`; tools come from
// plugins. MDium installs this folder as `~/.config/opencode/plugins/mdium/`
// with a copy of every builtin tool file under ./tools/ (the same files
// opencode 1.x loads from tools/, their `@opencode-ai/plugin` import pointed
// at ./plugin-shim.ts). opencode 1.x ignores plugin folders, so both
// generations can share one config directory.
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { objectSchema, type LegacyToolDefinition } from "./plugin-shim.ts";

/** The opencode 2.x tool call context fields used here (see `@opencode/plugin`). */
export interface V2ToolCallContext {
  readonly sessionID: string;
  readonly messageID: string;
  readonly agent: string;
  readonly signal: AbortSignal;
}

/** A 2.x tool registration (`ToolEditor.add` input). */
export interface V2Tool {
  readonly name: string;
  readonly description: string;
  readonly input: Record<string, unknown>;
  readonly options: { readonly codemode: boolean };
  execute(input: unknown, context: V2ToolCallContext): Promise<{ content: string }>;
}

/**
 * A 2.x tool for a 1.x tool definition. `codemode: false` makes it a direct
 * tool, as in 1.x (otherwise the model reaches it only through Code Mode, and
 * agent tool switches and the chat's tool cards would not see its name).
 */
export function toV2Tool(name: string, definition: LegacyToolDefinition, directory: string): V2Tool {
  return {
    name,
    description: definition.description,
    input: objectSchema(definition.args),
    options: { codemode: false },
    async execute(input, context) {
      const text = await definition.execute(input ?? {}, {
        sessionID: context.sessionID,
        messageID: context.messageID,
        agent: context.agent,
        directory,
        worktree: directory,
        // Read lazily: reading the signal opts a 2.x tool into cooperative stop.
        get abort() {
          return context.signal;
        },
      });
      return { content: String(text) };
    },
  };
}

interface PluginContext {
  readonly location: { readonly directory: string };
  readonly tool: {
    transform(callback: (editor: { add(tool: V2Tool): void }) => void): Promise<unknown>;
  };
}

export default {
  id: "mdium",
  async setup(ctx: PluginContext) {
    const dir = fileURLToPath(new URL("./tools/", import.meta.url));
    const files = (await readdir(dir)).filter((f) => f.endsWith(".ts")).sort();
    const tools: V2Tool[] = [];
    for (const file of files) {
      try {
        const mod = await import(pathToFileURL(join(dir, file)).href);
        tools.push(toV2Tool(file.slice(0, -3), mod.default as LegacyToolDefinition, ctx.location.directory));
      } catch (e) {
        console.error(`[mdium] failed to load tool ${file}:`, e);
      }
    }
    await ctx.tool.transform((editor) => {
      for (const t of tools) editor.add(t);
    });
  },
};
