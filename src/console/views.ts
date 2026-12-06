// Console pages: server-rendered HTML, one stylesheet, a few lines of script.
// Desktop: sidebar + list + conversation. Phone: list and conversation as separate screens.
// Every value from the database is escaped with esc().
import { esc } from '../channels/persona.js';
import { describeUpdate } from '../learning/updates.js';
import type { InboxRow, Timeline, TimelineEvent, TimelineMessage, TimelineUpdate } from './repo.js';

// ---------- icons (24px stroke icons, inline so there is nothing to load) ----------
const PATHS: Record<string, string> = {
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/>',
  chat: '<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>',
  mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><polyline points="22,6 12,13 2,6"/>',
  activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
  alert: '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" y1="22" x2="4" y2="15"/>',
  eye: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  check: '<path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"/><polyline points="22 4 12 14.01 9 11.01"/>',
  x: '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>',
  book: '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"/><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"/>',
  clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  out: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/>',
  back: '<polyline points="15 18 9 12 15 6"/>',
  pause: '<circle cx="12" cy="12" r="10"/><line x1="10" y1="15" x2="10" y2="9"/><line x1="14" y1="15" x2="14" y2="9"/>',
  minus: '<circle cx="12" cy="12" r="10"/><line x1="8" y1="12" x2="16" y2="12"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  list: '<line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  route: '<circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>',
  phone: '<path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/>',
};
export const ic = (name: string) => `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name] ?? ''}</svg>`;

