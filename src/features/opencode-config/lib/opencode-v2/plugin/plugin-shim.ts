// mdium opencode 2.x plugin: stand-in for the opencode 1.x `@opencode-ai/plugin`
// package, so MDium's builtin tool files run unchanged inside a 2.x plugin.
//
// MDium installs each builtin tool file under ./tools/ with its
// `@opencode-ai/plugin` import pointed here. `tool()` keeps the definition as
// is and `tool.schema` builds JSON Schema instead of zod: only the builders the
// builtin tools use are provided (string, number, boolean, enum, array, object,
// union, optional, describe).

type JsonSchema = Record<string, unknown>;

/** A schema built by `tool.schema`, chainable like the zod subset the tools use. */
export interface SchemaNode {
  readonly json: JsonSchema;
  readonly isOptional: boolean;
  optional(): SchemaNode;
  describe(description: string): SchemaNode;
}

function node(json: JsonSchema, isOptional = false): SchemaNode {
  return {
    json,
    isOptional,
    optional: () => node(json, true),
    describe: (description) => node({ ...json, description }, isOptional),
  };
}

/** JSON Schema of an object whose fields are `tool.schema` nodes. */
export function objectSchema(shape: Record<string, SchemaNode>): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, field] of Object.entries(shape)) {
    properties[key] = field.json;
    if (!field.isOptional) required.push(key);
  }
  return { type: "object", properties, ...(required.length > 0 ? { required } : {}) };
}

const schema = {
  string: () => node({ type: "string" }),
  number: () => node({ type: "number" }),
  boolean: () => node({ type: "boolean" }),
  enum: (values: readonly string[]) => node({ type: "string", enum: [...values] }),
  array: (item: SchemaNode) => node({ type: "array", items: item.json }),
  object: (shape: Record<string, SchemaNode>) => node(objectSchema(shape)),
  union: (options: readonly SchemaNode[]) => node({ anyOf: options.map((o) => o.json) }),
};

/** The opencode 1.x tool context fields the builtin tools read. */
export interface LegacyToolContext {
  readonly sessionID: string;
  readonly messageID: string;
  readonly agent: string;
  readonly directory: string;
  readonly worktree: string;
  readonly abort: AbortSignal;
}

export interface LegacyToolDefinition {
  readonly description: string;
  readonly args: Record<string, SchemaNode>;
  execute(args: any, context: LegacyToolContext): Promise<string> | string;
}

export function tool<T extends LegacyToolDefinition>(definition: T): T {
  return definition;
}
tool.schema = schema;
