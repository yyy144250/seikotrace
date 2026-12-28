import { startService } from "./server.ts";

const service = await startService();
console.log(`POST ${service.url}`);
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => void service.close());
}
