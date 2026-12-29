import {pairCases} from "./engine.js";
import {detailRange, snapshot, report, windowed, windows} from "./model.js";
import {bucketSnapshot, rollup, smallerRanges, loadDiagnosis} from "./rollup.js";
import {trends, narrow} from "./trends.js";
import {overview} from "./overview.js";
import {runs} from "./runs.js";
import {detail} from "./detail.js";
import {contextPage} from "./context.js";
import {cost} from "./cost.js";
import {readSplit,splitPeriods} from "./cost-split.js";
import {compare} from "./compare.js";
import {html, icon, options, timestamp, empty} from "./ui.js";

const pages = {
  overview:["运行概览",overview], runs:["运行记录",runs],
  context:["上下文",contextPage], cost:["费用分析",cost],
  compare:["前后对比",compare],
};
const trendPage=["运行趋势",trends];
const selection=()=>({before:"",after:"",confirmed:false});
const defaults=()=>({status:"",order:"time",query:"",index:0,detail:null,tool:"",
  ...selection(),multiple:false,pairs:[],candidate:"optimized",goal:"cost",split:null});
const errors = {
  auth:"请从终端重新复制含 # 后半段的完整本机链接。",
  duplicate:"运行编号或请求编号重复。检查是否同时指定了原日志和副本。",
  journal:"请检查日志是否存在、权限是否为 600、格式是否为完整的 v1 JSONL。",
  limit:"日志过大，请按应用或时间拆分后再打开。",
  rates:"请检查价格表的字段、单价和重复的供应商与模型。",
  network:"未能连接本机服务。确认终端中的工作台仍在运行。",
  format:"无法校验这份数据，请核对日志版本和内容。",
  source:"应用数据读取失败，请检查查询权限、时间范围和返回的记录格式。",
  overflow:"当前窗口的汇总值过大，无法准确显示。请缩短查询时间。",
  capacity:"查询超过 10,000 次运行或 32 MiB。请缩短时间，或在数据源中缩小范围。",
};
const logo = html`<div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true">
  <rect width="32" height="32" rx="9" fill="#087e70"/>
  <path stroke="white" stroke-width="3" stroke-linecap="round" d="M8 10h10m-6 6h12M8 22h10"/>
  <circle fill="#a2f6d7" cx="24" cy="10" r="2"/></svg>SeikoTrace</div>`;

