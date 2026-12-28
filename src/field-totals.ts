import type { Source } from "./flow.js";

export interface FieldContext {
  name: string;
  /** Distinct runs and tool outputs in which this field was actually sampled. */
  runs: number;
  /** Runs with both this field sampled and complete outbound evidence. */
  eligibleRuns: number;
  outputs: number;
  compactBytes: number;
  sentCompactBytes: number;
  reviewCompactBytes: number;
}

type Fields = Map<string,Map<string,FieldContext>>;

function addValue(total: number, amount: number) {
  const n = total + amount;
  if (!Number.isSafeInteger(n)) throw new RangeError("Field totals too large");
  return n;
}

// Keep compact values separate from original UTF-8 lengths. Normalizing JSON
// can even make a number larger, so these are never shares of the wire bytes.
export class FieldTotals {
  private readonly data: Fields = new Map();
  private size = 0;

  add(sources: readonly Source[], complete: boolean) {
    const changed: Fields = new Map();
    let added = 0;
    for (const s of sources) {
      if (!s.fields) continue;
      const fields = changed.get(s.name) ?? new Map<string, FieldContext>();
      changed.set(s.name,fields);
      for (const f of s.fields) {
        let row = fields.get(f.name);
        if (!row) {
          const prior = this.data.get(s.name)?.get(f.name);
          row = prior ? {...prior} : {name:f.name,runs:0,eligibleRuns:0,outputs:0,compactBytes:0,sentCompactBytes:0,reviewCompactBytes:0};
          if (!prior) added++;
          row.runs++;
          if (complete) row.eligibleRuns++;
          fields.set(f.name,row);
        }
        row.outputs++;
        row.compactBytes = addValue(row.compactBytes,f.bytes);
        row.sentCompactBytes = addValue(row.sentCompactBytes,f.bytes * s.sentCopies);
        if (complete && s.sentCopies > 1)
          row.reviewCompactBytes = addValue(row.reviewCompactBytes,f.bytes * (s.sentCopies - 1));
      }
    }
    if (this.size + added > 16384) throw new RangeError("Too many distinct fields");
    for (const [name, rows] of changed) {
      const target = this.data.get(name) ?? new Map<string,FieldContext>();
      for (const [key,row] of rows) target.set(key,row);
      this.data.set(name,target);
    }
    this.size += added;
  }

  list(tool: string) {
    return Array.from(this.data.get(tool)?.values() ?? [], row=>({...row})).sort((a,b)=>
      b.reviewCompactBytes - a.reviewCompactBytes || b.sentCompactBytes - a.sentCompactBytes ||
      (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }
}
