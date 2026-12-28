import {snapshot, report, windowed} from "./model.js";
import {overview} from "./overview.js";
import {runs} from "./runs.js";
import {detail} from "./detail.js";
import {contextPage} from "./context.js";
import {cost} from "./cost.js";
import {compare} from "./compare.js";
import {html, icon, options, timestamp, empty} from "./ui.js";

const pages = {
  overview:["运行概览",overview], runs:["运行记录",runs],
  context:["上下文",contextPage], cost:["费用分析",cost],
  compare:["前后对比",compare],
};
const defaults=()=>({status:"",order:"time",query:"",index:0,detail:null,tool:"",
  before:"",after:"",confirmed:false});
const errors = {
  auth:"请从终端重新复制含 # 后半段的完整本机链接。",
  duplicate:"运行编号或请求编号重复。检查是否同时指定了原日志和副本。",
  journal:"请检查日志是否存在、权限是否为 600、格式是否为完整的 v1 JSONL。",
  limit:"日志过大，请按应用或时间拆分后再打开。",
  rates:"请检查价格表的字段、单价和重复的供应商与模型。",
  network:"未能连接本机服务。确认终端中的工作台仍在运行。",
  format:"无法校验这份数据，请核对日志版本和内容。",
};
const logo = html`<div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true">
  <rect width="32" height="32" rx="9" fill="#087e70"/>
  <path stroke="white" stroke-width="3" stroke-linecap="round" d="M8 10h10m-6 6h12M8 22h10"/>
  <circle fill="#a2f6d7" cx="24" cy="10" r="2"/></svg>SeikoTrace</div>`;