// ---------- styles ----------
const CSS = `
@font-face{font-family:"Display Serif";src:url(/console/fonts/newsreader.woff2) format("woff2");font-weight:200 800;font-style:normal;font-display:swap}
@font-face{font-family:"Display Serif";src:url(/console/fonts/newsreader-italic.woff2) format("woff2");font-weight:200 800;font-style:italic;font-display:swap}
:root{--bg:#fbfcfd;--surface:#fff;--sunk:#f4f5f9;--line:#e6e6ee;--line2:#f0f0f5;--ink:#10101a;--ink2:#363644;--mute:#70707d;--faint:#9d9da8;
--accent:#5a5ae0;--accent-hover:#4646c2;--accent-soft:#f1f1fc;--me:#5a5ae0;--warn:#9a6a1f;--warn-soft:#fbf6ea;--bad:#b23a3a;--bad-soft:#fcf1f1;--ok:#3f7a3a;--ok-soft:#f0f6ef;--violet:#6b5fa8;--violet-soft:#f3f2fa;
--serif:"Display Serif",Georgia,"Times New Roman",serif;--side:240px;--list:380px;--r:12px;--sh:0 1px 2px rgba(16,16,26,.04)}
*{box-sizing:border-box}html,body{height:100%}
body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Inter","Segoe UI",Roboto,Helvetica,Arial,sans-serif;letter-spacing:.005em;background:var(--bg);color:var(--ink);-webkit-font-smoothing:antialiased}
.serif,h1,.who h2,.thread h3,.auth h1{font-family:var(--serif);font-weight:400;letter-spacing:-.015em;font-optical-sizing:auto}
a{color:var(--accent);text-decoration:none}button{font:inherit;cursor:pointer}
.ic{width:16px;height:16px;flex:none;vertical-align:-3px}
.shell{display:flex;height:100vh;height:100dvh}
.side{width:var(--side);flex:none;background:var(--sunk);color:var(--ink2);border-right:1px solid var(--line);display:flex;flex-direction:column;padding:20px 14px}
.brand{display:flex;align-items:center;gap:10px;padding:2px 8px 22px;color:var(--ink);font-weight:600}
.brand .logo{width:32px;height:32px;border-radius:9px;background:var(--ink);display:grid;place-items:center;font-family:var(--serif);font-style:italic;font-size:14px;letter-spacing:-.01em;color:#fff;line-height:1;padding-top:.26em}
.brand small{display:block;font-weight:400;color:var(--mute);font-size:12px;margin-top:-2px}
.nav a{display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:8px;color:var(--ink2);font-weight:500;margin-bottom:2px}
.nav a:hover{background:rgba(112,115,147,.08)}.nav a.on{background:var(--surface);color:var(--ink);box-shadow:0 1px 2px rgba(16,16,26,.06),0 0 0 1px var(--line)}
.nav .count{margin-left:auto;background:var(--accent);color:#fff;border-radius:999px;font-size:11px;padding:0 7px;line-height:18px}
.side .foot{margin-top:auto;border-top:1px solid var(--line);padding:14px 8px 0;font-size:12px;color:var(--mute);word-break:break-all}
.side .foot button{margin-top:8px;display:flex;align-items:center;gap:8px;background:none;border:0;color:var(--ink2);padding:0}
.main{flex:1;min-width:0;display:flex}
.list{width:var(--list);flex:none;background:var(--surface);border-right:1px solid var(--line);display:flex;flex-direction:column;min-height:0}
.lhead{padding:16px 16px 12px;border-bottom:1px solid var(--line2)}
.lhead h1{font-size:28px;line-height:1.1;margin:0 0 12px}
.seg{display:inline-flex;background:var(--sunk);border-radius:999px;padding:3px;gap:2px}
.seg a{padding:4px 12px;border-radius:999px;color:var(--ink2);font-size:13px;font-weight:500}.seg a.on{background:var(--surface);box-shadow:var(--sh);color:var(--ink)}
.chips{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}.chips a{font-size:12px;border:1px solid var(--line);border-radius:999px;padding:1px 9px;color:var(--ink2)}.chips a.on{background:var(--ink);border-color:var(--ink);color:#fff}
.rows{overflow:auto;flex:1}
.row{display:flex;gap:12px;padding:12px 16px;border-bottom:1px solid var(--line2);color:inherit}
.row:hover{background:var(--bg)}.row.on{background:var(--accent-soft)}
.row .body{flex:1;min-width:0}.row .top{display:flex;align-items:baseline;gap:8px}
.row .name{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.row .time{margin-left:auto;color:var(--faint);font-size:12px;white-space:nowrap}
.row .sub{display:flex;align-items:center;gap:6px;color:var(--mute);font-size:12px;margin-top:1px}.row .sub .ic{width:13px;height:13px;vertical-align:0}
.row .snip{color:var(--mute);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:3px}
.flags{display:flex;gap:4px;flex-wrap:wrap;margin-top:6px}
.pill{display:inline-flex;align-items:center;gap:4px;font-size:11.5px;font-weight:500;border-radius:999px;padding:1px 8px;background:var(--sunk);color:var(--ink2);white-space:nowrap}
.pill .ic{width:12px;height:12px;vertical-align:0}
.pill.warn{background:var(--warn-soft);color:var(--warn)}.pill.bad{background:var(--bad-soft);color:var(--bad)}.pill.ok{background:var(--ok-soft);color:var(--ok)}.pill.violet{background:var(--violet-soft);color:var(--violet)}.pill.blue{background:var(--accent-soft);color:var(--accent)}
.av{width:36px;height:36px;border-radius:50%;flex:none;display:grid;place-items:center;font-size:13px;font-weight:600;color:#fff;background-size:cover;background-position:center}
.av.sm{width:28px;height:28px;font-size:11px}
.detail{flex:1;min-width:0;display:flex;flex-direction:column;background:var(--bg)}
.empty{margin:auto;padding:40px 20px;text-align:center;color:var(--mute)}.empty .ic{width:36px;height:36px;color:var(--faint);margin-bottom:8px;display:block;margin-inline:auto}
.dhead{background:var(--surface);border-bottom:1px solid var(--line);padding:14px 20px 0}
.who{display:flex;align-items:center;gap:12px}.who h2{margin:0;font-size:24px;line-height:1.15}
.contact{display:flex;gap:4px 14px;flex-wrap:wrap;color:var(--mute);font-size:12.5px;margin-top:2px}.contact span{display:inline-flex;align-items:center;gap:5px}.contact .ic{width:13px;height:13px;vertical-align:0}
.back{display:none;color:var(--ink2);margin-right:2px}.back .ic{width:22px;height:22px}
.tabs{display:flex;gap:4px;margin-top:12px}
.tabs a{display:flex;align-items:center;gap:7px;padding:9px 12px;color:var(--mute);font-weight:500;border-bottom:2px solid transparent;margin-bottom:-1px}
.tabs a.on{color:var(--ink);border-color:var(--ink)}.tabs .n{font-size:11px;background:var(--sunk);color:var(--ink2);border-radius:999px;padding:0 7px}
.pane{flex:1;overflow:auto;padding:20px}
.wrap{max-width:760px;margin:0 auto}.wrap.wide{max-width:980px}
.phead{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.phead h1{margin-bottom:10px}.phead .btn{margin-top:8px;flex:none}
.day{text-align:center;margin:18px 0 10px;font-size:11.5px;font-weight:600;color:var(--faint);text-transform:uppercase;letter-spacing:.05em}
.msg{display:flex;flex-direction:column;margin:2px 0}.msg.out{align-items:flex-end}.msg.in{align-items:flex-start}
.who-l{font-size:12px;color:var(--mute);margin:10px 6px 3px;font-weight:500}
.bub{max-width:min(78%,520px);padding:8px 12px;border-radius:18px;white-space:pre-wrap;word-wrap:break-word;line-height:1.4;font-size:14.5px}
.msg.in .bub{background:var(--surface);border:1px solid var(--line);border-bottom-left-radius:6px}
.msg.out .bub{background:var(--me);color:#fff;border-bottom-right-radius:6px}
.meta{font-size:11.5px;color:var(--faint);margin:3px 6px 0}
.sys{display:flex;justify-content:center;margin:12px 0}
.sys span{display:inline-flex;align-items:center;gap:6px;max-width:90%;font-size:12.5px;color:var(--ink2);background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:4px 12px}
.sys.warn span{background:var(--warn-soft);border-color:#fedf89;color:var(--warn)}.sys.bad span{background:var(--bad-soft);border-color:#fecdca;color:var(--bad)}
.att{display:flex;align-items:center;gap:6px;margin-top:6px;font-size:13px;padding:6px 10px;border-radius:8px;background:rgba(255,255,255,.18);color:inherit}
.msg.in .att,.mail .att{background:var(--sunk);color:var(--ink2);margin-top:0}
.fbk{font-size:12.5px;margin:4px 6px 0;padding:6px 10px;border-radius:8px;background:var(--warn-soft);color:var(--warn);max-width:520px}.fbk.teach{background:var(--violet-soft);color:var(--violet)}
details.fb{margin:2px 6px 0}details.fb>summary{list-style:none;font-size:12px;color:var(--faint);cursor:pointer}details.fb>summary::-webkit-details-marker{display:none}
details.fb>summary:hover,details.fb[open]>summary{color:var(--accent)}
.fbform{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:12px;margin-top:6px;width:min(420px,86vw);box-shadow:var(--sh)}
.fbform label{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--ink2);margin-bottom:4px}
textarea,input[type=email]{width:100%;font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink)}
textarea:focus,input:focus{outline:3px solid #e2e2fa;border-color:var(--accent)}
.btn{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--line);background:#fff;color:var(--ink);border-radius:999px;padding:7px 14px;font-weight:500;font-size:13px}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}.btn.primary:hover{background:var(--accent-hover)}.btn.full{width:100%;justify-content:center;padding:10px}
.fbform form+form{margin-top:12px;padding-top:12px;border-top:1px solid var(--line2)}.fbform .btn{margin-top:6px}
.thread{margin-bottom:28px}.thread h3{font-size:21px;line-height:1.2;margin:0 0 2px}.thread .tm{color:var(--mute);font-size:12.5px;margin-bottom:10px}
.mail{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);margin-bottom:10px;box-shadow:var(--sh)}
.mail.out{border-left:3px solid var(--me)}
.mhead{display:flex;gap:10px;align-items:flex-start;padding:12px 14px;border-bottom:1px solid var(--line2)}
.mhead .from{font-weight:600}.mhead .addr{color:var(--mute);font-weight:400;font-size:12.5px}.mhead .to{color:var(--mute);font-size:12.5px}
.mhead .when{margin-left:auto;color:var(--faint);font-size:12px;white-space:nowrap;text-align:right}
.mbody{padding:12px 14px;white-space:pre-wrap;word-wrap:break-word;line-height:1.55}
.mbody details{margin-top:10px}.mbody summary{font-size:12px;color:var(--mute);cursor:pointer}.quoted{color:var(--mute);border-left:2px solid var(--line);padding-left:10px;margin-top:6px}
.mfoot{padding:0 14px 12px;display:flex;flex-direction:column;align-items:flex-start;gap:6px}
.tl{position:relative;padding-left:32px}.tl:before{content:"";position:absolute;left:11px;top:6px;bottom:6px;width:2px;background:var(--line)}
.ev{position:relative;margin-bottom:16px}.ev .dot{position:absolute;left:-32px;top:0;width:24px;height:24px;border-radius:50%;display:grid;place-items:center;background:var(--surface);border:1px solid var(--line);color:var(--ink2)}
.ev .dot .ic{width:13px;height:13px;vertical-align:0}.ev.warn .dot{color:var(--warn);background:var(--warn-soft);border-color:#fedf89}.ev.bad .dot{color:var(--bad);background:var(--bad-soft);border-color:#fecdca}.ev.ok .dot{color:var(--ok);background:var(--ok-soft);border-color:#abefc6}.ev.violet .dot{color:var(--violet);background:var(--violet-soft);border-color:#d9d6fe}
.ev .t{font-size:13.5px;color:var(--ink)}.ev .s{font-size:12px;color:var(--faint);margin-top:2px;display:flex;gap:8px;align-items:center}
.page{flex:1;overflow:auto;padding:24px}.page h1{font-size:34px;line-height:1.1;margin:4px 0 20px}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin-bottom:24px}
.kpi{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);padding:14px 16px;box-shadow:var(--sh)}
.kpi .l{color:var(--mute);font-size:12.5px;font-weight:500;display:flex;align-items:center;gap:6px}.kpi .v{font-size:30px;font-weight:500;letter-spacing:-.02em;font-variant-numeric:tabular-nums;line-height:1.1;margin-top:6px}
.card{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--sh);margin-bottom:20px}
.card>h2{font-size:14px;margin:0;padding:12px 16px;border-bottom:1px solid var(--line2);display:flex;align-items:center;gap:8px}
.item{display:flex;gap:12px;align-items:flex-start;padding:12px 16px;border-bottom:1px solid var(--line2);color:inherit}.item:last-child{border-bottom:0}
a.item:hover{background:var(--bg)}.item .t{font-weight:500}.item .s{color:var(--mute);font-size:12.5px}.item .r{margin-left:auto;text-align:right;color:var(--faint);font-size:12px;white-space:nowrap}
.none{padding:16px;color:var(--mute);font-size:13px}
.bar{height:6px;border-radius:999px;background:var(--sunk);overflow:hidden;margin-top:6px;width:160px}.bar i{display:block;height:100%;background:var(--accent)}
.auth{min-height:100vh;display:grid;place-items:center;padding:20px}.auth .box{width:min(380px,100%);background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:28px;box-shadow:var(--sh)}
.auth .brand{color:var(--ink);padding:0 0 18px}.auth h1{font-size:28px;margin:0 0 6px}.auth p{color:var(--mute);margin:0 0 16px}
.auth input{margin-bottom:10px;padding:10px 12px}
.crumb{display:inline-flex;align-items:center;gap:2px;color:var(--mute);font-size:12.5px;font-weight:500;margin-bottom:4px}.crumb .ic{width:14px;height:14px}
.ctabs{display:flex;gap:2px;margin:0 0 12px;overflow-x:auto;scrollbar-width:none}.ctabs a{padding:5px 11px;border-radius:999px;color:var(--ink2);font-size:13px;font-weight:500;white-space:nowrap}.ctabs a.on{background:var(--ink);color:#fff}
.sub-h{color:var(--mute);margin:-14px 0 20px;font-size:13.5px}
.grid2{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
.money{font-variant-numeric:tabular-nums;white-space:nowrap}
.kpi .h{color:var(--mute);font-size:12px;margin-top:4px}
.search{display:flex;gap:8px;margin-bottom:14px}.search input{flex:1;font:inherit;padding:8px 12px;border:1px solid var(--line);border-radius:999px;background:#fff}
.tbl{width:100%;border-collapse:collapse;font-size:13.5px}.tbl th{text-align:left;font-weight:500;color:var(--mute);font-size:12px;padding:8px 16px;border-bottom:1px solid var(--line2)}
.tbl td{padding:10px 16px;border-bottom:1px solid var(--line2)}.tbl tr:last-child td{border-bottom:0}.tbl .num{text-align:right;font-variant-numeric:tabular-nums}
.hist{display:flex;align-items:flex-end;gap:10px;height:120px;padding:16px}.hist div{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%;gap:4px;font-size:11.5px;color:var(--mute)}
.hist i{display:block;width:100%;max-width:44px;background:var(--accent);border-radius:6px 6px 2px 2px;min-height:2px}
.agent-hero{display:flex;align-items:center;gap:16px;margin:4px 0 20px}.agent-hero h1{margin:0}.av.lg{width:64px;height:64px;font-size:22px}
.facts{margin:0;padding:4px 16px 12px 34px;color:var(--ink2);font-size:13.5px}.facts li{margin:3px 0}
details.sec{border-bottom:1px solid var(--line2)}details.sec:last-child{border-bottom:0}details.sec>summary{display:flex;align-items:center;gap:10px;padding:11px 16px;cursor:pointer;list-style:none;font-weight:500}
details.sec>summary::-webkit-details-marker{display:none}details.sec>summary .n{margin-left:auto;color:var(--mute);font-weight:400;font-size:12.5px}
.prose{padding:12px 16px;color:var(--ink2);font-size:13.5px}.prose p{margin:0 0 8px}.prose b{color:var(--ink);font-weight:600}
.note{color:var(--mute);font-size:12px;padding:0 16px 12px}
.tabbar{display:none}
.pbblurb{color:var(--ink2);margin:4px 0 14px;max-width:62ch}
.pbsum{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;color:var(--mute);font-size:12.5px;padding:10px 0 18px;border-bottom:1px solid var(--line2);margin-bottom:18px}
.pblegend{display:flex;align-items:center;gap:6px;flex-wrap:wrap}.pblegend small{margin-right:6px}
ol.pb{list-style:none;margin:0 0 24px;padding:0 0 0 44px;position:relative}ol.pb:before{content:"";position:absolute;left:15px;top:8px;bottom:8px;width:2px;background:var(--line)}
.pbphase{margin:6px 0 12px -44px;position:relative}.pbphase span{display:inline-block;background:var(--ink);color:#fff;font-size:11.5px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;border-radius:999px;padding:3px 11px}
.pbstep{position:relative;margin-bottom:14px}.pbn{position:absolute;left:-44px;top:12px;width:32px;height:32px;border-radius:50%;background:var(--surface);border:2px solid var(--accent);color:var(--accent);display:grid;place-items:center;font-weight:600;font-size:13px;font-variant-numeric:tabular-nums}
.pbcard{background:var(--surface);border:1px solid var(--line);border-radius:var(--r);box-shadow:var(--sh);padding:12px 16px}
.pbtop{display:flex;align-items:baseline;justify-content:space-between;gap:10px}.pbtop h3{margin:0;font-size:15.5px;font-weight:600;line-height:1.35}
.pbwhen{flex:none;color:var(--mute);font-size:12px;font-variant-numeric:tabular-nums;white-space:nowrap}
.pbmeta{margin:4px 0 6px}.pbbody{color:var(--ink2);font-size:13.5px}.pbbody p{margin:0 0 6px}.pbbody ul{margin:0 0 6px;padding-left:18px}.pbbody li{margin:2px 0}.pbbody b{color:var(--ink);font-weight:600}
.pbbody code{font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--sunk);border:1px solid var(--line2);border-radius:5px;padding:1px 5px;word-break:break-word}
.pbby{color:var(--faint);font-size:11.5px;margin-top:4px}
.pbtools{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px;padding-top:10px;border-top:1px solid var(--line2)}.pbtools form{margin:0}.pbtools .btn{padding:5px 11px}.pbtools .btn[disabled]{opacity:.4;cursor:default}
.pbedit[open]{flex-basis:100%;order:2}.pbedit>summary{list-style:none;display:inline-flex}.pbedit>summary::-webkit-details-marker{display:none}.pbedit[open]>summary{margin-bottom:10px}
.pbgap{margin:-4px 0 14px}.pbadd>summary{list-style:none;display:inline-flex;align-items:center;gap:6px;color:var(--accent);font-size:12.5px;font-weight:500;cursor:pointer}.pbadd>summary::-webkit-details-marker{display:none}
.pbadd[open]{background:var(--surface);border:1px dashed var(--accent);border-radius:var(--r);padding:12px 16px}.pbadd[open]>summary{margin-bottom:10px}
.pbform label{display:block;font-size:12px;font-weight:600;color:var(--ink2);margin-bottom:10px}.pbform input,.pbform select{display:block;width:100%;font:inherit;font-weight:400;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:#fff;color:var(--ink);margin-top:4px}
.pbform textarea{margin-top:4px;font-weight:400}.pbgrid{display:grid;grid-template-columns:2fr 1fr;gap:10px}
@media (max-width:860px){
  .side{display:none}.list{width:100%;border-right:0}
  .has-detail .list{display:none}.no-detail .detail{display:none}
  .back{display:inline-flex}.dhead{padding:10px 14px 0;position:sticky;top:0;z-index:2}.pane{padding:14px 12px}.page{padding:16px 14px 90px}
  .tabbar{display:flex;position:fixed;bottom:0;left:0;right:0;background:rgba(255,255,255,.96);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);border-top:1px solid var(--line);padding:6px 0 calc(6px + env(safe-area-inset-bottom));z-index:5}
  .tabbar a{flex:1;display:flex;flex-direction:column;align-items:center;gap:2px;font-size:11px;color:var(--mute)}.tabbar a.on{color:var(--accent)}.tabbar .ic{width:22px;height:22px}
  .no-detail .rows{padding-bottom:70px}.has-detail .tabbar{display:none}
  .shell{height:auto;min-height:100dvh}.main,.list,.detail{min-height:100dvh}.rows,.pane{overflow:visible}
  .bub{max-width:84%}.tabs a{padding:9px 10px}
}
`;

