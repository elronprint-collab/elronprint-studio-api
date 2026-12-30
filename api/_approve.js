import crypto from "crypto";
import { getClientIp } from "./_ratelimit.js";
/* api/_approve.js — אישור עיצוב לפני ייצור (2026-12-30). נקרא מתוך transform.js, כי מכסת הפונקציות כמעט מלאה.
   דף מנהל:  GET  /api/transform?job=approve   (נפתח עם TRACK_ADMIN_CODE)
   דף לקוח:  /pages/design-approval?d=<id> בחנות, קורא ל-POST /api/transform.
   פעולות מנהל: approve-create, approve-list, approve-delete. פעולות לקוח: approve-view, approve-answer.
   הכל נשמר באחסון פרטי ב-Supabase: record.json ותמונות. 
   2026-12-30: approve-pull מושך את תמונות החולצות מהזמנה ב-Printify לפי מספר הזמנה. קריאה בלבד (GET):
   לכל שורה בהזמנה יש מוצר נסתר, והתמונה שלו נמצאת ב-images.printify.com/mockup/<מוצר>/<וריאנט>/<מצלמה>.
   הכתובת הזאת לא מתועדת אצל Printify, לכן נשמר עותק של כל תמונה ונשארה גם העלאה ידנית. */

const SB = () => String(process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const KEY = () => process.env.SUPABASE_SERVICE_KEY || "";
const BUCKET = "design-approvals";
const PAGE = "https://elronprint.co.il/pages/design-approval?d=";
const ID = /^[0-9a-z]{8,10}-[0-9a-f]{32}$/;
const IMG = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/;

let badCodes = [];
function codeState(code) {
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
    if (a === "approve-pull") return await pull(res, body);
    if (a === "approve-list") return await listAll(res);
    if (a === "approve-delete") return await remove(res, body);
    return err(res, 400, "פעולה לא מוכרת.");
  } catch (e) {
    if (e && e.say) return err(res, e.code || 502, e.say);
    console.error("[approve]", String(e && e.message ? e.message : e));
    return err(res, 502, "משהו השתבש בשמירה. נסו שוב בעוד רגע.");
  }
}

async function open(id) {
  const rec = ID.test(String(id)) ? await read(String(id)) : null;
  if (!rec) throw say(404, "הקישור לא נמצא.");
  if (rec.status === "approved") throw say(409, "הלקוח כבר אישר. לעיצוב אחר צור קישור חדש.");
  return rec;
}
const say = (code, text) => Object.assign(new Error(text), { code, say: text });

/* imgs: [{side, shirt, buf}] */
async function save(res, rec, imgs, info) {
  const now = new Date().toISOString();
  if (!rec) rec = { id: Date.now().toString(36) + "-" + crypto.randomBytes(16).toString("hex"), created: now, version: 0, log: [] };
  const version = rec.version + 1;
  const images = imgs.map((i) => ({ side: i.side, shirt: i.shirt || 0, file: "v" + version + "-" + (i.shirt || 0) + "-" + i.side + ".jpg", hash: crypto.createHash("sha256").update(i.buf).digest("hex").slice(0, 16) }));
  await Promise.all(images.map((m, n) => put(rec.id + "/" + m.file, imgs[n].buf, "image/jpeg")));
  Object.assign(rec, info, { version, images, status: "pending", sent: now });
  rec.log.push({ at: now, what: "sent", version });
  await write(rec);
  return res.status(200).json({ ...(await card(rec)), shirts: rec.shirts || [], images: await signed(rec) });
}
const signed = (rec) => Promise.all(rec.images.map(async (i) => ({ side: i.side, shirt: i.shirt || 0, url: await link(rec.id + "/" + i.file) })));
const card = (r) => ({ id: r.id, url: PAGE + r.id, order: r.order, name: r.name, phone: r.phone || "", source: r.source || "manual", status: r.status, version: r.version, log: r.log });