export function start(root, read) {
  const doc=root.ownerDocument, win=doc.defaultView;
  let timer=null;
  const state={page:"overview",scope:null,days:0,series:"tokens",dimension:"models",...defaults()};
  let db, updated, error="", busy=false;
  const inspecting=()=>state.detail || state.page==="compare";
  const paused=()=>inspecting() || doc.hidden || doc.activeElement?.matches("input,select,summary") ||
    root.querySelector("details[open]") || win.getSelection()?.type==="Range";
  function body(page,rows) {
    if (!rows.length) return empty("当前范围没有运行","试试选择全部时间。");
    try {
      const data=report(rows,db.rates,{
        cost:page===overview || page===cost,
        context:page===overview || page===contextPage,
      });
      return page(data,state,db.rates);
    } catch(e) {
      if (e instanceof RangeError) return empty("当前统计范围过大","缩短时间范围或拆分日志后重试。仍可切换到运行记录查看单次详情。");
      throw e;
    }
  }
  function content() {
    if(!db) return error ? "" : empty("正在读取运行日志","在本机校验数据…");
    if (!db.count) return empty("还没有运行记录","请确认 SDK 已将运行写入指定的 JSONL 文件，完成一次任务后刷新。");
    const [title,page]=pages[state.page];
    const rows=windowed(db.groups.get(state.scope) || [],state.days);
    if (state.detail) return detail(rows.find(r=>r.run.traceId===state.detail),db.rates,title);
    const [app,env,operation]=state.scope.split(" · ");
    return html`<div class="heading between"><div><h1>${title}</h1>
      <div class="caption scope">${app} <span>/</span> ${env} <span>/</span> ${operation}</div></div>
      <div class="segment range">${[[0,"全部"],[1,"24 小时"],[7,"7 天"],[30,"30 天"]].map(([d,label])=>
        html`<button data-days="${d}" aria-pressed="${d===state.days}">${label}</button>`)}</div></div>
      ${body(page,rows)}`;
  }
  function draw() {
    let view;
    try { view=content(); } catch { error="format"; view=""; }
    root.innerHTML=html`<header><div class="wrap toolbar">
      ${logo}
      ${db?.count ? html`<div class="pick"><select aria-label="应用、环境与操作" id="scope">
        ${options([...db.groups.keys()].map(key=>[key,key]),state.scope)}
      </select>${icon("down")}</div>` : ""}
      <div class="spacer"></div>
      ${db?.demo?html`<span class="demo">模拟计量</span>`:""}
      <span class="source" role="status">${error?"读取异常":"本机日志"}${updated?" · "+timestamp(updated,false):""}</span>
      <button class="autorefresh" id="auto" aria-pressed="${timer!==null}" title="每 15 秒重读日志，查看详情、对比或编辑时暂停">
        ${timer===null?"自动刷新":inspecting()?"已暂停":"每 15 秒"}</button>
      <button class="square" id="refresh" title="刷新日志" aria-label="刷新日志" ${busy?"disabled":""}>${icon("refresh")}</button>
    </div>
    <nav class="wrap" aria-label="工作台">${Object.entries(pages).map(([key,[name]])=>html`<button data-page="${key}" aria-current="${key===state.page?"page":"false"}">${icon(key)}${name}</button>`)}</nav></header>
    <main class="wrap">${error?html`<div role="alert">${updated?"当前仍显示上次读取的记录。":""}${errors[error] || errors.format}</div>`:""}${view}</main>`;
  }
  async function refresh(auto=false) {
    if (busy || auto && paused()) return;
    busy=true;
    if (!db) draw();
    else root.querySelector("#refresh").disabled=true;
    try {
      const data=await read();
      if (auto && (timer===null || paused())) return;
      const next=snapshot(data);
      db=next;
      state.confirmed=false;
      if (!db.groups.has(state.scope)) Object.assign(state,defaults(),{scope:db.groups.keys().next().value});
      updated=Date.now();
      error="";
    } catch(e) {
      if (auto && (timer===null || paused())) return;
      error=Object.hasOwn(errors,e?.message)?e.message:"network";
    } finally {
      busy=false;
      root.querySelector("#refresh").disabled=false;
    }
    const active=doc.activeElement;
    draw();
    if (active?.id) {
      const field=doc.getElementById(active.id);
      field?.focus({preventScroll:true});
      if (field?.type==="search") field.setSelectionRange(active.selectionStart,active.selectionEnd);
    }
  }
  root.addEventListener("change",e=>{
    const {id,value}=e.target;
    if (id==="scope") Object.assign(state,defaults(),{scope:value});
    else if(id==="tool") state.tool=value;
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
    if(!el) return;
    if(el.id==="refresh") return refresh();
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
    const {page,days,series,index}=el.dataset;
    if (page) {state.page=page;state.detail=null;}
    else if (days) {state.days=Number(days);state.index=0;state.confirmed=false;}
    else if (el.id==="confirm") state.confirmed=true;
    else if (el.dataset.side && state.detail) {
      state[el.dataset.side]=state.detail;
      Object.assign(state,{detail:null,page:"compare",confirmed:false});
    }
    else if (index) state.index=Number(index);
    else if (series) state.series=series;
    else if (el.dataset.dimension) state.dimension=el.dataset.dimension;
    else return;
    draw();
    if(page || el.dataset.side) {
      if(win.scrollY) win.scrollTo(0,0);
      root.querySelector("nav [aria-current=page]").focus({preventScroll:true});
    }
    else if (days) root.querySelector(".range [aria-pressed=true]")?.focus({preventScroll:true});
    else if (series || el.dataset.dimension) root.querySelector("section .segment [aria-pressed=true]")?.focus({preventScroll:true});
  });
  return {ready:refresh(),refresh};
}

export async function loadLocal(token) {
  if(!/^[a-f0-9]{64}$/.test(token)) throw Error("auth");
  const response=await fetch("/api/snapshot",{headers:{Authorization:"Bearer "+token},
    cache:"no-store",credentials:"omit",redirect:"error",mode:"same-origin"});
  if(response.status===401 || response.status===403) throw Error("auth");
  if(!response.ok) throw Error(response.status===422?(await response.json()).error:"network");
  return response.json();
}
if(typeof document!=="undefined") start(document.getElementById("root"),()=>loadLocal(location.hash.slice(1)));