// ---------- helpers ----------
const COLORS = ['#318c99', '#6b8d2a', '#8971b8', '#a38131', '#5a5ae0', '#b0605a', '#5c7a8a', '#7a6a55'];
export const initials = (name: string) => name.replace(/[^\p{L}\p{N} ]/gu, '').trim().split(/\s+/).slice(0, 2).map((w) => w[0]?.toUpperCase() ?? '').join('') || '?';
const colorOf = (key: string) => COLORS[[...key].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
export const avatar = (name: string, opts: { photo?: string; small?: boolean } = {}) =>
  `<span class="av${opts.small ? ' sm' : ''}" style="background-color:${colorOf(name)}${opts.photo ? `;background-image:url('${esc(opts.photo)}')` : ''}">${opts.photo ? '' : esc(initials(name))}</span>`;

export function fmtTime(d: Date, tz: string, now = new Date()): string {
  const sameDay = d.toLocaleDateString('en-CA', { timeZone: tz }) === now.toLocaleDateString('en-CA', { timeZone: tz });
  return d.toLocaleString('en-US', { timeZone: tz, ...(sameDay ? {} : { month: 'short', day: 'numeric' }), hour: 'numeric', minute: '2-digit' });
}
export const clock = (d: Date, tz: string) => d.toLocaleTimeString('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' });
function dayLabel(d: Date, tz: string, now = new Date()): string {
  const key = (x: Date) => x.toLocaleDateString('en-CA', { timeZone: tz });
  if (key(d) === key(now)) return 'Today';
  if (key(d) === key(new Date(now.getTime() - 86_400_000))) return 'Yesterday';
  return d.toLocaleDateString('en-US', { timeZone: tz, weekday: 'short', month: 'short', day: 'numeric' });
}
export const prettyPhone = (p: string) => { const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(p); return m ? `(${m[1]}) ${m[2]}-${m[3]}` : p; };
export const displayAddr = (a: string) => (a.startsWith('+') ? prettyPhone(a) : a);
export const channelName = (c: string) => ({ sms: 'Text', email: 'Email', whatsapp: 'WhatsApp' } as Record<string, string>)[c] ?? c;
export const channelIcon = (c: string) => (c === 'email' ? 'mail' : 'chat');
export const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;

