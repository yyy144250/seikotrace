import {parseCodeMap,codeIdentity,type CodeEntry,type CodeKey} from "./code-map.js";
import {parseContextRecord,type ContextRecord} from "./context-record.js";
import {validKey} from "./wire.js";
import {list,requireValue} from "./manifest.js";

export interface CodeLocations {
  revision:string;
  locations:(CodeEntry & {runs:number})[];
  missing:CodeKey[];
}

/** Match only labels observed in these exact runs. No name-based stage/field fallback. */
export function locateCode(records:readonly ContextRecord[],codeMap:unknown):CodeLocations {
  const map=parseCodeMap(codeMap);
  const ids=new Set(map.traceIds);
  const requests=new Set<string>();
  const entries=new Map(map.entries.map(entry=>[codeIdentity(entry),entry]));
  const observations=new Map<string,{key:CodeKey; runs:number}>();
  for (const raw of list(records,10000)) {
    const {run,flow}=parseContextRecord(raw);
    requireValue(run.app===map.app && run.environment===map.environment &&
      run.name===map.name && ids.delete(run.traceId));
    const seen=new Set<string>();
    const observe=(key:CodeKey)=>{
      const id=codeIdentity(key);
      if (seen.has(id)) return;
      seen.add(id);
      const item=observations.get(id);
      if (item) item.runs++;
      else observations.set(id,{key,runs:1});
    };
    for (const span of run.spans) {
      if (span.requestId) {
        requireValue(!requests.has(span.requestId));
        requests.add(span.requestId);
      }
      if (span.kind!=="model" && validKey(span.name)) observe({kind:span.kind,name:span.name});
    }
    for (const source of flow.sources) {
      for (const field of source.fields??[]) observe({kind:"field",name:source.name,field:field.name});
    }
  }
  const result:CodeLocations={revision:map.revision,locations:[],missing:[]};
  for (const id of [...observations.keys()].sort()) {
    const entry=entries.get(id);
    const {key,runs}=observations.get(id)!;
    if (entry) result.locations.push({...entry,runs});
    else result.missing.push(key);
  }
  return result;
}
