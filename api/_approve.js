import crypto from "crypto";
import { getClientIp } from "./_ratelimit.js";
/* api/_approve.js — אישור עיצוב לפני ייצור (2026-12-30). נקרא מתוך transform.js, כי מכסת הפונקציות כמעט מלאה.
   דף מנהל:  GET  /api/transform?job=approve   (נפתח עם TRACK_ADMIN_CODE)
   דף לקוח:  /pages/design-approval?d=<id> בחנות, קורא ל-POST /api/transform.
   פעולות מנהל: approve-create, approve-list, approve-delete. פעולות לקוח: approve-view, approve-answer.
   הכל נשמר באחסון פרטי ב-Supabase: record.json ותמונות. אין גישה ל-Printify, לתשלומים או להזמנות. */

const SB = () => String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const KEY = () => process.env.SUPABASE_SERVICE_KEY || "";
const BUCKET = "design-approvals";
const PAGE = "https://elronprint.co.il/pages/design-approval?d=";
const ID = /^[0-9a-z]{8,10}-[0-9a-f]{32}$/;
const IMG = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;

let badCodes = [];
export function codeState(code) {
  const real = String(process.env.TRACK_ADMIN_CODE || "").trim();
  if (real.length < 8) return "unset";
  const now = Date.now();
  badCodes = badCodes.filter((t) => now - t < 600000);
  if (badCodes.length >= 10) return "locked";
  const h = (v) => crypto.createHash("sha256").update(v).digest();
  if (crypto.timingSafeEqual(h(real), h(String(code || "").trim()))) return "ok";
  badCodes.push(now);
  return "bad";
}

const hits = new Map();
function tooMany(req) {
  const now = Date.now(), ip = getClientIp(req);
  if (hits.size > 5000) hits.clear();
  const a = (hits.get(ip) || []).filter((t) => now - t < 600000);
  a.push(now);
  hits.set(ip, a);
  return a.length > 60;
}

function sb(path, opt = {}) {
  if (!SB() || !KEY()) throw new Error("NO_STORAGE");
  return fetch(SB() + "/storage/v1/" + path, {
    ...opt,
    headers: { apikey: KEY(), Authorization: "Bearer " + KEY(), ...(opt.headers || {}) },
  });
}
const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

async function put(path, data, type, again) {
  const r = await sb("object/" + BUCKET + "/" + path, {
    method: "POST",
    headers: { "Content-Type": type, "x-upsert": "true", "cache-control": "max-age=0" },
    body: data,
  });
  if (r.ok) return;
  const t = await r.text();
  if (!again && /bucket/i.test(t) && /not.?found/i.test(t)) {
    const b = await sb("bucket", json("POST", { id: BUCKET, name: BUCKET, public: false }));
    if (!b.ok && b.status !== 409) throw new Error("bucket -> " + b.status);
    return put(path, data, type, true);
  }
  throw new Error("save -> " + r.status);
}
async function read(id) {
  const r = await sb("object/" + BUCKET + "/" + id + "/record.json?t=" + Date.now(), { cache: "no-store" });
  if (r.ok) return r.json();
  if (r.status === 400 || r.status === 404) return null;
  throw new Error("read -> " + r.status);
}
const write = (rec) => put(rec.id + "/record.json", JSON.stringify(rec), "application/json");
async function list(prefix, limit) {
  const r = await sb("object/list/" + BUCKET, json("POST", { prefix, limit, sortBy: { column: "name", order: "desc" } }));
  if (r.status === 400 || r.status === 404) return [];
  if (!r.ok) throw new Error("list -> " + r.status);
  const a = await r.json();
  return Array.isArray(a) ? a : [];
}
async function link(path) {
  const r = await sb("object/sign/" + BUCKET + "/" + path, json("POST", { expiresIn: 3600 }));
  if (!r.ok) throw new Error("sign -> " + r.status);
  const d = await r.json();
  return SB() + "/storage/v1" + (d.signedURL || d.signedUrl);
}
const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u0009\u000b-\u001f]/g, " ").trim().slice(0, n);
const err = (res, s, error) => res.status(s).json({ error });

export async function handleApprove(req, res, body) {
  res.setHeader("Cache-Control", "no-store");
  try {
    const a = body.action;
    if (a === "approve-view" || a === "approve-answer") {
      if (tooMany(req)) return err(res, 429, "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.");
      return await customer(res, body, a);
    }
    const s = codeState(body.code);
    if (s === "unset") return err(res, 503, "קוד מנהל עוד לא הוגדר בשרת.");
    if (s === "locked") return err(res, 403, "יותר מדי ניסיונות. נסה שוב בעוד 10 דקות.");
    if (s !== "ok") return err(res, 403, "קוד מנהל שגוי.");
    if (a === "approve-create") return await create(res, body);
    if (a === "approve-list") return await listAll(res);
    if (a === "approve-delete") return await remove(res, body);
    return err(res, 400, "פעולה לא מוכרת.");
  } catch (e) {
    console.error("[approve]", String(e && e.message ? e.message : e));
    return err(res, 502, "משהו השתבש בשמירה. נסו שוב בעוד רגע.");
  }
}

