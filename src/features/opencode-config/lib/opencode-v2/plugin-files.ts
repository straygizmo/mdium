/**
 * Files of MDium's opencode 2.x plugin folder (`~/.config/opencode/plugins/mdium/`),
 * built from the same builtin tool sources opencode 1.x loads from `tools/`.
 * See plugin/index.ts for how the folder registers the tools.
 */
import pluginIndexSrc from "./plugin/index.ts?raw";
import pluginShimSrc from "./plugin/plugin-shim.ts?raw";

/** Folder name under `<opencode config>/plugins/`. */
export const V2_PLUGIN_DIR_NAME = "mdium";

export interface PluginFile {
  /** Path relative to the plugin folder, with "/" separators. */
  path: string;
  content: string;
}

const PACKAGE_JSON =
  JSON.stringify(
    { name: "mdium-opencode-plugin", private: true, type: "module", main: "index.ts" },
    null,
    2,
  ) + "\n";

const PLUGIN_IMPORT_RE = /(from\s+)(["'])@opencode-ai\/plugin\2/g;

/** A 1.x tool source with its `@opencode-ai/plugin` import pointed at the plugin's shim. */
export function rewriteToolSource(source: string): string {
  return source.replace(PLUGIN_IMPORT_RE, `$1"../plugin-shim.ts"`);
}

/** Every file of the plugin folder for the given builtin tools (`{ fileName, content }`). */
export function buildV2PluginFiles(tools: ReadonlyArray<{ fileName: string; content: string }>): PluginFile[] {
  return [
    { path: "package.json", content: PACKAGE_JSON },
    { path: "index.ts", content: pluginIndexSrc },
    { path: "plugin-shim.ts", content: pluginShimSrc },
    ...tools.map((t) => ({ path: `tools/${t.fileName}`, content: rewriteToolSource(t.content) })),
  ];
}
