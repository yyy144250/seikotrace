import { validKey } from "./wire.js";

export type ToolFields = Readonly<Record<string, readonly string[]>>;

export interface FieldSize {
  name: string;
  /** UTF-8 bytes of the compact JSON value, excluding the field name and separator. */
  bytes: number;
}

const MAX_TOOLS = 32;
const MAX_FIELDS = 32;
const MAX_BYTES = 2 * 1024 * 1024;

function label(name: unknown): name is string {
  return typeof name === "string" && validKey(name)
    && name !== "prototype" && !Object.hasOwn(Object.prototype, name);
}

// Snapshot the explicit allowlist once, before observing any customer requests.
function allowlist(config?: ToolFields) {
  const tools = new Map<string, string[]>();
  if (config === undefined) return tools;
  if (!config || typeof config !== "object" || Array.isArray(config)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(config))) {
    throw new TypeError("Expected a tool field allowlist");
  }
  const keys = Reflect.ownKeys(config);
  if (keys.length > MAX_TOOLS) throw new TypeError("Too many tools in field allowlist");
  for (const tool of keys) {
    const names = Object.getOwnPropertyDescriptor(config, tool)?.value;
    if (!label(tool) || !Array.isArray(names) || names.length > MAX_FIELDS) {
      throw new TypeError("Invalid tool field allowlist");
    }
    const selected = new Set<string>();
    for (let i = 0; i < names.length; i++) {
      const name = Object.getOwnPropertyDescriptor(names, i)?.value;
      if (!label(name) || selected.has(name)) throw new TypeError("Invalid or duplicate field label");
      selected.add(name);
    }
    tools.set(tool, [...selected]);
  }
  return tools;
}

export function fieldSampler(config?: ToolFields): (tool: string, text: string) => FieldSize[] | undefined {
  const tools = allowlist(config);
  return (tool, text) => {
    const names = tools.get(tool);
    if (!names?.length || typeof text !== "string" || text.length > MAX_BYTES || Buffer.byteLength(text) > MAX_BYTES) return;
    try {
      const data = JSON.parse(text);
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const sizes: FieldSize[] = [];
      for (const name of names) {
        if (Object.hasOwn(data, name)) {
          sizes.push({name, bytes: Buffer.byteLength(JSON.stringify(data[name]))});
        }
      }
      if (sizes.length) return sizes;
    } catch {
      // Invalid JSON or excessive nesting must not affect the tool result.
      return;
    }
  };
}
