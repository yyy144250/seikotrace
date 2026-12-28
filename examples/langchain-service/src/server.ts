import { diagnosisRequest } from "./bundle.ts";
import { diagnose } from "./diagnose.ts";
import { listen, send } from "./http.ts";

export function startService() {
  return listen("/diagnose", 1024, async (body, res) => {
    const input = diagnosisRequest.safeParse(body);
    if (!input.success) return send(res, 400, { error: "invalid_request" });
    const result = await diagnose(input.data);
    send(res, result.outcome.status === "diagnosed" ? 200 : 422, result);
  });
}
