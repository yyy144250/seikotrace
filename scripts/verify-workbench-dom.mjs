// Run from the checkout after verify-workbench.sh. The examples define the
// case order in their journals, independently of the UI's timestamp sort.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {JSDOM} from "jsdom";
import {start} from "../dist/web/app.js";
import {compareContext} from "../dist/web/engine.js";

const read = name => readFileSync("artifacts/workbench/" + name, "utf8");
const rates = JSON.parse(read("demo-rates.json"));
const pair = record => [{caseId:"same-example", record}];
const apps = ["bundle-agent", "langchain-agent", "langgraph-agent"];
const batches = apps.map(app => read(app + ".jsonl").trim().split("\n").map(line => JSON.parse(line)));
const {window} = new JSDOM(readFileSync("dist/web/index.html", "utf8"));
const root = window.document.querySelector("#root");
function find(selector) {
  const el = root.querySelector(selector);
  assert(el, "Missing element " + selector);
  return el;
}
function change(selector, value) {
  const el = find(selector);
  el.value = value;
  assert.equal(el.value, value, selector);
  el.dispatchEvent(new window.Event(selector === "#query" ? "input" : "change", {bubbles:true}));
}
function page(name) {
  find("nav [data-page=" + name + "]").click();
  assert.equal(find("nav [aria-current=page]").dataset.page, name);
  assert.equal(root.querySelector("[role=alert]"), null);
}

try {
  await start(root, () => ({version:1, records:batches.flat(), rates, demo:true})).ready;
  assert.equal(find("#scope").options.length, 3);
  for (const [i, records] of batches.entries()) {
    // TS: first transitive dependency in each mode. Python: one case per mode.
    const [base, optimized, clipped] = (i ? [0, 1, 2] : [1, 10, 18]).map(n => records[n]);
    const {run, flow} = base;
    const tool = flow.sources[0];
    page("overview");
    change("#scope", [apps[i], run.environment, run.name].join(" · "));
    assert(find(".scope").textContent.startsWith(apps[i]));
    assert.equal(root.querySelectorAll(".column").length, records.length);
    assert(find(".hot").textContent.includes(tool.name));

    page("runs");
    assert.equal(find("#query").value, "");
    change("#query", run.traceId);
    assert.equal(root.querySelectorAll("tbody tr").length, 1);
    find("tbody button[data-run]").click();
    assert.equal(find(".heading code").textContent, run.traceId);
    assert.equal(root.querySelectorAll(".span").length, run.spans.length);
    assert.equal(root.querySelectorAll(".turn").length, flow.transport.returned);
    find("#back").click();
    assert.equal(find("#query").value, run.traceId);

    page("context");
    assert.equal(find("#tool").value, tool.name);
    assert.equal(find("tbody code").textContent, tool.fields[0].name);
    change("#tool", flow.sources[1].name);
    assert.equal(find("h2.mono").textContent, flow.sources[1].name);

    page("cost");
    assert(find("main").textContent.includes(run.spans.find(s => s.kind === "model").model));
    assert.match(find("main").textContent, /\$\d/);
    find("[data-dimension=time]").click();
    assert.match(find(".history").textContent, /模型调用/);
    find("[data-dimension=models]").click();

    page("compare");
    assert.equal(root.querySelector("[data-verdict]"), null);
    change("#before", run.traceId);
    for (const after of [optimized, clipped]) {
      const {verdict} = compareContext(pair(base), pair(after), rates);
      assert.equal(verdict, after === optimized ? "observed" : "regression");
      change("#after", after.run.traceId);
      assert.equal(root.querySelector("[data-verdict]"), null);
      find("button#confirm").click();
      assert.equal(find("[data-verdict]").dataset.verdict, verdict);
    }
    console.log(apps[i] + " · overview, search, detail, context, cost, confirmed comparisons OK");
    console.log("  baseline / optimized / clipped:", [base, optimized, clipped].map(r=>r.run.traceId.slice(0,10)).join(" / "));
  }
} finally {
  window.close();
}
