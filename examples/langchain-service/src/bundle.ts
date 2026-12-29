import "./local.ts";
import { tool } from "langchain";
import { z } from "zod";

export const diagnosisRequest = z.strictObject({
  mode: z.enum(["baseline", "optimized", "clipped"]),
  scenario: z.enum(["direct", "transitive", "missing"]),
});
export type DiagnosisRequest = z.infer<typeof diagnosisRequest>;

export const outcome = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("diagnosed"), dependency: z.string(),
    path: z.array(z.string()), growthBytes: z.number(), excessBytes: z.number(),
  }),
  z.strictObject({ status: z.literal("insufficient_evidence") }),
]);

export interface Dependency {
  name: string;
  growthBytes: number;
  path?: string[];
  lookup?: boolean;
}

export function largest(rows: Dependency[]) {
  return rows.reduce((a, b) => a.growthBytes > b.growthBytes ? a : b);
}

// The report represents a local build artifact. Only the tools can read it.
function buildReport(scenario: DiagnosisRequest["scenario"]) {
  const target: Dependency = scenario === "direct"
    ? { name: "pdf-reader", growthBytes: 80000, path: ["app", "pdf-reader"] }
    : { name: "geo-data", growthBytes: 130000,
        path: scenario === "missing" ? undefined : ["app", "charts", "geo-data"] };
  const rows = Array.from({ length: 160 }, (_, i) => ({
    name: "module-" + i, growthBytes: i * 20, path: ["app", "module-" + i],
    source: "fixture-private-source/src/module-" + i + ".ts",
  }));
  const report: Dependency[] = rows;
  report.splice(63, 0, target);
  return report;
}

function selectModules(mode: DiagnosisRequest["mode"], rows: Dependency[]) {
  if (mode === "baseline") return rows;
  const { name, growthBytes, path } = largest(rows);
  // Preserve direct evidence. For a longer path retain a way to look it up.
  const evidence = path?.length === 2 ? { path } : { lookup: mode === "optimized" };
  return [{ name, growthBytes, ...evidence }];
}

export function bundleTools({ mode, scenario }: DiagnosisRequest) {
  const rows = buildReport(scenario);
  const schema = z.object({ build: z.literal("fixture-private-build") });
  const readBundle = tool(() => { // @seikotrace tool:read_bundle
    return JSON.stringify({ modules: selectModules(mode, rows) }); // @seikotrace field:read_bundle.modules
  }, { name: "read_bundle", description: "Read dependency growth in bytes.", schema });

  const readBudget = tool(() => JSON.stringify({ limitBytes: 50000 }), { // @seikotrace tool:read_budget
    name: "read_budget", description: "Read the allowed growth per dependency.", schema,
  });

  const readImporters = tool(({ dependency }) => { // @seikotrace tool:read_importers
    const row = rows.find(row => row.name === dependency);
    return JSON.stringify({ path: row?.path ?? null });
  }, {
    name: "read_importers", description: "Look up one dependency's path from the app.",
    schema: schema.extend({ dependency: z.string() }),
  });
  return [readBundle, readBudget, readImporters];
}
