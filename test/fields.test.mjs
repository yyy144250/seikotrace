import assert from "node:assert/strict";
import test from "node:test";
import { fieldSampler } from "../dist/fields.js";

test("only top-level allowlisted names and compact UTF-8 value sizes leave the sampler", () => {
  const sample = fieldSampler({lookup: ["note", "items", "count", "absent", "enabled", "extra"]});
  const items = [{privateKey: "private-value"}, "🍵"];
  const text = JSON.stringify({
    ignored: {absent: "private-data"}, items, note: "你好\n", count: 0, enabled: false, extra: null,
  }, null, 2);
  const sizes = sample("lookup", text);
  assert.deepEqual(sizes, [
    {name: "note", bytes: 10},
    {name: "items", bytes: Buffer.byteLength(JSON.stringify(items))},
    {name: "count", bytes: 1},
    {name: "enabled", bytes: 5},
    {name: "extra", bytes: 4},
  ]);
  assert.doesNotMatch(JSON.stringify(sizes), /private|ignored|absent|你好|🍵/);
  assert.equal(sample("other", text), undefined);
});

test("configuration is opt-in, tool-specific and detached from later mutations", () => {
  const text = '{"a":"123","b":42,"secret":"private"}';
  for (const config of [undefined, {}, {lookup: []}, {lookup: ["missing"]}]) {
    assert.equal(fieldSampler(config)("lookup", text), undefined);
  }
  const config = Object.assign(Object.create(null), {lookup: ["a"], related: ["b"]});
  const sample = fieldSampler(config);
  config.lookup.push("secret");
  config.related = ["secret"];
  sample("lookup", text)[0].name = "modified";
  assert.deepEqual(sample("lookup", text), [{name: "a", bytes: 5}]);
  assert.deepEqual(sample("related", text), [{name: "b", bytes: 2}]);
  assert.equal(sample("toString", text), undefined);
});

test("reject unsafe, inherited, duplicate or excessive configuration before sampling", () => {
  const labels = Array.from({length: 33}, (_, i) => "field" + i);
  const invalid = [
    null, true, [], Object.create({lookup: ["a"]}), {lookup: "a"}, {lookup: ["a", "a"]},
    {lookup: [null]}, {lookup: Array(1)}, {lookup: labels},
    Object.fromEntries(labels.map(name => [name, ["a"]])),
    {get lookup() { throw new Error("private-getter"); }},
  ];
  for (const name of ["__proto__", "constructor", "prototype", "toString", "hasOwnProperty",
    "sk-private", "private label", "a".repeat(65), "", Symbol("private")]) {
    invalid.push({[name]: ["field"]}, {lookup: [name]});
  }
  for (const config of invalid) {
    assert.throws(() => fieldSampler(config), error => error instanceof TypeError && !/private/.test(error.message));
  }
});

test("malformed, non-object, oversized and excessively nested results never interrupt the caller", () => {
  const sample = fieldSampler({lookup: ["a"]});
  const nested = "[".repeat(30000) + "0" + "]".repeat(30000);
  for (const text of [
    undefined, {}, null, "", "{", "null", "false", "42", '"text"', '[{"a":true}]',
    '{"a":' + nested + "}", '{"a":"' + "界".repeat(700000) + '"}',
    '{"a":"' + "x".repeat(2 * 1024 * 1024) + '"}',
  ]) {
    assert.equal(sample("lookup", text), undefined);
  }
  const text = '{"__proto__":{"a":"private"},"constructor":{"a":"private"}}';
  assert.equal(sample("lookup", text), undefined);
  assert.deepEqual(sample("lookup", '{"a":true}'), [{name: "a", bytes: 4}]);
});
