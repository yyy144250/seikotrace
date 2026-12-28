// Only templates constructed here can insert markup. Labels are always text.
class Fragment {
  constructor(markup) { this.markup = markup; }
  toString() { return this.markup; }
}
const entities = {"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"};
function render(value) {
  if (value instanceof Fragment) return value.markup;
  if (Array.isArray(value)) return value.map(render).join("");
  if (value == null) return "";
  return String(value).replace(/[&<>"']/g, c=>entities[c]);
}
export function html(parts,...args) {
  return new Fragment(parts.reduce((text, part, i)=>text+render(args[i-1])+part, ""));
}
const paths = {
  trends:"M3 4v16h18M6 15l5-6 4 3 6-8",
  overview:"M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z",
  runs:"M8 5h13M8 12h13M8 19h13M3 5h.5M3 12h.5M3 19h.5",
  context:"m2 7 10-5 10 5-10 5z M2 12l10 5 10-5M2 17l10 5 10-5",
  cost:"M3 6h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h11M21 11h-5a2 2 0 0 0 0 4h5",
  compare:"M4 7h16l-4-4M20 17H4l4 4",
  refresh:"M20 7A9 9 0 0 0 4 8M20 3v5h-5M4 17a9 9 0 0 0 16-1M4 21v-5h5",
  next:"m9 6 6 6-6 6", back:"M20 12H4m7-7-7 7 7 7", down:"m6 9 6 6 6-6",
  clock:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2",
  token:"m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10",
  chart:"M4 19V9m8 10V4m8 15v-6", check:"m5 12 4 4L19 6",
  trace:"M2 12h5l3-8 4 16 3-8h5", search:"M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6",
  help:"M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M9 9a3 3 0 1 1 4 3q-1 .5-1 1.5M12 17h.01",
};
export const icon = name => html`<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
export const number = n => n == null ? "—" : n.toLocaleString("en-US");
export const usd = value => value == null ? "—" : "$"+value.toLocaleString("en-US",{minimumFractionDigits:2, maximumFractionDigits:12});
export const bytes = n => n == null ? "—" : n < 1024 ? number(n)+" B" : n<1048576 ? (n/1024).toFixed(1)+" KiB" : (n/1048576).toFixed(2)+" MiB";
export const duration = ms => ms < 1000 ? ms+" ms" : (ms/1000).toFixed(2)+" s";
export const labels = {ok:"成功", error:"失败", unknown:"未知", canceled:"取消"};
export const badge = status => html`<span class="status ${status}">${labels[status]}</span>`;
export function timestamp(time, date=true) {
  const d = new Date(time);
  if (!Number.isFinite(d.getTime())) return "时间未知";
  return d.toLocaleString("zh-CN",{month:date?"2-digit":undefined,day:date?"2-digit":undefined,
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"});
}
export const empty = (title, detail) => html`<div class="empty">${icon("trace")}<h2>${title}</h2><p>${detail}</p></div>`;
export const stat = (name,label,value,note) => html`<section class="stat">
  <div class="sub">${icon(name)}${label}</div><strong>${value}</strong><small>${note}</small>
</section>`;
export const options = (entries, selected) => entries.map(([value,label])=>html`<option value="${value}" ${value===selected?"selected":""}>${label}</option>`);
