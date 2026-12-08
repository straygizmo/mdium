/** Data for a single Markdown table */
export interface MarkdownTable {
  heading: string | null;
  headers: string[];
  alignments: string[];
  rows: string[][];
  start_line: number;
  end_line: number;
}

/** Parse result for the entire Markdown document */
export interface ParsedDocument {
  lines: string[];
  tables: MarkdownTable[];
}

/** File tree entry */
export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  children: FileEntry[] | null;
}

/** Cell position */
export interface CellPosition {
  tableIndex: number;
  row: number;
  col: number;
}

/** Context menu position and state */
export interface ContextMenuState {
  x: number;
  y: number;
  visible: boolean;
  tableIndex: number;
  row: number;
  col: number;
}

/** Snapshot for Undo/Redo */
export type TablesSnapshot = MarkdownTable[];

/** Recent file entry */
export interface RecentFile {
  path: string;
  name: string;
  ts: number;
}

/** Recent folder entry */
export interface RecentFolder {
  path: string;
  name: string;
  ts: number;
}

/** MCP server configuration */
export interface McpServer {
  type: "stdio";
  command: string;
  args: string[];
  env: Record<string, string>;
  disabled?: boolean;
}

/** Skill info */
export interface SkillInfo {
  dirName: string;
  name: string;
  description: string;
  userInvocable: boolean;
  allowedTools: string[];
  content: string;
}

/** AI API settings */
export interface AiSettings {
  provider: string;
  apiKey: string;
  model: string;
  baseUrl: string;
  /** "openai" = Chat Completions API, "openai-responses" = Responses API (custom provider only) */
  apiFormat: "openai" | "openai-responses" | "anthropic" | "azure";
  verifiedModels?: Record<string, string[]>;
  azureResourceName?: string;
  azureApiVersion?: string;
}

/** RAG settings */
export interface RagSettings {
  embeddingModel:
    | "Xenova/multilingual-e5-large"
    | "Xenova/multilingual-e5-base"
    | "Xenova/multilingual-e5-small"
    | "sirasagi62/ruri-v3-30m-ONNX"
    | "sirasagi62/ruri-v3-130m-ONNX";
  minChunkLength: number;
  fileExtensions: string;
  retrieveTopK: number;
  retrieveMinScore: number;
  /** "vector" = embedding only, "hybrid" = embedding + BM25 fused via RRF. */
  searchMode: "vector" | "hybrid";
  /** RRF weight for the BM25 rank, 0..1 (vector weight = 1 - bm25Weight). */
  bm25Weight: number;
}

/** Medium publishing settings */
export interface MediumSettings {
  apiToken: string;
}

/** Opencode agent definition */
export interface OpencodeAgent {
  description?: string;
  mode?: "primary" | "subagent" | "all";
  model?: string;
  prompt?: string;
  temperature?: number;
  top_p?: number;
  steps?: number;
  disable?: boolean;
  tools?: Record<string, boolean>;
  color?: string;
  hidden?: boolean;
}

/** Opencode custom command */
export interface OpencodeCommand {
  template: string;
  description?: string;
  agent?: string;
  model?: string;
}

/** Opencode MCP server */
export interface OpencodeMcpServer {
  type?: "local" | "remote";
  enabled?: boolean;
  // local (command is string[] in opencode format; string in legacy/claude format)
  command?: string | string[];
  args?: string[];
  environment?: Record<string, string>;
  // remote
  url?: string;
  headers?: Record<string, string>;
  // timeout in milliseconds for tool calls (default: 10000)
  timeout?: number;
}

/** Opencode custom tool */
export interface OpencodeCustomTool {
  description?: string;
  command: string;
}

/** Opencode skill */
export interface OpencodeSkill {
  description?: string;
  content: string;
}

/** Opencode WebUI settings */
export interface OpencodeWebUi {
  enabled?: boolean;
  port?: number;
  host?: string;
}

/** Opencode configuration */
export interface OpencodeConfig {
  model?: string;
  rules?: string[];
  tools?: Record<string, boolean>;
  agents?: Record<string, OpencodeAgent>;
  command?: Record<string, OpencodeCommand>;
  mcp?: Record<string, OpencodeMcpServer>;
  skills?: Record<string, OpencodeSkill>;
  customTools?: Record<string, OpencodeCustomTool>;
  webui?: OpencodeWebUi;
  /** opencode native plugin array: package specs (npm name / git URL / local path) */
  plugin?: string[];
}

/** Opencode config tab */
export type OpencodeConfigTab = "rules" | "tools" | "agents" | "commands" | "mcp" | "skills" | "custom-tools" | "webui" | "plugins";

/** Opencode top-level tab */
export type OpencodeTopTab = "chat" | "settings";

/** Claude panel top-level tab */
export type ClaudeTopTab = "chat" | "settings";

/** Claude settings sub-tab */
export type ClaudeSettingsTab = "general" | "rules" | "mcp" | "skills" | "plugins";

/** Codex panel top-level tab */
export type CodexTopTab = "chat" | "settings";

/** Codex settings sub-tab */
export type CodexSettingsTab = "general" | "rules" | "mcp" | "skills";

/** Copilot panel top-level tab */
export type CopilotTopTab = "chat" | "settings";

/** Copilot settings sub-tab */
export type CopilotSettingsTab = "general" | "rules" | "mcp" | "skills";

/** MCP server entry in Copilot CLI mcp-config.json / .github/mcp.json (`mcpServers.<name>`) */
export interface CopilotMcpServer {
  name: string;
  type: "local" | "http" | "sse";
  /** Local (stdio) server command */
  command?: string;
  args: string[];
  env: Record<string, string>;
  /** Remote (http / sse) server URL */
  url?: string;
  headers: Record<string, string>;
  /** Tool filter: undefined or ["*"] means all tools */
  tools?: string[];
  /** Tool call timeout in milliseconds */
  timeout?: number;
  /** False when the name is listed in settings.json `disabledMcpServers` */
  enabled: boolean;
}

/** MCP server entry in Codex config.toml (`[mcp_servers.<name>]`) */
export interface CodexMcpServer {
  name: string;
  /** Local (stdio) server command */
  command?: string;
  args: string[];
  env: Record<string, string>;
  /** Remote (streamable HTTP) server URL */
  url?: string;
  bearerTokenEnvVar?: string;
  enabled: boolean;
  startupTimeoutSec?: number;
  toolTimeoutSec?: number;
}

/** Slidev dev server state for a given markdown file */
export interface SlidevSession {
  /** Temp directory path */
  tempDir: string;
  /** Dev server port */
  port: number;
  /** Whether the dev server is ready */
  ready: boolean;
  /** Error message if startup failed */
  error?: string;
}

/** Built-in MCP server definition */
export interface BuiltinMcpServer {
  serverName: string;
  type: "local";
  command: string[];
  enabled: boolean;
  environment: Record<string, string>;
}

/** Built-in skill definition */
export interface BuiltinSkill {
  name: string;
  description: string;
  content: string;
  /** Bumped whenever content changes so auto-install overwrites older copies. */
  version: number;
}

/** Built-in command definition */
export interface BuiltinCommand {
  name: string;
  description: string;
  template: string;
  agent?: string;
  model?: string;
}

/** A single masking rule: `from` (sensitive string) -> `to` (alias). */
export interface ReplacementRule {
  id: string;
  from: string;
  to: string;
  enabled: boolean;
}

/** Replacement (masking) settings stored in the app settings store. */
export interface ReplacementSettings {
  enabled: boolean;
  rules: ReplacementRule[];
}
