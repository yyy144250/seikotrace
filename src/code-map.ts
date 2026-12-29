import {documentValue,integer,list,objectFields,requireValue} from "./manifest.js";
import {validKey,validName} from "./wire.js";

export type CodeKey = {kind:"step"|"tool"; name:string} | {kind:"field"; name:string; field:string};
export type CodeEntry = CodeKey & {file:string; line:number; symbol:string};
export interface CodeMap {
  version: 1;
  app: string;
  environment: string;
  name: string;
  revision: string;
  traceIds: string[];
  entries: CodeEntry[];
}

export function codeIdentity(entry:CodeKey) {
  return JSON.stringify([entry.kind,entry.name,entry.kind==="field"?entry.field:""]);
}

function key(value:unknown) {
  requireValue(typeof value==="string" && validKey(value));
  return value;
}

function entry(raw:unknown):CodeEntry {
  const row=objectFields(raw,["kind","name","file","line","symbol"],["field"]);
  const {kind,file,symbol}=row;
  const name=key(row.name);
  requireValue(kind==="step" || kind==="tool" || kind==="field");
  requireValue((kind==="field")===Object.hasOwn(row,"field"));
  const unsafe=/(?:^|[^a-z0-9])sk-|[0-9a-f]{64}|\.\.|\.$/i;
  requireValue(typeof file==="string" && file.length<=240 && !unsafe.test(file) &&
    file.split("/").every(s=>/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}$/.test(s) && !s.endsWith(".")) &&
    /\.(ts|tsx|js|mjs|cjs|jsx|py|go|rs|java|kt|rb|php|cs|swift|scala)$/.test(file));
  requireValue(typeof symbol==="string" && /^[A-Za-z_][A-Za-z0-9_.]{0,95}$/.test(symbol) && !unsafe.test(symbol));
  const point={name,file,symbol,line:integer(row.line,1,10000000)};
  return kind==="field" ? {...point,kind,field:key(row.field)} : {...point,kind};
}

/** Opt-in build metadata kept separate from v1 traces. No source files are read. */
export function parseCodeMap(input:unknown):CodeMap {
  const row=objectFields(documentValue(input),["version","app","environment","name","revision","traceIds","entries"]);
  const {name,revision}=row;
  requireValue(row.version===1 && typeof name==="string" && validName(name));
  requireValue(typeof revision==="string" && (revision==="workspace" ||
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(revision)));
  const traceIds=list(row.traceIds,10000).map(value=>{
    requireValue(typeof value==="string" && /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value));
    return value;
  });
  const entries=list(row.entries,512).map(entry);
  requireValue(new Set(traceIds).size===traceIds.length && new Set(entries.map(codeIdentity)).size===entries.length);
  return {version:1,app:key(row.app),environment:key(row.environment),name,revision,traceIds,entries};
}
