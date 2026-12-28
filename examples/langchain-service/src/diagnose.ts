import { agentInput, makeAgent, model } from "./agent.ts";
import { outcome, type DiagnosisRequest } from "./bundle.ts";
import { startSimulator } from "./simulator.ts";
import { createTracer } from "seikotrace";

export const rates = [{ ...model, input: 2, cached: 1, output: 4 }];
const tracer = createTracer({
  app: "bundle-agent", environment: "demo", rates, toolFields: {read_bundle: ["modules"]},
});

export async function diagnose(request: DiagnosisRequest) {
  // A short-lived peer per run keeps receiver-side counts independent under concurrency.
  const peer = await startSimulator();
  try {
    const { value, report } = await tracer.run("diagnose", async run => {
      const agent = makeAgent(request, peer.url, run.fetch(globalThis.fetch));
      const result = await agent.invoke(agentInput(), { callbacks: [run.langchain(model)] });
      const decision = outcome.parse(JSON.parse(String(result.messages.at(-1)?.content)));
      run.setStatus(decision.status === "diagnosed" ? "ok" : "error");
      return decision;
    });
    return { ...request, outcome: value, metering: "simulated", received: peer.receipts, report };
  } finally {
    await peer.close();
  }
}