async function create(res, body) {
  const order = clean(body.order, 20).replace(/^#/, ""), name = clean(body.name, 40);
  if (!/^[0-9A-Za-z-]{1,20}$/.test(order)) return err(res, 400, "חסר מספר הזמנה.");
  const imgs = [["front", body.front], ["back", body.back]].filter((x) => x[1]);
  if (!imgs.length) return err(res, 400, "צריך לבחור לפחות תמונה אחת.");
  for (const x of imgs) if (typeof x[1] !== "string" || x[1].length > 2100000 || !IMG.test(x[1])) return err(res, 400, "התמונה לא תקינה או גדולה מדי.");
  let rec = null;
  if (body.id) {
    if (!ID.test(String(body.id)) || !(rec = await read(body.id))) return err(res, 404, "הקישור לא נמצא.");
    if (rec.status === "approved") return err(res, 409, "הלקוח כבר אישר. לעיצוב אחר צור קישור חדש.");
  }
  const now = new Date().toISOString();
  if (!rec) rec = { id: Date.now().toString(36) + "-" + crypto.randomBytes(16).toString("hex"), created: now, version: 0, log: [] };
  rec.version += 1;
  rec.images = [];
  for (const [side, data] of imgs) {
    const file = "v" + rec.version + "-" + side + ".jpg";
    await put(rec.id + "/" + file, Buffer.from(data.split(",")[1], "base64"), "image/jpeg");
    rec.images.push({ side, file });
  }
  rec.order = order; rec.name = name; rec.status = "pending"; rec.sent = now;
  rec.log.push({ at: now, what: "sent", version: rec.version });
  await write(rec);
  return res.status(200).json({ id: rec.id, url: PAGE + rec.id, version: rec.version, name, order });
}

async function listAll(res) {
  const ids = (await list("", 40)).map((x) => x.name).filter((n) => ID.test(n));
  const recs = await Promise.all(ids.map((i) => read(i).catch(() => null)));
  return res.status(200).json({ items: recs.filter(Boolean).map((r) => ({ id: r.id, url: PAGE + r.id, order: r.order, name: r.name, status: r.status, version: r.version, log: r.log })) });
}

async function remove(res, body) {
  if (!ID.test(String(body.id || ""))) return err(res, 400, "קישור לא תקין.");
  const files = (await list(body.id + "/", 100)).map((x) => body.id + "/" + x.name);
  if (files.length) {
    const r = await sb("object/" + BUCKET, json("DELETE", { prefixes: files }));
    if (!r.ok) throw new Error("delete -> " + r.status);
  }
  return res.status(200).json({ ok: true });
}

async function customer(res, body, action) {
  const id = String(body.id || "");
  const rec = ID.test(id) ? await read(id) : null;
  if (!rec) return err(res, 404, "הקישור לא נמצא. בקשו מאיתנו קישור חדש.");
  if (action === "approve-answer") {
    if (rec.status !== "pending") return res.status(409).json({ error: "כבר קיבלנו תשובה לעיצוב הזה.", status: rec.status });
    if (Number(body.version) !== rec.version) return res.status(409).json({ error: "העיצוב עודכן בינתיים. רעננו את הדף כדי לראות אותו.", status: "changed" });
    const yes = body.answer === "approve", note = clean(body.note, 1000);
    if (!yes && body.answer !== "fix") return err(res, 400, "תשובה לא תקינה.");
    if (!yes && !note) return err(res, 400, "כתבו מה צריך לתקן.");
    rec.status = yes ? "approved" : "fix";
    rec.log.push({ at: new Date().toISOString(), what: rec.status, version: rec.version, note: yes ? "" : note });
    await write(rec);
    return res.status(200).json({ status: rec.status, order: rec.order });
  }
  const images = await Promise.all(rec.images.map(async (i) => ({ side: i.side, url: await link(rec.id + "/" + i.file) })));
  const last = rec.log[rec.log.length - 1];
  return res.status(200).json({ order: rec.order, name: rec.name, status: rec.status, version: rec.version, images, at: last.at, note: last.note || "" });
}

export function approvePage(res) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(ADMIN);
}

