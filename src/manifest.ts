import {parseUniqueJSON} from "./json.js";

// JSON documents and SDK objects must follow the same closed schema. Read only
// own data properties so a getter cannot swap a checked path or rule mid-read.
export function requireValue(ok: unknown): asserts ok {
  if (!ok) throw new TypeError("Invalid SeikoTrace manifest");
}

export function documentValue(input: unknown): unknown {
  if (typeof input !== "string") return input;
  requireValue(input.length<=1048576 && new TextEncoder().encode(input).length<=1048576);
  try { return parseUniqueJSON(input); }
  catch { throw new TypeError("Invalid SeikoTrace manifest"); }
}

function own(input: object, key: string) {
  const field=Object.getOwnPropertyDescriptor(input,key);
  requireValue(field?.enumerable && "value" in field);
  return field.value as unknown;
}

export function objectFields(value: unknown, required: string[], optional: string[]=[]): Record<string,unknown> {
  requireValue(value && typeof value==="object" && !Array.isArray(value) &&
    [null,Object.prototype].includes(Object.getPrototypeOf(value)));
  const row=Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    requireValue(typeof key==="string" && (required.includes(key) || optional.includes(key)));
    row[key]=own(value,key);
  }
  requireValue(required.every(k=>Object.hasOwn(row,k)));
  return row;
}

export function list(value: unknown, max: number) {
  requireValue(Array.isArray(value) && value.length>0 && value.length<=max &&
    Reflect.ownKeys(value).length===value.length+1);
  return Array.from({length:value.length},(_,i)=>own(value,String(i)));
}

export function integer(value: unknown, min:number, max:number) {
  requireValue(typeof value==="number" && Number.isSafeInteger(value) && value>=min && value<=max);
  return value;
}