export function start(root, read) {
  const doc=root.ownerDocument, win=doc.defaultView;
  let timer=null;
  const state={page:"overview",scope:null,days:0,series:"tokens",trend:"runs",dimension:"models",...defaults()};
  let db, updated, error="", busy=false, sourceWindow;
  // Keep the original summary and its timestamp while inspecting a fixed interval.
  let diagnosis, summary, summaryUpdated, interval, origin, retries=[];
  const inspecting=()=>diagnosis || interval || retries.length || state.detail || state.page==="compare" ||
    state.page==="cost" && state.dimension==="split";
  const paused=()=>inspecting() || doc.hidden || doc.activeElement?.matches("input,select,summary,[data-bucket]") ||
    root.querySelector("details[open]") || win.getSelection()?.type==="Range";
  function body(page,rows,range) {
    if (!rows.length && interval) return empty("该时段没有可用明细","明细按需重新读取，可能与先前的汇总不同。请返回趋势后刷新。");
    if (!rows.length) return empty("当前范围没有运行",sourceWindow?"可换一个应用或扩大查询时间范围。":"试试选择全部时间。");
    try {
      const data=report(rows,db.rates,{
        cost:page===overview || page===cost,
        context:page===overview || page===contextPage,
      });
      return page(data,state,db.rates,range);
    } catch(e) {
      if (e instanceof RangeError) return empty("当前统计范围过大","缩短时间范围或拆分日志后重试。仍可切换到运行记录查看单次详情。");
      throw e;
    }
  }
  function range() {
    if (interval) return html`<button class="btn" data-page="trends" ${busy?"disabled":""}>${icon("back")}返回趋势</button>`;
    if (sourceWindow) return html`<div class="segment range" aria-label="查询应用数据">
      ${[["1h","1 小时"],["24h","24 小时"],["7d","7 天"],["30d","30 天"]].map(([w,label])=>
        html`<button data-window="${w}" aria-pressed="${w===sourceWindow}" ${busy?"disabled":""}>${label}</button>`)}</div>`;
    return html`<div class="segment range">${[[0,"全部"],[1,"24 小时"],[7,"7 天"],[30,"30 天"]].map(([d,label])=>
      html`<button data-days="${d}" aria-pressed="${d===state.days}">${label}</button>`)}</div>`;
  }
  const selectedRows=now=>windowed(db?.groups.get(state.scope) || [],state.days,now);
  function content() {
    if(!db && !sourceWindow) return error ? "" : empty("正在读取运行日志","在本机校验数据…");
    if (!sourceWindow && !db.count) return empty("还没有运行记录","请确认 SDK 已将运行写入指定的 JSONL 文件，完成一次任务后刷新。");
    const [title,page]=state.page==="trends"?trendPage:pages[state.page];
    const now=Date.now();
    const rows=selectedRows(now);
    if (state.detail && db) return detail(rows.find(r=>r.run.traceId===state.detail),db.rates,title);
    const [app,env,operation]=(state.scope||"").split(" · ");
    const source=db?.source || summary?.source;
    const kind=interval?"固定时段明细":summary?"服务端汇总":"应用数据";
    return html`<div class="heading between"><div><h1>${title}</h1>
      ${app?html`<div class="caption scope">${app} <span>/</span> ${env} <span>/</span> ${operation}</div>`:""}
      ${source?html`<div class="caption">${kind} · 按开始时间 · ${timestamp(source.from)} 至 ${timestamp(source.until)}</div>`:""}
      ${interval?html`<div class="caption">明细已重新查询，补录数据或价格变动可能影响结果。</div>`:""}
      </div>${range()}</div>
      ${summary && !db?trends(summary,state.trend,busy,diagnosis):db?body(page,rows,source || (state.days?{from:now-state.days*86400000,until:now}:null)):""}`;
  }
  function draw() {
    if (!state.confirmed) state.checks=undefined;
    // A pending policy/map belongs only to the original, unedited pairing.
    if (!state.pairs.length || !state.multiple || state.before || state.after || state.page!=="compare") state.pendingChecks=undefined;
    let view;
    try { view=content(); } catch { error="format"; view=""; }
    const nav=summary?(interval?{trends:trendPage,...pages}:{}):pages;
    const label=interval?"时段明细":summary?"服务端汇总":sourceWindow?"应用数据":"本机日志";
    root.innerHTML=html`<header><div class="wrap toolbar">
      ${logo}
      ${!summary && db?.count ? html`<div class="pick"><select aria-label="应用、环境与操作" id="scope">
        ${options([...db.groups.keys()].map(key=>[key,key]),state.scope)}
      </select>${icon("down")}</div>` : ""}
      <div class="spacer"></div>
      ${(summary || db)?.demo?html`<span class="demo">模拟计量</span>`:""}
      <span class="source" role="status">${busy?"读取中":error?"读取异常":label}${updated?" · "+timestamp(updated,false):""}</span>
      <button class="autorefresh" id="auto" aria-pressed="${timer!==null}" title="每 15 秒刷新，查看固定时段、详情、对比、分段归因或编辑时暂停">
        ${timer===null?"自动刷新":inspecting()?"已暂停":"每 15 秒"}</button>
      <button class="square" id="refresh" title="刷新数据" aria-label="刷新数据" ${busy?"disabled":""}>${icon("refresh")}</button>
    </div>
    <nav class="wrap" aria-label="工作台">${Object.entries(nav).map(([key,[name]])=>html`<button data-page="${key}" ${key==="trends" && busy?"disabled":""} aria-current="${key===state.page?"page":"false"}">${icon(key)}${name}</button>`)}</nav></header>
    <main class="wrap" aria-busy="${busy}">${error?html`<div role="alert" tabindex="-1">
      ${updated?"当前仍显示上次读取的数据。":""}${errors[error] || errors.format}
      ${retries.length?narrow(retries,busy):""}
    </div>`:""}${view}</main>`;
  }
  function accept(data,requested) {
    if (detailRange(requested)) {
      const next=bucketSnapshot(data,requested,summary);
      if (requested!==interval) {
        Object.assign(state,defaults(),{page:origin?.page??"runs"});
        if (state.page==="cost") state.dimension="models";
      }
      interval=requested;
      db=next;
    } else if (summary || (!db && data?.version===2)) {
      const next=rollup(data,requested);
      if (summary && (summary.scope!==next.scope || summary.demo!==next.demo)) throw Error("source");
      diagnosis=undefined;
      summary=next;
      sourceWindow=next.source.window;
      Object.assign(state,{page:"trends",scope:next.scope});
    } else {
      const next=snapshot(data,requested);
      if (next.source && state.scope && !next.groups.has(state.scope)) next.groups.set(state.scope,[]);
      if (requested!==sourceWindow) Object.assign(state,selection(),{index:0});
      db=next;
      sourceWindow=next.source?.window;
      if (!db.groups.has(state.scope)) Object.assign(state,defaults(),{scope:db.groups.keys().next().value});
    }
    // A refreshed trace ID can now identify different measurements.
    if (state.multiple) Object.assign(state,selection());
    state.pairs=[];
    state.split=null;
    state.confirmed=false;
    updated=Date.now();
    if (summary && !interval) summaryUpdated=updated;
    error="";
    retries=[];
  }
  async function toggleDiagnosis() {
    if (busy) return;
    if (diagnosis) {
      diagnosis=undefined;
      draw();
      root.querySelector("#drivers")?.focus();
      return;
    }
    busy=true;
    draw();
    try {
      diagnosis=await loadDiagnosis(read,summary);
    } catch(e) {
      const message=e.message==="stale"?"明细与汇总或两段价格表不一致。请刷新趋势后重新分析。":
        e.message==="limit"?errors.capacity:e instanceof RangeError?errors.overflow:
        Object.hasOwn(errors,e.message)?errors[e.message]:errors.source;
      diagnosis={error:message};
    } finally {
      busy=false;
      draw();
      root.querySelector("#cost-diagnosis")?.focus();
    }
  }
  async function refresh(auto=false,requested=interval || sourceWindow) {
    if (busy || auto && paused()) return;
    const opening=detailRange(requested) && requested!==interval;
    if (summary && !detailRange(requested)) diagnosis=undefined;
    busy=true;
    if (!auto && (!db || opening || requested!==sourceWindow && !interval)) draw();
    else root.querySelector("#refresh").disabled=true;
    let received=false;
    try {
      const data=await read(requested);
      if (auto && (timer===null || paused())) return;
      received=true;
      accept(data,requested);
    } catch(e) {
      if (auto && (timer===null || paused())) return;
      error=Object.hasOwn(errors,e?.message)?e.message:received?"format":"network";
      if (!db && !summary && Object.hasOwn(windows,e?.window)) sourceWindow=e.window;
      if (sourceWindow && error==="limit") error="capacity";
      retries=error==="capacity" && detailRange(requested)?smallerRanges(requested):[];
    } finally {
      busy=false;
      // A control changed while an automatic read was in flight. Unlock its redrawn controls
      // even when the result was deliberately discarded.
      if (auto && root.querySelector("main[aria-busy=true]")) draw();
      root.querySelector("#refresh").disabled=false;
    }
    const active=doc.activeElement;
    draw();
    if (opening || retries.length) {
      if (win.scrollY) win.scrollTo(0,0);
      root.querySelector(retries.length?"#slice":error?"[role=alert]":"nav [aria-current=page]")?.focus();
    } else if (active?.id) {
      const field=doc.getElementById(active.id);
      field?.focus({preventScroll:true});
      if (field?.type==="search") field.setSelectionRange(active.selectionStart,active.selectionEnd);
    }
  }
  const validSize=file=>file.size>0 && file.size<=1048576;
  function readManifest(file) {
    return file.arrayBuffer().then(raw=>new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(raw));
  }
  async function importLocal(control,target,key,result) {
    const file=control.files?.[0];
    if (!file || control.disabled) return;
    // Withdraw a previous result immediately, even if the replacement fails.
    if (target[key]!==undefined) {
      delete target[key];
      draw();
      control=root.querySelector("#"+control.id);
      if (!control) return;
    }
    // Both file reads redraw this view. Only allow one active selection at a time.
    for (const input of root.querySelectorAll("#code-file,#policy-file")) input.disabled=true;
    root.querySelector("#"+key+"-hint").textContent="正在本机核对…";
    let text="";
    try { if (validSize(file)) text=await readManifest(file); }
    catch { /* Empty text shows a generic import error. */ }
    if (!root.contains(control)) return;
    target[key]=text;
    draw();
    (root.querySelector(result) || root.querySelector("#"+control.id))?.focus();
  }
  function documentKind(text) {
    if (text.trimStart().startsWith("[")) return "cases";
    // Inspect only the shape. The strict engines always receive the original text,
    // including duplicate keys, escapes and full decimal precision.
    const row=JSON.parse(text);
    if (!row || typeof row!=="object") return;
    const policy=Object.hasOwn(row,"minPairs") && Object.hasOwn(row,"maxCostBps");
    const code=Object.hasOwn(row,"traceIds") && Object.hasOwn(row,"entries");
    if (policy!==code) return policy?"policy":"code";
  }
  async function importPairs(control) {
    const files=Array.from(control.files || []);
    if (!files.length || control.disabled) return;
    const hint=root.querySelector("#manifest-hint");
    control.disabled=true;
    hint.textContent="正在本机核对配对清单…";
    function reject(message) {
      if (!root.contains(control)) return;
      control.disabled=false;
      control.value="";
      hint.textContent="导入失败。"+message;
    }
    if (files.length>3) return reject("最多选择 3 个文件。");
    if (!files.every(validSize)) return reject("每个文件须非空且不超过 1 MiB。");
    let message="请检查文件是否可读、是否为有效的 JSON。";
    try {
      const texts=await Promise.all(files.map(readManifest));
      // A navigation, refresh or manual pick invalidates the entire selection.
      if (!root.contains(control)) return;
      const documents={};
      for (const text of texts) {
        const kind=documentKind(text);
        if (!kind || Object.hasOwn(documents,kind))
          return reject("文件类型重复或无法识别。案例清单、策略和代码清单各限一份。");
        documents[kind]=text;
      }
      const {cases,...checks}=documents;
      if (!cases) return reject("请选择一份案例清单，可附带策略和代码清单。");
      message="请检查清单格式、重复编号及运行范围，最多 500 对。"+
        (state.candidate==="clipped"?"需有 clipped 案例，并载入清单引用的全部运行。":"");
      const {before,after}=pairCases(selectedRows(Date.now()),cases,state.candidate);
      state.pairs=before.map(({caseId,record},i)=>({
        caseId,before:record.run.traceId,after:after[i].record.run.traceId
      }));
      state.pendingChecks=checks;
      state.confirmed=false;
      draw();
      root.querySelector("#verify")?.focus();
    } catch { reject(message); }
  }
  root.addEventListener("change",e=>{
    if (e.target.id==="code-file") return importLocal(e.target,state.page==="cost"?state.split:state.checks,"code","#locations");
    if (e.target.id==="policy-file") return importLocal(e.target,state.checks,"policy","#gate");
    if (e.target.id==="case-file") return importPairs(e.target);
    const {id,value}=e.target;
    if (id==="scope") Object.assign(state,defaults(),{scope:value});
    else if(id==="tool" || id==="candidate") state[id]=value;
    else if(id==="before" || id==="after") {state[id]=value;state.confirmed=false;}
    else if(id==="status" || id==="order") {state[id]=value;state.index=0;}
    else return;
    draw();
    root.querySelector("#"+id)?.focus({preventScroll:true});
  });
  function search(e) {
    if (e.target.id!=="query" || e.isComposing) return;
    const {value,selectionStart,selectionEnd}=e.target;
    Object.assign(state,{query:value,index:0});
    draw();
    const el=root.querySelector("#query");
    el?.focus({preventScroll:true});
    el?.setSelectionRange(selectionStart,selectionEnd);
  }
  root.addEventListener("input",e=>{
    if (!e.target.dataset.split) return;
    state.split=readSplit(root);
    root.querySelector("#split-result")?.remove();
    root.querySelector("#code-panel")?.remove();
    const records=selectedRows(Date.now());
    if (!records.length) return draw();
    // Keep the edited input and its caret while counting the two time ranges.
    root.querySelector("#split-preview").innerHTML=splitPeriods(records,state.split,db.rates).preview;
  });
  root.addEventListener("input",search);
  root.addEventListener("compositionend",search);
  let prior, scroll=0;
  function back() {
    state.detail=null;
    draw();
    if(scroll) win.scrollTo(0,scroll);
    root.querySelector(prior)?.focus({preventScroll:true});
  }
  root.addEventListener("keydown",e=>{
    if (e.key==="Escape" && state.detail) back();
  });
  root.addEventListener("click",e=>{
    const el=e.target.closest("button") || e.target.closest("tr[data-run]");
    if(!el || el.disabled) return;
    if(el.id==="drivers") return toggleDiagnosis();
    // Preserve the local authorization fragment when jumping to the policy result.
    if(el.id==="gate-jump") {
      const result=root.querySelector("#gate");
      return result?result.focus():root.querySelector("#policy-file").click();
    }
    if(el.id==="refresh") return refresh();
    if(el.dataset.window) return refresh(false,el.dataset.window);
    if (el.dataset.bucket && !busy) {
      const {from,until}=summary.periods[el.dataset.bucket];
      origin={id:el.id,scroll:win.scrollY,page:el.id==="cost-evidence"?"cost":"runs"};
      return refresh(false,{from,until});
    }
    if (el.id==="retry") return refresh(false,retries[root.querySelector("#slice").value]);
    if (el.id==="dismiss" || el.dataset.page==="trends") {
      if (busy) return;
      if (el.dataset.page==="trends") {
        interval=db=undefined;
        updated=summaryUpdated;
        Object.assign(state,defaults(),{page:"trends"});
      }
      retries=[];
      error="";
      draw();
      if (!interval && origin) {
        if (origin.scroll || win.scrollY) win.scrollTo(0,origin.scroll);
        doc.getElementById(origin.id)?.focus({preventScroll:true});
      }
      return;
    }
    if(el.id==="auto") {
      if(timer===null) timer=win.setInterval(()=>refresh(true),15000);
      else { win.clearInterval(timer); timer=null; }
      draw();
      root.querySelector("#auto").focus({preventScroll:true});
      return;
    }
    if(el.id==="back") return back();
    if(el.dataset.run) {
      state.detail=el.dataset.run;
      prior=`button[data-run="${state.detail}"]`;
      scroll=win.scrollY;
      draw();
      if(scroll) win.scrollTo(0,0);
      root.querySelector("#back")?.focus();
      return;
    }
    const {page,days,series,index,trend,mode,removePair,goal}=el.dataset;
    let focus;
    if ((mode || goal || days) && el.getAttribute("aria-pressed")==="true") return;
    if (page) {state.page=page;state.detail=null;}
    else if (days) Object.assign(state,selection(),{days:Number(days),index:0,pairs:[],split:null});
    else if (el.id==="diagnose") {
      state.split={...readSplit(root),confirmed:true};
      focus="#split-result";
    }
    else if (mode) {
      state.multiple=mode==="multiple";
      state.confirmed=false;
      focus="[data-mode][aria-pressed=true]";
    }
    else if (el.id==="add-pair" || el.id==="clear-pair") {
      if (el.id==="add-pair") {
        // Imported labels may already include case-N. Keep existing IDs stable on removal.
        const used=new Set(state.pairs.map(p=>p.caseId));
        let n=state.pairs.length+1;
        while (used.has("case-"+n)) n++;
        state.pairs.push({before:state.before,after:state.after,caseId:"case-"+n,manual:true});
      }
      Object.assign(state,selection());
      focus="#before";
    }
    else if (el.id==="clear-pairs") {
      Object.assign(state,selection(),{pairs:[]});
      focus="#case-file";
    }
    else if (el.id==="cancel-checks") {
      state.pendingChecks=undefined;
      focus="#verify";
    }
    else if (removePair!==undefined) {
      state.pendingChecks=undefined;
      state.pairs.splice(Number(removePair),1);
      state.confirmed=false;
      focus="#before";
    }
    else if (goal) {
      state.goal=goal;
      state.confirmed=false;
      focus="[data-goal][aria-pressed=true]";
    }
    else if (el.id==="confirm" || el.id==="verify") {
      state.confirmed=true;
      if (el.id==="verify") {
        state.checks=state.pendingChecks || {};
        state.pendingChecks=undefined;
        focus=state.checks.policy?"#gate-jump":"#verification";
      }
    }
    else if (el.dataset.side && state.detail) {
      state[el.dataset.side]=state.detail;
      Object.assign(state,{detail:null,page:"compare",confirmed:false});
    }
    else if (index) state.index=Number(index);
    else if (series) state.series=series;
    else if (trend) state.trend=trend;
    else if (el.dataset.dimension) state.dimension=el.dataset.dimension;
    else return;
    draw();
    if(page || el.dataset.side) {
      if(win.scrollY) win.scrollTo(0,0);
      root.querySelector("nav [aria-current=page]").focus({preventScroll:true});
    }
    else if (focus) root.querySelector(focus)?.focus();
    else if (days) root.querySelector(".range [aria-pressed=true]")?.focus({preventScroll:true});
    else if (series || trend || el.dataset.dimension) root.querySelector("section .segment [aria-pressed=true]")?.focus({preventScroll:true});
  });
  return {ready:refresh(),refresh};
}

export async function loadLocal(token,period) {
  if(typeof token!=="string" || !/^[a-f0-9]{64}$/.test(token)) throw Error("auth");
  let path="/api/snapshot";
  if (period && typeof period==="object") {
    const {from,until}=period;
    if (!detailRange({from,until})) throw Error("source");
    path+="?from="+from+"&until="+until;
  }
  else if (typeof period==="string" && Object.hasOwn(windows,period)) path+="?window="+period;
  else if (period!==undefined) throw Error("source");
  const response=await fetch(path,{headers:{Authorization:"Bearer "+token},
    cache:"no-store",credentials:"omit",redirect:"error",mode:"same-origin"});
  if(response.status===401 || response.status===403) throw Error("auth");
  if(response.status===422) {
    const result=await response.json();
    throw Object.assign(Error(result.error),{window:result.window});
  }
  if(!response.ok) throw Error("network");
  return response.json();
}
if(typeof document!=="undefined") start(document.getElementById("root"),period=>loadLocal(location.hash.slice(1),period));