/** Polls the page and reloads when it changed, unless someone is writing feedback. */
export const POLL = (ms: number) => `<script>
setInterval(async()=>{if(document.hidden||document.querySelector('details[open] textarea,textarea:focus'))return;
try{const t=await (await fetch(location.href,{credentials:'same-origin'})).text();const m=t.match(/<meta name="v" content="([^"]*)"/);
if(m&&m[1]!==document.querySelector('meta[name=v]').content)location.reload()}catch(e){}},${ms});</script>`;

// ---------- shell ----------
export type Nav = 'overview' | 'clients' | 'playbook';
/**
 * Who is looking: an operator (Rally Crew, every client) or a client user, shown their own company's
 * name. `home` is a client user's own client page.
 */
export interface Viewer { email: string; operator: boolean; org?: string; home?: string }
export interface ShellOpts { nav: Nav; user: Viewer; version: string; attention?: number; detail?: boolean; poll?: number; script?: string }

export function head(title: string, extra = ''): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${esc(title)} · Rally Crew</title><meta name="robots" content="noindex"><meta name="theme-color" content="#fbfcfd">
<link rel="manifest" href="/console/manifest.webmanifest"><link rel="apple-touch-icon" sizes="180x180" href="/console/icon-rc2-180.png"><link rel="icon" type="image/png" href="/console/icon-rc2-180.png"><meta name="apple-mobile-web-app-capable" content="yes">
${extra}<style>${CSS}</style></head>`;
}

export const BRAND = `<div class="brand"><span class="logo">RC</span><div>Rally Crew<small>Agent console</small></div></div>`;
const brandFor = (v: Viewer) => (v.operator || !v.org ? BRAND : `<div class="brand"><span class="logo">RC</span><div>${esc(v.org)}<small>with Rally Crew</small></div></div>`);

export function shell(title: string, content: string, o: ShellOpts): string {
  // Operators move between the platform overview and the clients; a client user only has their own client.
  const items: [Nav, string, string, string, number?][] = o.user.operator
    ? [['overview', '/console', 'grid', 'Overview', o.attention], ['clients', '/console/clients', 'list', 'Clients'], ['playbook', '/console/playbook', 'route', 'Playbook']]
    : [['clients', o.user.home ?? '/console', 'chat', 'Conversations']];
  const nav = items.map(([k, href, icon, label, count]) => `<a href="${href}" class="${o.nav === k ? 'on' : ''}">${ic(icon)}${label}${count ? `<span class="count">${count}</span>` : ''}</a>`).join('');
  const tabs = items.map(([k, href, icon, label]) => `<a href="${href}" class="${o.nav === k ? 'on' : ''}">${ic(icon)}${label}</a>`).join('');
  return `${head(title, `<meta name="v" content="${esc(o.version)}">`)}<body><div class="shell ${o.detail ? 'has-detail' : 'no-detail'}">
