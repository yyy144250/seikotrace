import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {test} from "node:test";
import {analyzeSpend} from "../dist/index.js";

const fixture = new URL("../contracts/spend-v1.json", import.meta.url);
const {scope, query, examples} = JSON.parse(readFileSync(fixture, "utf8"));
for (const {name, buckets, expected} of examples) {
  test("shared spend contract: " + name, () => {
    assert.deepEqual(analyzeSpend({scope, buckets}, query), expected);
  });
}
