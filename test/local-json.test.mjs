import assert from "node:assert/strict";
import test from "node:test";
import {parseLocalJSON} from "../dist/journal.js";
import {checkRegression} from "../dist/web/engine.js";
import {record, rates} from "./fixtures.mjs";

test("check original decimal values in local journals and prices, ignoring quoted text", () => {
  const parse = text => parseLocalJSON(Buffer.from(text));
  const valid = '{"label":"1e-400:20","usage":{"input":1.0},"prices":[1e-6,2.0000010,100e-2,0.00e50]}';
  assert.deepEqual(parse(valid), JSON.parse(valid));
  for (const number of ["1e-400", "-1e-400", "1e999", "9007199254740993", "0.99999999999999999999"]) {
    assert.throws(() => parse('{"usage":{"input":' + number + '}}'));
    assert.throws(() => parse('[{"cached":' + number + '}]'));
  }
});

test("browser policy imports reject rounded limits before deciding the result", async () => {
  const a = [{caseId:"a",record:await record()}], b = [{caseId:"a",record:await record()}];
  const check = value => checkRegression(a,b,rates,'{"version":1.0,"minPairs":1e0,"maxCostBps":' + value + '}');
  assert.equal(check("5.00e2").status, "pass");
  assert.throws(() => check("499.9999999999999999"));
  assert.throws(() => check("1e-400"));
});