const ADMIN = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>אישור עיצוב</title>
<style>*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#141414;color:#efecec;font:16px/1.6 Arial,sans-serif;padding:20px}
main{max-width:560px;margin:auto}h1{font-size:24px;margin:0 0 12px}h2{font-size:18px;margin:28px 0 10px}
label{display:block;margin:0 0 12px;font-weight:700}input{display:block;width:100%;font:inherit;padding:12px;margin-top:4px;border-radius:8px;background:#1f1f1f;color:#fff;border:1px solid #777}
button,.b{display:block;width:100%;font:inherit;font-weight:700;padding:13px;border-radius:8px;border:1px solid #777;background:#1f1f1f;color:#fff;margin:0 0 10px;text-align:center;text-decoration:none;cursor:pointer}
.g{background:#00fc25;color:#111;border-color:#00fc25}button:disabled{opacity:.5}:focus-visible{outline:3px solid #fff;outline-offset:2px}
.c{border:1px solid #444;border-radius:10px;padding:14px;margin:0 0 12px;overflow-wrap:anywhere}.c p{margin:0 0 8px}.approved{border-color:#00fc25}.fix{border-color:#ffb020}
.r{display:flex;gap:8px;flex-wrap:wrap}.r>*{flex:1 1 130px;margin:0;padding:10px;font-size:15px}#m{min-height:26px;font-weight:700}.n{white-space:pre-wrap;background:#1f1f1f;padding:10px;border-radius:8px}</style></head><body><main><h1>אישור עיצוב לפני ייצור</h1>
<form id="login"><label>קוד מנהל<input id="code" type="password" autocomplete="off" required></label><button class="g">כניסה</button></form>
<div id="app" hidden><form id="f"><h2 id="t">קישור חדש ללקוח</h2>
<label>מספר הזמנה<input id="order" inputmode="numeric" maxlength="20" required></label>
<label>שם פרטי של הלקוח (לא חובה)<input id="name" maxlength="40"></label>
<label>תמונה מקדימה<input id="front" type="file" accept="image/*"></label>
<label>תמונה מאחור<input id="back" type="file" accept="image/*"></label>
<button class="g" id="go">צור קישור</button><button type="button" id="x" hidden>ביטול</button></form></div>
<p id="m" role="status"></p><div id="done" class="c approved" hidden></div>
<div id="lst" hidden><h2>הקישורים האחרונים</h2><button type="button" id="ref">רענן</button><div id="items"></div></div></main><script>
(function(){var $=function(i){return document.getElementById(i)},upd=null;
function say(t){$("m").textContent=t}
function el(t,c,x){var e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e}
function api(b){b.code=$("code").value;return fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)})
.then(function(r){return r.json().catch(function(){return{error:"אין תשובה מהשרת. נסה שוב."}})},function(){return{error:"אין חיבור. נסה שוב."}}).then(function(d){if(d.error)throw new Error(d.error);return d})}
var got={front:null,back:null};
function rd(f,how){return new Promise(function(ok,no){var r=new FileReader();r.onload=function(){ok(r.result)};r.onerror=function(){no(r.error||new Error("read"))};r[how](f)})}
function img(src){return new Promise(function(ok,no){var i=new Image();i.onload=function(){ok({s:i,w:i.naturalWidth,h:i.naturalHeight})};i.onerror=function(){no(new Error("decode"))};i.src=src})}
function kind(a){var h=Array.prototype.map.call(new Uint8Array(a.slice(0,12)),function(x){return("0"+x.toString(16)).slice(-2)}).join("");
return h.indexOf("89504e47")===0?"image/png":h.indexOf("ffd8")===0?"image/jpeg":h.indexOf("52494646")===0?"image/webp":h.slice(8,16)==="66747970"?"image/heic":""}
function load1(side){var f=$(side).files[0];got[side]=null;if(!f)return;got[side]=rd(f,"readAsArrayBuffer").then(function(a){return{a:a,name:f.name}},function(e){return{bad:e&&e.name||"read"}})}
["front","back"].forEach(function(s){$(s).onchange=function(){load1(s);say("")}});
function pic(side){if(!$(side).files[0])return Promise.resolve("");if(!got[side])load1(side);return got[side].then(function(g){
if(g.bad||!g.a.byteLength){got[side]=null;throw new Error("הטלפון לא נתן לקרוא את הקובץ ("+(g.bad||"ריק")+"). אם התמונה שמורה רק בענן, הורד אותה לטלפון ובחר שוב.")}
var t=kind(g.a),bl=new Blob([g.a],{type:t||"image/png"}),u=URL.createObjectURL(bl);
return img(u).catch(function(){return createImageBitmap(bl).then(function(m){return{s:m,w:m.width,h:m.height}})}).catch(function(){return createImageBitmap(bl,{resizeWidth:1200,resizeQuality:"high"}).then(function(m){return{s:m,w:m.width,h:m.height}})}).catch(function(){return rd(bl,"readAsDataURL").then(img)})
.catch(function(){throw new Error("הדפדפן לא מצליח לפתוח את התמונה (סוג: "+(t||"לא מוכר")+", "+(g.a.byteLength/1048576).toFixed(1)+"MB). נסה צילום מסך של התמונה.")})
.then(function(o){URL.revokeObjectURL(u);var s=Math.min(1,1600/Math.max(o.w,o.h)),d="";
for(var k=0;k<6;k++){var c=document.createElement("canvas");c.width=Math.max(1,Math.round(o.w*s));c.height=Math.max(1,Math.round(o.h*s));
var x=c.getContext("2d");x.fillStyle="#fff";x.fillRect(0,0,c.width,c.height);x.drawImage(o.s,0,0,c.width,c.height);d=c.toDataURL("image/jpeg",.88);if(d.length<1900000)break;s*=.8}
if(d.indexOf("data:image/jpeg")!==0)throw new Error("הדפדפן לא הצליח להקטין את התמונה. נסה צילום מסך של התמונה.");return d})})}
function text(o){return "היי"+(o.name?" "+o.name:"")+", העיצוב להזמנה "+o.order+" מוכן. בקישור רואים איך החולצה תיראה, ואפשר לאשר או לכתוב מה לתקן. נתחיל בייצור רק אחרי האישור שלך:\\n"+o.url}
function acts(o){var r=el("div","r"),w=el("a","b g","שלח בוואטסאפ");w.href="https://wa.me/?text="+encodeURIComponent(text(o));w.target="_blank";w.rel="noopener";r.appendChild(w);
var c=el("button","","העתק קישור");c.type="button";c.onclick=function(){(navigator.clipboard?navigator.clipboard.writeText(o.url):Promise.reject()).then(function(){c.textContent="הועתק"},function(){prompt("העתק מכאן",o.url)})};r.appendChild(c);return r}
var S={pending:"⏳ ממתין ללקוח",approved:"✅ הלקוח אישר",fix:"✏️ צריך תיקון"};
function reset(){upd=null;$("f").reset();got.front=got.back=null;$("t").textContent="קישור חדש ללקוח";$("go").textContent="צור קישור";$("x").hidden=true}
function load(){return api({action:"approve-list"}).then(function(d){var b=$("items");b.textContent="";if(!d.items.length)b.appendChild(el("p","","עוד אין קישורים."));
d.items.forEach(function(o){var c=el("div","c "+o.status),l=o.log[o.log.length-1];c.appendChild(el("p","","הזמנה "+o.order+(o.name?" · "+o.name:"")));
var p=el("p");p.appendChild(el("b","",S[o.status]));p.appendChild(document.createTextNode(" · "+new Date(l.at).toLocaleString("he-IL",{dateStyle:"short",timeStyle:"short"})+(o.version>1?" · גרסה "+o.version:"")));c.appendChild(p);
if(l.note)c.appendChild(el("p","n",l.note));var r=acts(o);
if(o.status!=="approved"){var e=el("button","","העלה גרסה מתוקנת");e.type="button";e.onclick=function(){reset();upd=o.id;$("order").value=o.order;$("name").value=o.name||"";$("t").textContent="גרסה מתוקנת להזמנה "+o.order;$("go").textContent="עדכן את הקישור";$("x").hidden=false;$("done").hidden=true;scrollTo(0,0)};r.appendChild(e)}
var q=el("button","","מחק"),sure=false;q.type="button";q.onclick=function(){if(!sure){sure=true;q.textContent="בטוח? לחץ שוב";setTimeout(function(){sure=false;q.textContent="מחק"},4000);return}q.disabled=true;api({action:"approve-delete",id:o.id}).then(load).catch(function(z){say(z.message);q.disabled=false})};r.appendChild(q);c.appendChild(r);b.appendChild(c)})})}
$("login").onsubmit=function(e){e.preventDefault();say("נכנס...");load().then(function(){$("login").hidden=true;$("app").hidden=$("lst").hidden=false;say("")}).catch(function(z){say(z.message)})};
$("ref").onclick=function(){say("מרענן...");load().then(function(){say("")}).catch(function(z){say(z.message)})};$("x").onclick=reset;
$("f").onsubmit=function(e){e.preventDefault();var a=$("front").files[0],b=$("back").files[0];if(!a&&!b)return say("בחר לפחות תמונה אחת.");$("go").disabled=true;say("שומר...");
pic("front").then(function(x){return pic("back").then(function(y){return[x,y]})}).then(function(p){return api({action:"approve-create",id:upd||undefined,order:$("order").value,name:$("name").value,front:p[0],back:p[1]})})
.then(function(o){reset();var d=$("done");d.textContent="";d.hidden=false;d.appendChild(el("p","",o.version>1?"הקישור עודכן. אותו קישור, עיצוב חדש:":"הקישור מוכן:"));var u=el("p","",o.url);u.dir="ltr";d.appendChild(u);d.appendChild(acts(o));say("");return load()}).catch(function(z){say(z.message)}).then(function(){$("go").disabled=false})}})();
</script></body></html>`;
