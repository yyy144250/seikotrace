import {diagnoseCost} from "./engine.js";
import {codePanel} from "./locations.js";
import {diagnosisPanel} from "./diagnosis.js";
import {html,number} from "./ui.js";

// Explicit UTC avoids ambiguous local times across daylight-saving changes.
// Text inputs retain all three fractional digits, including in mobile browsers.
function utc(ms) {
  const time=new Date(ms);
  return Number.isFinite(time.getTime())?time.toISOString().slice(0,-1).replace("T"," "):"";
}
function parse(value) {
  const ms=Date.parse(value.replace(" ","T")+"Z");
  return ms>=0 && utc(ms)===value?ms:NaN;
}

export function readSplit(root) {
  return Object.fromEntries([...root.querySelectorAll("[data-split]")].map(el=>[el.dataset.split,el.value]));
}

export function splitPeriods(records,chosen,rates) {
  // Snapshot groups are in descending order. Never separate runs tied at the boundary.
  const first=records.at(-1).run.startedAt, last=records[0].run.startedAt;
  const median=records[Math.floor((records.length-1)/2)].run.startedAt;
  const fields=chosen ?? {from:utc(first),cut:utc(median===first?first+1:median),until:utc(last+1)};
  const from=parse(fields.from),cut=parse(fields.cut),until=parse(fields.until);
  const before=[],after=[];
  let issue="";
  if (first===last) issue="当前范围只有一个开始时间，请扩大范围后再分段。";
  else if (![from,cut,until].every(Number.isFinite)) issue="请按 YYYY-MM-DD HH:mm:ss.SSS 输入有效的 UTC 时间。";
  else if (!(from<cut && cut<until)) issue="分界必须晚于起点、早于终点。";
  else {
    for (const r of records) {
      const time=r.run.startedAt;
      if (time>=from && time<until) (time<cut?before:after).push(r);
    }
    if (!before.length || !after.length) issue="两段都需要运行记录，请调整分界或扩大范围。";
  }
  const input=(key,label)=>html`<label>${label}<input class="mono" data-split="${key}" autocomplete="off"
    spellcheck="false" value="${fields[key]}" placeholder="YYYY-MM-DD HH:mm:ss.SSS"></label>`;
  const controls=html`<p class="caption">只分析当前范围内的运行。按开始时间分组，分界时刻计入后段。默认分界参考时间中位数，时间先后不能证明因果关系。</p>
    <div class="split-fields">${input("from","起点 · UTC（含）")}${input("cut","分界 · UTC")}${input("until","终点 · UTC（不含）")}</div>`;
  const preview=html`<button id="diagnose" class="primary" ${issue?"disabled":""}>分析费用变化</button>
    ${issue?html`<small class="split-error">${issue}</small>`:html`<small>前段 ${number(before.length)} 次 · 后段 ${number(after.length)} 次 · 未纳入 ${number(records.length-before.length-after.length)} 次</small>
    ${before.length<10 || after.length<10?html`<small>每段至少需要 10 次运行才能拆解费用变化。</small>`:""}`}`;
  let result="",code;
  if (fields.confirmed && !issue) {
    try {
      const report=diagnoseCost(before,after,rates);
      code=codePanel(after,fields.code,"后段");
      result=diagnosisPanel(report,code.point);
    }
    catch (error) {
      if (!(error instanceof RangeError)) throw error;
      result=html`<p class="notice">当前统计范围过大，请缩短分析时段。</p>`;
    }
  }
  return {controls,preview,result,locations:code?.panel};
}