<aside class="side">${brandFor(o.user)}<nav class="nav">${nav}</nav>
<div class="foot">${esc(o.user.email)}<form method="post" action="/console/logout"><button>${ic('out')}Sign out</button></form></div></aside>
<div class="main">${content}</div>
<nav class="tabbar">${tabs}</nav>
</div>${o.poll ? POLL(o.poll) : ''}${o.script ?? ''}</body></html>`;
}

// ---------- sign-in ----------
export function loginPage(opts: { sent?: boolean; error?: string; email?: string } = {}): string {
  const inner = opts.sent
    ? `<h1>Check your email</h1><p>${opts.error ? esc(opts.error) : 'If that address has access, a 6-digit code and a sign-in link are on their way.'}</p>
<form method="post" action="/console/code"><input type="hidden" name="email" value="${esc(opts.email ?? '')}">
<input name="code" required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="123 456" style="width:100%;font:inherit;font-size:22px;letter-spacing:.2em;text-align:center;padding:10px 12px;border:1px solid var(--line);border-radius:8px;margin-bottom:10px">
<button class="btn primary full">Sign in</button></form><p style="margin:14px 0 0;font-size:13px">Or tap the link in the email. <a href="/console/login">Use a different email</a></p>`
    : `<h1>Sign in</h1><p>${opts.error ? esc(opts.error) : "We'll email you a one-time sign-in link."}</p>
<form method="post" action="/console/login"><input type="email" name="email" required placeholder="you@company.com" autocomplete="email"><button class="btn primary full">Email me a link</button></form>`;
  return `${head('Sign in')}<body><div class="auth"><div class="box">${BRAND}${inner}</div></div></body></html>`;
}

/** The emailed link opens this; the POST (not the GET) signs in, so mail scanners can't use up the link. */
export function confirmPage(token: string): string {
  return `${head('Sign in')}<body><div class="auth"><div class="box">${BRAND}<h1>Sign in to Rally Crew</h1><p>Tap continue to finish signing in on this device.</p>
<form method="post" action="/console/auth"><input type="hidden" name="t" value="${esc(token)}"><button class="btn primary full">Continue</button></form></div></div></body></html>`;
}

// ---------- one client's conversations ----------
export type ClientTab = 'conversations' | 'agents' | 'costs' | 'people';
export interface ClientRef { slug: string; name: string }

/** Back to the clients list (operators), the client's name, and its tabs. */
export function clientHead(c: ClientRef, tab: ClientTab, v: Viewer, h: 'h1' | 'h2' = 'h1'): string {
  const base = `/console/clients/${encodeURIComponent(c.slug)}`;
  const tabs: [ClientTab, string, string][] = [['conversations', base, 'Conversations'], ['agents', `${base}/agents`, 'Agents'], ['people', `${base}/people`, 'People']];
  if (v.operator) tabs.splice(2, 0, ['costs', `${base}/costs`, 'Costs']);
  return `${v.operator ? `<a class="crumb" href="/console/clients">${ic('back')}Clients</a>` : ''}<${h} class="serif" style="font-size:28px;line-height:1.1;margin:0 0 10px">${esc(c.name)}</${h}>
