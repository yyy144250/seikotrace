import {test} from "node:test";
import assert from "node:assert/strict";
import {JSDOM} from "jsdom";
import {diagnosisPanel} from "../dist/web/diagnosis.js";
import {diagnoseCost} from "../dist/index.js";
import {rates,record} from "./fixtures.mjs";

async function group(input, text) {
  return Promise.all(Array.from({length:10},()=>record({input,text})));
}
const view=report=>JSDOM.fragment(String(diagnosisPanel(report)));

test("present recurring evidence separately from monetary attribution and keep scope labels inert",async()=>{
  const old=await group(10,"a"), current=await group(30,"b".repeat(2048));
  const diagnosis=diagnoseCost(old,current,rates);
  diagnosis.stages[0].name="<img src=x>";
  const page=view(diagnosis);
  assert.equal(page.querySelector("img"),null);
  assert.equal(page.querySelectorAll(".lens").length,3);
  assert.match(page.querySelector(".recommend").textContent,/read.*编号/s);
  assert.match(page.textContent,/不能跨列相加/);
  const fewer=view(diagnoseCost(current,old,rates));
  assert.equal(fewer.querySelector(".recommend"),null);
  assert.match(fewer.textContent,/−\$/);
  const gap=view(diagnoseCost(old,current));
  assert.equal(gap.querySelector(".drivers"),null);
  assert.match(gap.textContent,/补齐价格表/);
  assert.doesNotMatch(gap.textContent,/\$0/);
});
