import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sourceEntries } from "../src/code-map.ts";

const bundle = readFileSync(new URL("../src/bundle.ts", import.meta.url), "utf8");
const agent = readFileSync(new URL("../src/agent.ts", import.meta.url), "utf8");
const entries = (text: string) => sourceEntries({ "src/bundle.ts": text, "src/agent.ts": agent });

test("source markers track inserted lines and distinguish a field from its tool", () => {
  const moved = entries("\r\n" + bundle);
  for (const [i, entry] of entries(bundle).entries()) {
    assert.equal(moved[i].line, entry.line + Number(entry.file === "src/bundle.ts"));
    const source = entry.file === "src/bundle.ts" ? bundle : agent;
    const code = source.split("\n")[entry.line - 1].split("//")[0];
    if (entry.kind === "field") assert.match(code, /modules: selectModules/);
    else assert.ok(code.includes(entry.symbol.split(".")[1]));
  }
});

test("source markers must be present and unique", () => {
  const marker = "// @seikotrace field:read_bundle.modules";
  assert.throws(() => entries(bundle.replace(marker, "")), /Missing/);
  assert.throws(() => entries(bundle + "other(); " + marker), /duplicate/);
});
