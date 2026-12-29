import { readFileSync } from "node:fs";
import { parseCodeMap, type CodeEntry, type CodeKey, type ContextRecord } from "seikotrace";

// Source paths and symbols are chosen by this app. Never use a trace label as a path.
type Sources = Record<"src/bundle.ts" | "src/agent.ts", string>;
const targets: (CodeKey & { file: keyof Sources; symbol: string })[] = [
  { file: "src/bundle.ts", symbol: "bundleTools.readBundle", kind: "tool", name: "read_bundle" },
  { file: "src/bundle.ts", symbol: "bundleTools.readBundle", kind: "field", name: "read_bundle", field: "modules" },
  { file: "src/bundle.ts", symbol: "bundleTools.readBudget", kind: "tool", name: "read_budget" },
  { file: "src/bundle.ts", symbol: "bundleTools.readImporters", kind: "tool", name: "read_importers" },
  { file: "src/agent.ts", symbol: "LocalChatModel._generate", kind: "step", name: "model_request" },
];

export function sourceEntries(sources: Sources): CodeEntry[] {
  const positions = new Map<string, { file: string; line: number }>();
  for (const [file, text] of Object.entries(sources)) {
    for (const [index, line] of text.split(/\r?\n/).entries()) {
      const parts = line.split("// @seikotrace ");
      if (parts.length === 1) continue;
      const marker = parts[1].trim();
      if (parts.length !== 2 || !parts[0].trim() || positions.has(marker))
        throw new Error("Invalid or duplicate source marker");
      positions.set(marker, { file, line: index + 1 });
    }
  }
  return targets.map(target => {
    const field = target.kind === "field" ? "." + target.field : "";
    const position = positions.get(target.kind + ":" + target.name + field);
    if (position?.file !== target.file) throw new Error("Missing or misplaced source marker");
    return { ...target, line: position.line };
  });
}

export function buildCodeMap(records: ContextRecord[], revision = "workspace") {
  if (!records.length) throw new Error("Source mapping requires runs");
  const { app, environment, name } = records[0].run;
  const traceIds = records.map(({ run }) => {
    if (run.app !== app || run.environment !== environment || run.name !== name)
      throw new Error("Mixed run scopes");
    return run.traceId;
  });
  const entries = sourceEntries({
    "src/bundle.ts": readFileSync(new URL("./bundle.ts", import.meta.url), "utf8"),
    "src/agent.ts": readFileSync(new URL("./agent.ts", import.meta.url), "utf8"),
  });
  return parseCodeMap({ version: 1, app, environment, name, revision, traceIds, entries });
}