<nav class="ctabs">${tabs.map(([k, href, label]) => `<a href="${href}" class="${k === tab ? 'on' : ''}">${label}</a>`).join('')}</nav>`;
}

export interface ListOpts { client: ClientRef; attention: boolean; agent?: string; agents: { slug: string; persona: string | null }[]; now?: Date; tz?: string; activeKey?: string; user: Viewer }
export const needsAttention = (r: InboxRow) => r.pending > 0 || r.flags > 0 || r.escalations > 0 || r.held > 0;

function listHtml(rows: InboxRow[], o: ListOpts): string {
  const tz = o.tz ?? 'America/Toronto';
  const shown = rows.filter((r) => (!o.attention || needsAttention(r)) && (!o.agent || r.agentSlug === o.agent));
  const q = (attention: boolean, agent?: string) => {
    const p = new URLSearchParams({ ...(attention ? { attention: '1' } : {}), ...(agent ? { agent } : {}) }).toString();
    return `/console/clients/${encodeURIComponent(o.client.slug)}${p ? `?${p}` : ''}`;
  };
  const flagged = rows.filter(needsAttention).length;
  // A client has a handful of agents at most, so these chips stay short.
  const chips = o.agents.length > 1
    ? `<div class="chips">${o.agents.map((a) => `<a href="${q(o.attention, o.agent === a.slug ? undefined : a.slug)}" class="${o.agent === a.slug ? 'on' : ''}">${esc(a.persona ?? a.slug)}</a>`).join('')}</div>` : '';
  const items = shown.map((r) => {
    const who = r.personName ?? displayAddr(r.counterpart);
    const pills = [
      r.escalations ? `<span class="pill bad">${ic('alert')}Escalated</span>` : '',
      r.pending ? `<span class="pill warn">${ic('clock')}${r.pending} awaiting approval</span>` : '',
      r.flags ? `<span class="pill warn">${ic('flag')}${plural(r.flags, 'flag')}</span>` : '',
      r.held ? `<span class="pill">${ic('pause')}Not answered</span>` : '',
      r.learned ? `<span class="pill violet">${ic('book')}${r.learned} learned</span>` : '',
      r.observed ? `<span class="pill">${ic('eye')}CC'd</span>` : '',
    ].join('');
    const text = (r.lastBody ?? '').replace(/^\[CC'd for your information[^\]]*\]\s*/, '').replace(/\s+/g, ' ').slice(0, 140);
    const last = r.lastBody ? `${r.lastDirection === 'out' ? `${esc(r.persona ?? 'Agent')}: ` : ''}${esc(text)}` : '';
    return `<a class="row${o.activeKey === r.firstConversationId ? ' on' : ''}" href="/console/c/${esc(r.firstConversationId)}">${avatar(who)}<div class="body">
<div class="top"><span class="name">${esc(who)}</span><span class="time">${esc(fmtTime(r.lastAt, tz, o.now))}</span></div>
<div class="sub">${r.channels.map((c) => ic(channelIcon(c))).join('')}<span>${esc(r.roles ?? 'Unknown contact')}</span>${o.agents.length > 1 ? `<span>· ${esc(r.persona ?? r.agentSlug)}</span>` : ''}</div>
<div class="snip">${last}</div>${pills ? `<div class="flags">${pills}</div>` : ''}</div></a>`;
  }).join('');
  return `<section class="list"><div class="lhead">${clientHead(o.client, 'conversations', o.user)}
<div class="seg"><a href="${q(false, o.agent)}" class="${o.attention ? '' : 'on'}">All</a><a href="${q(true, o.agent)}" class="${o.attention ? 'on' : ''}">Needs attention${flagged ? ` (${flagged})` : ''}</a></div>${chips}</div>
<div class="rows">${items || `<div class="none">${o.attention ? 'Nothing needs your attention.' : 'No conversations yet.'}</div>`}</div></section>`;
}

const listVersion = (rows: InboxRow[]) => rows.slice(0, 30).map((r) => `${r.firstConversationId}:${r.lastAt.getTime()}:${r.pending}${r.flags}${r.escalations}${r.held}${r.learned}`).join('|');

/** A client's conversations: the list, and on wide screens an empty pane beside it. */
export function clientConversationsPage(rows: InboxRow[], o: ListOpts & { attentionCount?: number }): string {
  const empty = `<section class="detail"><div class="empty">${ic('chat')}<div>Select a conversation</div></div></section>`;
  return shell(o.client.name, listHtml(rows, o) + empty, { nav: 'clients', user: o.user, version: listVersion(rows), attention: o.attentionCount, poll: 30000 });
}

// ---------- conversation ----------
export type Tab = 'texts' | 'email' | 'activity';
type Tone = '' | 'warn' | 'bad' | 'ok' | 'violet';

/** One line for something the agent did behind the scenes. */
export function eventInfo(action: string, d: Record<string, unknown>, tz: string): { text: string; icon: string; tone: Tone } {
  const s = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : '');
  switch (action) {
    case 'escalate_to_owner': return { text: `${d.urgent ? 'Urgent: escalated' : 'Escalated'} to the owner: ${s('summary')}`, icon: 'alert', tone: 'bad' };
    case 'escalation_undelivered': return { text: `Escalation couldn't be delivered (no reachable owner): ${s('summary')}`, icon: 'alert', tone: 'bad' };
    case 'request_approval': return { text: `Asked for approval${s('code') ? ` ${s('code')}` : ''}: ${s('summary')}`, icon: 'clock', tone: 'warn' };
    case 'approval_decided': return { text: `Approval ${s('code')} ${s('status')}${s('note') ? `: ${s('note')}` : ''}`, icon: s('status') === 'approved' ? 'check' : 'x', tone: s('status') === 'approved' ? 'ok' : 'bad' };
    case 'approval_edited': return { text: `Approval ${s('code')} edited (now ${s('new_code')}): ${s('instruction')}`, icon: 'edit', tone: 'warn' };
    case 'approval_expired': return { text: `Approval ${s('code')} expired without an answer`, icon: 'clock', tone: 'bad' };
    case 'inbound_held': return { text: `Not answered: the agent is in ${s('status') || 'setup'} mode`, icon: 'pause', tone: 'warn' };
    case 'message_deferred': return { text: `Held for quiet hours${s('send_after') ? ` until ${fmtTime(new Date(s('send_after')), tz)}` : ''}`, icon: 'moon', tone: '' };
    case 'email_observed': return { text: `CC'd on an email: read it for context, didn't reply`, icon: 'eye', tone: '' };
    case 'draft_superseded': return { text: 'Reply dropped: a newer message arrived first', icon: 'minus', tone: '' };
    case 'onboarding_submitted': return { text: `Onboarding finished: ${String(d.updates ?? 0)} item(s) sent for approval`, icon: 'list', tone: 'ok' };
    case 'no_reply': return { text: `No reply needed${s('reason') ? `: ${s('reason')}` : ''}`, icon: 'minus', tone: '' };
    default: return { text: action, icon: 'activity', tone: '' };
  }
}
/** Plain text of an event. */
export const eventText = (action: string, d: Record<string, unknown>, tz: string) => eventInfo(action, d, tz).text;

function updateInfo(u: TimelineUpdate): { text: string; icon: string; tone: Tone } {
  const status = ({ staged: 'noted for the onboarding review', pending: 'waiting for YES', applied: 'saved', rejected: 'discarded', expired: 'expired' } as Record<string, string>)[u.status] ?? u.status;
  return { text: `Learned: ${describeUpdate({ kind: u.updateKind as 'fact', payload: u.payload as never })} (${status})`, icon: 'book', tone: 'violet' };
}

