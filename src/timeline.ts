import type { Flow } from "./flow.js";

export interface ContextTurn {
  requestIndex: number;
  httpStatus: number;
  /** Bytes of matched tool content only, before HTTP serialization. */
  matchedBytes: number;
  firstSeenBytes: number;
  carriedBytes: number;
  duplicateBytes: number;
  unknown: number;
  tools: {toolId: string; name: string; copies: number}[];
}

/** Observed HTTP attempts in dispatch order, including HTTP errors and retries.
 * An absent request isn't evidence of an empty prompt. Never join callbacks by position.
 */
export function contextTimeline(flow: Flow): ContextTurn[] {
  const sources = new Map(flow.sources.map(s => [s.toolId, s]));
  const seen = new Set<string>();
  const timeline: ContextTurn[] = [];
  const sent = flow.events.filter(e => e.stage === "sent" && e.httpStatus && e.requestIndex)
    .sort((a,b) => a.requestIndex! - b.requestIndex!);
  for (const event of sent) {
    const tools = new Map<string, ContextTurn["tools"][number]>();
    let unknown = event.unknown, firstSeenBytes = 0, carriedBytes = 0, duplicateBytes = 0;
    for (const id of event.toolIds) {
      const source = sources.get(id);
      if (!source) { unknown++; continue; }
      const prior = tools.get(id);
      if (prior) {
        prior.copies++;
        duplicateBytes += source.bytes;
      } else {
        tools.set(id, {toolId:id, name:source.name, copies:1});
        if (seen.has(id)) carriedBytes += source.bytes;
        else firstSeenBytes += source.bytes;
        seen.add(id);
      }
    }
    timeline.push({requestIndex:event.requestIndex!, httpStatus:event.httpStatus!,
      matchedBytes:firstSeenBytes + carriedBytes + duplicateBytes,
      firstSeenBytes, carriedBytes, duplicateBytes, unknown, tools:[...tools.values()]});
  }
  return timeline;
}