async function create(res, body) {
  const order = clean(body.order, 20).replace(/^#/, ""), name = clean(body.name, 40);
  if (!/^[0-9A-Za-z-]{1,20}$/.test(order)) return err(res, 400, "חסר מספר הזמנה.");
  const imgs = [["front", body.front], ["back", body.back]].filter((x) => x[1]);
  if (!imgs.length) return err(res, 400, "צריך לבחור לפחות תמונה אחת.");
  for (const x of imgs) if (typeof x[1] !== "string" || x[1].length > 2100000 || !IMG.test(x[1])) return err(res, 400, "התמונה לא תקינה או גדולה מדי.");
  const rec = body.id ? await open(body.id) : null;
  return save(res, rec, imgs.map(([side, d]) => ({ side, buf: Buffer.from(d.split(",")[1], "base64") })), { order, name, shirts: [], source: "manual" });
}

/* ---------- משיכה מ-Printify, קריאה בלבד ---------- */
const SHOP = "26392235";
const arr = (v) => (Array.isArray(v) ? v : []);
async function printify(path) {
  let bad = 0;
  for (const n of ["PRINTIFY_TOKEN", "PRINTIFY_CATALOG_TOKEN"]) {
    const t = String(process.env[n] || "").trim();
    if (!t) continue;
    const r = await fetch("https://api.printify.com/v1/shops/" + SHOP + "/" + path, { headers: { Authorization: "Bearer " + t, "User-Agent": "NodeJS" } });
    if (r.ok) return r.json();
    bad = r.status;
    if (r.status !== 401 && r.status !== 403) break;
  }
  console.error("[approve] printify", path.split("?")[0], bad);
  throw say(502, bad === 429 ? "Printify עמוס כרגע. נסה שוב בעוד דקה." : "לא הצלחתי לקרוא מ-Printify (" + (bad || "אין מפתח") + "). אפשר להעלות תמונות ידנית.");
}
async function findOrder(num) {
  for (let p = 1; p <= 10; p++) {
    const d = await printify("orders.json?limit=10&page=" + p), list = arr(d.data);
    const hit = list.find((o) => (String((o.metadata && o.metadata.shop_order_label) || "").match(/\d+/) || [])[0] === num);
    if (hit) return hit;
    if (!list.length || p >= (parseInt(d.last_page, 10) || 1)) break;
  }
  throw say(404, "הזמנה " + num + " לא נמצאה ב-100 ההזמנות האחרונות ב-Printify.");
}
/* מספרי המצלמות (מקדימה/מאחור) לכל דגם וספק. נלמדים ממוצר קיים בחנות ונשמרים, כדי שמשיכות הבאות יהיו מהירות. */
function cameras(product, out) {
  for (const i of arr(product.images)) {
    const m = /\/mockup\/[0-9a-f]+\/\d+\/(\d+)\/[^?]*\?(?:.*&)?camera_label=([a-z0-9-]+)/.exec(String(i.src || ""));
    if (m && (m[2] === "front" || m[2] === "back") && !out[m[2]]) out[m[2]] = m[1];
  }
  return out;
}
async function cameraMap(need) {
  const r = await sb("object/" + BUCKET + "/cameras.json?t=" + Date.now(), { cache: "no-store" });
  const map = r.ok ? await r.json().catch(() => ({})) : {};
  const missing = () => need.filter((k) => !(map[k] && map[k].front && map[k].back));
  if (!missing().length) return map;
  let last = 1, learned = false;
  for (let p = 1; p <= last && p <= 60 && missing().length; p += 5) {
    const pages = [];
    for (let q = p; q < p + 5 && q <= (p === 1 ? 1 : last); q++) pages.push(q);
    for (const d of await Promise.all(pages.map((q) => printify("products.json?limit=50&page=" + q)))) {
      last = parseInt(d.last_page, 10) || last;
      for (const x of arr(d.data)) {
        const k = x.blueprint_id + "-" + x.print_provider_id;
        if (missing().includes(k)) { map[k] = cameras(x, map[k] || {}); learned = true; }
      }
    }
    if (p === 1) p = -3;
  }
  if (learned) await put("cameras.json", JSON.stringify(map), "application/json").catch(() => {});
  return map;
}
function phone(v) {
  let d = String(v || "").replace(/\D/g, "").replace(/^00/, "");
  if (/^0\d{8,9}$/.test(d)) d = "972" + d.slice(1);
  if (/^9720\d{8,9}$/.test(d)) d = "972" + d.slice(4);
  return /^\d{10,15}$/.test(d) ? d : "";
}
async function picture(product, variant, camera, side) {
  const u = "https://images.printify.com/mockup/" + product + "/" + variant + "/" + camera + "/approve.jpg?camera_label=" + side + "&v=" + Date.now();
  const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" } });
  const b = r.ok ? Buffer.from(await r.arrayBuffer()) : null;
  if (!b || b.length < 2000 || b[0] !== 0xff || b[1] !== 0xd8) throw say(502, "Printify לא החזיר את תמונת החולצה. נסה שוב בעוד דקה, או העלה תמונות ידנית.");
  return b;
}
async function pull(res, body) {
  const num = String(body.order || "").replace(/\D/g, "");
  if (!num || num.length > 10) return err(res, 400, "חסר מספר הזמנה.");
  let rec = body.id ? await open(body.id) : null;
  if (!rec) {
    /* קישור פתוח לאותה הזמנה מתעדכן, ולא נוצר קישור כפול */
    const ids = (await list("", 40)).map((x) => x.name).filter((n) => ID.test(n));
    rec = (await Promise.all(ids.map((i) => read(i).catch(() => null)))).find((x) => x && x.order === num && x.status !== "approved") || null;
  }
  const hit = await findOrder(num), o = await printify("orders/" + hit.id + ".json");
  const lines = arr(o.line_items).filter((l) => !/cancel/i.test(String(l.status)) && /^[0-9a-f]{24}$/.test(String(l.product_id)));
  if (!lines.length) return err(res, 404, "אין חולצות פעילות בהזמנה " + num + ".");
  if (lines.length > 12) return err(res, 400, "יש בהזמנה יותר מ-12 סוגי חולצות. אפשר להעלות תמונות ידנית.");
  const key = (l) => l.blueprint_id + "-" + l.print_provider_id;
  const map = await cameraMap([...new Set(lines.map(key))]);
  const jobs = [], shirts = [];
  lines.forEach((l, n) => {
    const c = map[key(l)] || {}, m = l.metadata || {};
    const t = String(m.title || "");
    if ((!c.front && !c.back) || (!c.back && /גב/.test(t)) || (!c.front && !/גב בלבד/.test(t))) throw say(404, "לא מצאתי תמונות לדגם " + clean(m.title, 60) + ". אפשר להעלות תמונות ידנית.");
    shirts.push({ title: clean(m.title, 90), variant: clean(m.variant_label, 60), qty: parseInt(l.quantity, 10) || 1 });
    for (const side of ["front", "back"]) if (c[side]) jobs.push({ side, shirt: n, p: picture(l.product_id, parseInt(l.variant_id, 10), c[side], side) });
  });
  const imgs = [];
  const done = await Promise.allSettled(jobs.map((j) => j.p));
  done.forEach((d, n) => { if (d.status === "rejected") throw d.reason; imgs.push({ side: jobs[n].side, shirt: jobs[n].shirt, buf: d.value }); });
  if (rec && rec.source === "printify" && rec.images.length === imgs.length) {
    const h = (b) => crypto.createHash("sha256").update(b).digest("hex").slice(0, 16);
    if (imgs.every((i, n) => h(i.buf) === rec.images[n].hash)) return err(res, 409, "התמונות זהות לגרסה הקודמת. אם תיקנת עכשיו ב-Printify, נסה שוב בעוד דקה.");
  }
  const to = o.address_to || {};
  return save(res, rec, imgs, { order: num, name: clean(to.first_name, 40), phone: phone(to.phone), shirts, source: "printify" });
}

async function listAll(res) {
  const ids = (await list("", 40)).map((x) => x.name).filter((n) => ID.test(n));
  const recs = await Promise.all(ids.map((i) => read(i).catch(() => null)));
  return res.status(200).json({ items: recs.filter(Boolean).map(card) });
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
  const images = await signed(rec);
  const last = rec.log[rec.log.length - 1];
  return res.status(200).json({ order: rec.order, name: rec.name, status: rec.status, version: rec.version, shirts: rec.shirts || [], images, at: last.at, note: last.note || "" });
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
.r{display:flex;gap:8px;flex-wrap:wrap}.r>*{flex:1 1 130px;margin:0;padding:10px;font-size:15px}#m{min-height:26px;font-weight:700}details{border:1px solid #444;border-radius:10px;padding:12px;margin:0 0 12px}summary{cursor:pointer;font-weight:700;min-height:28px}.p{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:0 0 12px}.p img{width:100%;border-radius:8px;background:#fff;display:block}.n{white-space:pre-wrap;background:#1f1f1f;padding:10px;border-radius:8px}</style></head><body><main><h1>אישור עיצוב לפני ייצור</h1>
<form id="login"><label>קוד מנהל<input id="code" type="password" autocomplete="off" required></label><button class="g">כניסה</button></form>
<div id="app" hidden><form id="pf"><h2>שליחת עיצוב לאישור</h2><label>מספר הזמנה<input id="po" inputmode="numeric" maxlength="10" required></label><button class="g" id="pg">משוך מ-Printify</button></form>
<p id="m" role="status"></p><div id="done" class="c approved" hidden></div>
<details id="man"><summary>העלאה ידנית (גיבוי)</summary><form id="f"><h2 id="t">קישור חדש ללקוח</h2>
<label>מספר הזמנה<input id="order" inputmode="numeric" maxlength="20" required></label>
<label>שם פרטי של הלקוח (לא חובה)<input id="name" maxlength="40"></label>
<label>תמונה מקדימה<input id="front" type="file" accept="image/*"></label>
<label>תמונה מאחור<input id="back" type="file" accept="image/*"></label>
<button class="g" id="go">צור קישור</button><button type="button" id="x" hidden>ביטול</button></form></details></div><p id="lm" role="status"></p>
<div id="lst" hidden><h2>הקישורים האחרונים</h2><button type="button" id="ref">רענן</button><div id="items"></div></div></main><script>
(function(){var $=function(i){return document.getElementById(i)},upd=null;
function say(t){$($("app").hidden?"lm":"m").textContent=t}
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
function text(o){return "היי"+(o.name?" "+o.name:"")+", העיצוב להזמנה "+o.order+" מוכן. בקישור רואים איך ההדפסה תיראה, ואפשר לאשר או לכתוב מה לתקן. נתחיל בייצור רק אחרי האישור שלך:\\n"+o.url}
function acts(o){var r=el("div","r"),w=el("a","b g","שלח בוואטסאפ");w.href="https://wa.me/"+(o.phone||"")+"?text="+encodeURIComponent(text(o));w.target="_blank";w.rel="noopener";r.appendChild(w);
var c=el("button","","העתק קישור");c.type="button";c.onclick=function(){(navigator.clipboard?navigator.clipboard.writeText(o.url):Promise.reject()).then(function(){c.textContent="הועתק"},function(){prompt("העתק מכאן",o.url)})};r.appendChild(c);return r}
var S={pending:"⏳ ממתין ללקוח",approved:"✅ הלקוח אישר",fix:"✏️ צריך תיקון"};
function reset(){upd=null;$("f").reset();got.front=got.back=null;$("t").textContent="קישור חדש ללקוח";$("go").textContent="צור קישור";$("x").hidden=true}
function load(){return api({action:"approve-list"}).then(function(d){var b=$("items");b.textContent="";if(!d.items.length)b.appendChild(el("p","","עוד אין קישורים."));
d.items.forEach(function(o){var c=el("div","c "+o.status),l=o.log[o.log.length-1];c.appendChild(el("p","","הזמנה "+o.order+(o.name?" · "+o.name:"")));
var p=el("p");p.appendChild(el("b","",S[o.status]));p.appendChild(document.createTextNode(" · "+new Date(l.at).toLocaleString("he-IL",{dateStyle:"short",timeStyle:"short"})+(o.version>1?" · גרסה "+o.version:"")));c.appendChild(p);
if(l.note)c.appendChild(el("p","n",l.note));var r=acts(o);
if(o.status!=="approved"){if(o.source==="printify"){var z=el("button","","משוך שוב אחרי תיקון");z.type="button";z.onclick=function(){go(o.order,o.id,z)};r.appendChild(z)}var e=el("button","",o.source==="printify"?"העלה ידנית":"העלה גרסה מתוקנת");e.type="button";e.onclick=function(){reset();upd=o.id;$("order").value=o.order;$("name").value=o.name||"";$("t").textContent="גרסה מתוקנת להזמנה "+o.order;$("go").textContent="עדכן את הקישור";$("x").hidden=false;$("done").hidden=true;$("man").open=true;$("t").scrollIntoView()};r.appendChild(e)}
var q=el("button","","מחק"),sure=false;q.type="button";q.onclick=function(){if(!sure){sure=true;q.textContent="בטוח? לחץ שוב";setTimeout(function(){sure=false;q.textContent="מחק"},4000);return}q.disabled=true;api({action:"approve-delete",id:o.id}).then(load).catch(function(z){say(z.message);q.disabled=false})};r.appendChild(q);c.appendChild(r);b.appendChild(c)})})}
function show(o){var d=$("done");d.textContent="";d.hidden=false;d.appendChild(el("p","",(o.version>1?"הקישור עודכן. אותו קישור, עיצוב חדש":"הקישור מוכן")+". זה מה שהלקוח יראה, תבדוק לפני ששולחים:"));
var last=-1,g;o.images.forEach(function(i){if(i.shirt!==last){last=i.shirt;var h=(o.shirts||[])[i.shirt];if(h)d.appendChild(el("p","",(o.shirts.length>1?(i.shirt+1)+". ":"")+h.variant+(h.qty>1?" × "+h.qty:"")));g=el("div","p");d.appendChild(g)}var m=el("img");m.src=i.url;m.alt=i.side==="front"?"מקדימה":"מאחור";g.appendChild(m)});
if(o.source==="printify")d.appendChild(el("p","",o.phone?"וואטסאפ ייפתח אצל "+(o.name||"הלקוח")+": "+o.phone:"אין טלפון בהזמנה. בחר את הלקוח בוואטסאפ."));d.appendChild(acts(o));$("m").scrollIntoView()}
function go(n,id,b){b.disabled=true;say("מושך מ-Printify... בפעם הראשונה לדגם חדש זה יכול לקחת חצי דקה.");$("done").hidden=true;$("m").scrollIntoView({block:"center"});return api({action:"approve-pull",order:n,id:id||undefined}).then(function(o){$("pf").reset();say("");show(o);return load()}).catch(function(z){say(z.message)}).then(function(){b.disabled=false})}
$("pf").onsubmit=function(e){e.preventDefault();go($("po").value,"",$("pg"))};
$("login").onsubmit=function(e){e.preventDefault();say("נכנס...");load().then(function(){say("");$("login").hidden=true;$("app").hidden=$("lst").hidden=false;$("lm").textContent=""}).catch(function(z){say(z.message)})};
$("ref").onclick=function(){say("מרענן...");load().then(function(){say("")}).catch(function(z){say(z.message)})};$("x").onclick=reset;
$("f").onsubmit=function(e){e.preventDefault();var a=$("front").files[0],b=$("back").files[0];if(!a&&!b)return say("בחר לפחות תמונה אחת.");$("go").disabled=true;say("שומר...");
pic("front").then(function(x){return pic("back").then(function(y){return[x,y]})}).then(function(p){return api({action:"approve-create",id:upd||undefined,order:$("order").value,name:$("name").value,front:p[0],back:p[1]})})
.then(function(o){reset();say("");show(o);return load()}).catch(function(z){say(z.message)}).then(function(){$("go").disabled=false})}})();
</script></body></html>`;