function feedbackHtml(t: Timeline, m: TimelineMessage): string {
  const given = m.feedback.map((f) => `<div class="fbk${f.kind === 'teach' ? ' teach' : ''}">${f.kind === 'flag' ? `${ic('flag')} ` : `${ic('book')} Taught: `}${esc(f.note)} <span style="opacity:.7">· ${esc(f.author)}${f.status === 'resolved' ? ', resolved' : ''}</span></div>`).join('');
  if (m.direction !== 'out') return given;
  return `${given}<details class="fb"><summary>Give feedback</summary><div class="fbform">
<form method="post" action="/console/m/${esc(m.id)}/flag"><label>${ic('flag')} Flag this reply</label><textarea name="note" rows="2" required placeholder="What should be better? e.g. too long, should have escalated"></textarea><button class="btn">Flag for review</button></form>
<form method="post" action="/console/m/${esc(m.id)}/teach"><label>${ic('book')} Teach ${esc(t.persona ?? 'the agent')} a fact</label><textarea name="fact" rows="2" required placeholder="The correct fact, saved to knowledge now"></textarea><button class="btn">Save to knowledge</button></form>
</div></details>`;
}

const attachmentsHtml = (m: TimelineMessage) =>
  m.attachments.map((a) => `<a class="att" href="/console/a/${esc(a.id)}" target="_blank" rel="noopener">${ic('clip')}${esc(a.filename)} <span style="opacity:.7">${Math.max(1, Math.round(a.size / 1024))} KB</span></a>`).join('');

const themName = (t: Timeline) => t.personName ?? displayAddr(t.counterparts[0] ?? 'Them');

/** The text thread: one chat, read top to bottom, with behind-the-scenes notes inline. */
function textsPane(t: Timeline, now?: Date): string {
  const tz = t.timezone;
  const items = t.items.filter((i) => (i.kind === 'message' && i.channel !== 'email') || (i.kind === 'event' && i.channel !== null && i.channel !== 'email'));
  if (!items.some((i) => i.kind === 'message')) return `<div class="empty">${ic('chat')}<div>No text messages with ${esc(themName(t))}.</div></div>`;
  let day = '', lastDir = '', html = '';
  for (const it of items) {
    const d = dayLabel(it.at, tz, now);
    if (d !== day) { html += `<div class="day">${esc(d)}</div>`; day = d; lastDir = ''; }
    if (it.kind === 'event') {
      const e = eventInfo(it.action, it.detail, tz);
      html += `<div class="sys ${e.tone === 'bad' || e.tone === 'warn' ? e.tone : ''}"><span>${ic(e.icon)}${esc(e.text)} · ${esc(clock(it.at, tz))}</span></div>`;
      lastDir = '';
      continue;
    }
    if (it.kind !== 'message') continue;
    if (it.direction !== lastDir) html += `<div class="msg ${it.direction}"><div class="who-l">${esc(it.direction === 'out' ? (t.persona ?? 'Agent') : themName(t))}</div></div>`;
    lastDir = it.direction;
    html += `<div class="msg ${it.direction}" id="m-${esc(it.id)}"><div class="bub">${esc(it.body)}${attachmentsHtml(it)}</div><div class="meta">${esc(clock(it.at, tz))}</div>${feedbackHtml(t, it)}</div>`;
  }
  return `<div class="wrap">${html}</div>`;
}

const normSubject = (s: string) => s.replace(/^\s*((re|fw|fwd|aw)\s*:\s*)+/i, '').trim();

/** Inbound bodies carry a CC note and the subject for the agent; the card shows those in its header instead. */
export function cleanEmailBody(m: Pick<TimelineMessage, 'body' | 'attachments'>): { body: string; observed: boolean; quoted: string } {
  let body = m.body, observed = false;
  if (body.startsWith("[CC'd for your information")) { observed = true; body = body.replace(/^\[CC'd for your information[^\]]*\]\s*/, ''); }
  body = body.replace(/^Subject: .*\n+/, '');
  if (m.attachments.length) body = body.replace(/\n*\[Attached: [^\]]*\]\s*$/, '');
  const q = body.search(/\n(On .{5,200}wrote:|-{2,} ?Original Message ?-{2,}|>[^\n]*)\s*\n/);
  return q > 0 ? { body: body.slice(0, q).trimEnd(), observed, quoted: body.slice(q).trim() } : { body: body.trim(), observed, quoted: '' };
}

/** Emails grouped into threads by subject, newest thread first, each email as a card. */
function emailPane(t: Timeline, now?: Date): string {
  const tz = t.timezone;
  const mails = t.items.filter((i): i is TimelineMessage => i.kind === 'message' && i.channel === 'email');
  if (!mails.length) return `<div class="empty">${ic('mail')}<div>No emails with ${esc(themName(t))}.</div></div>`;
  const persona = t.persona ?? 'Agent';
  // Replies sent before subjects were saved belong to the thread they answered.
  const threads = new Map<string, { subject: string; mails: TimelineMessage[] }>();
  let lastKey = '';
  for (const m of mails) {
    const subject = m.subject ? normSubject(m.subject) : '';
    const key = subject ? subject.toLowerCase() : m.direction === 'out' && lastKey ? lastKey : `none-${m.id}`;
    if (!threads.has(key)) threads.set(key, { subject: subject || (m.direction === 'out' ? `Email from ${persona}` : '(no subject)'), mails: [] });
    threads.get(key)!.mails.push(m);
    if (m.direction === 'in' || subject) lastKey = key;
  }
  const html = [...threads.values()].sort((a, b) => b.mails.at(-1)!.at.getTime() - a.mails.at(-1)!.at.getTime()).map((th) => {
    const cards = th.mails.map((m) => {
      const c = cleanEmailBody(m);
      const out = m.direction === 'out';
      const addr = t.threads.find((x) => x.conversationId === m.conversationId)?.counterpart ?? '';
      const name = out ? persona : (m.fromName || t.personName || addr || 'Sender');
      const fromLine = `${esc(name)}${!out && addr ? ` <span class="addr">&lt;${esc(addr)}&gt;</span>` : ''}`;
      const toLine = out ? `to ${esc(t.personName ?? addr)}${t.personName && addr ? ` &lt;${esc(addr)}&gt;` : ''}` : `to ${esc(persona)}`;
      const foot = attachmentsHtml(m) + feedbackHtml(t, m);
      return `<article class="mail ${m.direction}" id="m-${esc(m.id)}"><div class="mhead">${avatar(name, { photo: out ? `/p/${t.agentId}/avatar.jpg` : undefined })}
<div><div class="from">${fromLine}</div><div class="to">${toLine}</div></div>
<div class="when">${esc(fmtTime(m.at, tz, now))}${c.observed ? `<div style="margin-top:4px"><span class="pill">${ic('eye')}CC'd · read only</span></div>` : ''}</div></div>
<div class="mbody">${c.body ? esc(c.body) : '<span style="color:var(--faint)">(no text)</span>'}${c.quoted ? `<details><summary>Show quoted text</summary><div class="quoted">${esc(c.quoted)}</div></details>` : ''}</div>
${foot ? `<div class="mfoot">${foot}</div>` : ''}</article>`;
    }).join('');
    const people = [...new Set(th.mails.map((m) => (m.direction === 'out' ? persona : (m.fromName || t.personName || 'Sender'))))];
    return `<section class="thread"><h3>${esc(th.subject)}</h3><div class="tm">${plural(th.mails.length, 'email')} · ${esc(people.join(', '))}</div>${cards}</section>`;
  }).join('');
  return `<div class="wrap">${html}</div>`;
}

/** Everything the agent did behind the scenes, newest first. */
function activityPane(t: Timeline, now?: Date): string {
  const tz = t.timezone;
  const rows = t.items.filter((i): i is TimelineEvent | TimelineUpdate => i.kind !== 'message').reverse();
  const given = t.items.filter((i): i is TimelineMessage => i.kind === 'message').flatMap((m) => m.feedback.map((f) => ({ f, m })));
  if (!rows.length && !given.length) return `<div class="empty">${ic('activity')}<div>Nothing behind the scenes yet.</div></div>`;
  const evs = rows.map((it) => {
    const e = it.kind === 'event' ? eventInfo(it.action, it.detail, tz) : updateInfo(it);
    const ch = it.kind === 'event' && it.channel ? `<span class="pill">${ic(channelIcon(it.channel))}${channelName(it.channel)}</span>` : '';
    return `<div class="ev ${e.tone}"><span class="dot">${ic(e.icon)}</span><div class="t">${esc(e.text)}</div><div class="s">${esc(fmtTime(it.at, tz, now))}${ch}</div></div>`;
  }).join('');
  const fb = given.map(({ f, m }) => `<div class="ev ${f.kind === 'flag' ? 'warn' : 'violet'}"><span class="dot">${ic(f.kind === 'flag' ? 'flag' : 'book')}</span><div class="t">${f.kind === 'flag' ? 'Flagged' : 'Taught'} by ${esc(f.author)}: ${esc(f.note)}</div><div class="s">on “${esc(m.body.slice(0, 80))}${m.body.length > 80 ? '…' : ''}”${f.status === 'resolved' ? ' · resolved' : ''}</div></div>`).join('');
  return `<div class="wrap"><div class="tl">${evs}${fb}</div></div>`;
}

export function defaultTab(t: Timeline): Tab {
  const last = t.items.filter((i): i is TimelineMessage => i.kind === 'message').at(-1);
  return last?.channel === 'email' ? 'email' : 'texts';
}

export function conversationPage(t: Timeline, o: ListOpts & { rows: InboxRow[]; conversationId: string; tab?: Tab; attentionCount?: number }): string {
  const tab = o.tab ?? defaultTab(t);
  const msgs = t.items.filter((i): i is TimelineMessage => i.kind === 'message');
  const nTexts = msgs.filter((m) => m.channel !== 'email').length;
  const nEmail = msgs.length - nTexts;
  const nAct = t.items.length - msgs.length;
  const name = themName(t);
  const clientUrl = `/console/clients/${encodeURIComponent(t.clientSlug)}`;
  const tabLink = (k: Tab, icon: string, label: string, n: number) =>
    `<a href="/console/c/${esc(o.conversationId)}?tab=${k}" class="${tab === k ? 'on' : ''}">${ic(icon)}${label}<span class="n">${n}</span></a>`;
  const contact = [
    t.phone ? `<span>${ic('phone')}${esc(prettyPhone(t.phone))}</span>` : '',
    ...t.emails.map((e) => `<span>${ic('mail')}${esc(e)}</span>`),
    ...(!t.phone && !t.emails.length ? t.counterparts.map((c) => `<span>${ic(c.includes('@') ? 'mail' : 'phone')}${esc(displayAddr(c))}</span>`) : []),
    `<span>with <a href="${clientUrl}/agents/${encodeURIComponent(t.agentSlug)}">${esc(t.persona ?? 'agent')}</a></span>`,
  ].join('');
  const roles = (t.roles ?? '').split(', ').filter(Boolean).map((r) => `<span class="pill blue" style="vertical-align:2px">${esc(r)}</span>`).join(' ');
  const pane = tab === 'email' ? emailPane(t, o.now) : tab === 'activity' ? activityPane(t, o.now) : textsPane(t, o.now);
  const detail = `<section class="detail"><header class="dhead"><div class="who"><a class="back" href="${clientUrl}" aria-label="Back to ${esc(o.client.name)}">${ic('back')}</a>${avatar(name)}
<div><h2>${esc(name)} ${roles}</h2><div class="contact">${contact}</div></div></div>
<nav class="tabs">${tabLink('texts', 'chat', 'Texts', nTexts)}${tabLink('email', 'mail', 'Email', nEmail)}${tabLink('activity', 'activity', 'Activity', nAct)}</nav></header>
<div class="pane ${tab}">${pane}</div></section>`;
  const version = `${t.items.length}:${t.items.at(-1)?.at.getTime() ?? 0}:${msgs.reduce((n, m) => n + m.feedback.length, 0)}`;
  const scroll = tab === 'texts' ? `<script>(()=>{const p=document.querySelector('.pane.texts');if(p)p.scrollTop=p.scrollHeight;if(innerWidth<=860)scrollTo(0,document.body.scrollHeight)})()</script>` : '';
  return shell(name, listHtml(o.rows, { ...o, activeKey: o.conversationId }) + detail, {
    nav: 'clients', user: o.user, version, attention: o.attentionCount, detail: true, poll: 15000, script: scroll,
  });
}

export const MANIFEST = JSON.stringify({
  name: 'Rally Crew console', short_name: 'Rally Crew', start_url: '/console', scope: '/console', display: 'standalone',
  background_color: '#fbfcfd', theme_color: '#fbfcfd', icons: [{ src: '/console/icon-rc2-180.png', sizes: '180x180', type: 'image/png' }, { src: '/console/icon-rc2-512.png', sizes: '512x512', type: 'image/png' }],
});
