// api/print-test.js
// ElronPrint — בדיקה בלבד (2026-12-29). האם אפשר להעביר ל-Printify קובץ + גודל שהלקוח בחר.
// לא מחובר לאתר, לא נוגע בשופיפיי ולא שולח שום הזמנה לייצור.
// נפתח רק עם TRACK_ADMIN_CODE. למחוק את הקובץ כשהבדיקה נגמרת.
//
// הפעולות:
//   check  — קריאה בלבד: אילו שדות עיצוב יש למוצר ומה גודל אזור ההדפסה.
//   attach — דרך 1: יוצר ב-Printify "עיצוב מוכן" ומחזיר את המזהה. לא יוצר הזמנה.
//   order  — דרך 2: יוצר הזמנת ניסיון אחת עם גודל מדויק. נשארת On hold; אם לא, מתבטלת מיד.
//   status / cancel — מצב הזמנת הניסיון וביטולה (רק הזמנה שנוצרה מכאן).

import crypto from "crypto";
import sharp from "sharp";

const SHOP = "26392235";
const API = "https://api.printify.com/v1/shops/" + SHOP;
const SELF = "https://elronprint-studio-api.vercel.app/api/print-test";
const PREFIX = "print-test-";
const PRODUCTS = {
  both: "6b1955a1aeb49e1f2e0e1ee0",
  front: "6b1bf72ac59aa2c68c0c2661"
};

function codeState(code) {
  const real = String(process.env.TRACK_ADMIN_CODE || "").trim();
  if (real.length < 8) return "unset";
  const a = crypto.createHash("sha256").update(real).digest();
  const b = crypto.createHash("sha256").update(String(code || "").trim()).digest();
  return crypto.timingSafeEqual(a, b) ? "ok" : "bad";
}

/* 5 קודים שגויים ל-IP ב-10 דקות */
const fails = new Map();
function ipOf(req) {
  const f = req.headers["x-forwarded-for"];
  return (typeof f === "string" ? f.split(",")[0].trim() : "") || "unknown";
}
function recentFails(ip) {
  const now = Date.now();
  return (fails.get(ip) || []).filter(function (t) { return now - t < 600000; });
}

async function pf(path, method, body) {
  const token = String(process.env.PRINTIFY_TEST_TOKEN || "").trim();   // מפתח נפרד לבדיקה. לא PRINTIFY_TOKEN של המשלוחים
  if (!token) return { status: 0, data: { error: "אין PRINTIFY_TEST_TOKEN בשרת" } };
  const r = await fetch(API + path, {
    method: method || "GET",
    headers: { Authorization: "Bearer " + token, "User-Agent": "NodeJS", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  const t = await r.text();
  let data;
  try { data = JSON.parse(t); } catch (e) { data = { text: t.slice(0, 500) }; }
  return { status: r.status, data: data };
}

/* תמונת ניסיון: עיגול עם חץ למעלה, רקע שקוף. צבע שונה לחזית ולגב.
   padded=1: קובץ בגודל אזור ההדפסה המלא, והלוגו קטן בצד שמאל של הלובש (ימין בתמונה). */
async function testImage(q) {
  const color = q.c === "blue" ? "#1e6bff" : "#e01b24";
  const shape = function (s) {
    return '<circle cx="600" cy="600" r="540" fill="none" stroke="' + color + '" stroke-width="90"/>' +
           '<path d="M600 230 L880 620 L700 620 L700 940 L500 940 L500 620 L320 620 Z" fill="' + color + '"/>';
  };
  const svg = q.padded
    ? '<svg xmlns="http://www.w3.org/2000/svg" width="3600" height="4200" viewBox="0 0 3600 4200">' +
      '<g transform="translate(2300,350) scale(0.75)">' + shape() + "</g></svg>"
    : '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1200" viewBox="0 0 1200 1200">' + shape() + "</svg>";
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function loadProduct(kind) {
  const p = await pf("/products/" + PRODUCTS[kind] + ".json");
  if (p.status !== 200) return { error: { status: p.status, data: p.data } };
  const v = (p.data.variants || []).find(function (x) { return x.is_enabled && x.is_available !== false; });
  if (!v) return { error: { status: 200, data: "אין וריאציה זמינה" } };
  return { p: p.data, v: v };
}

async function doCheck() {
  const out = {};
  for (const kind of Object.keys(PRODUCTS)) {
    const o = await pf("/products/" + PRODUCTS[kind] + "/personalization_options.json");
    const l = await loadProduct(kind);
    out[kind] = {
      options: o,
      product: l.error || {
        title: l.p.title, blueprint_id: l.p.blueprint_id, print_provider_id: l.p.print_provider_id,
        variant: { id: l.v.id, title: l.v.title },
        layers: (l.p.print_areas || []).slice(0, 2).map(function (a) {
          return (a.placeholders || []).map(function (h) {
            return { position: h.position, images: (h.images || []).map(function (i) {
              return { name: i.name, x: i.x, y: i.y, scale: i.scale, w: i.width, h: i.height };
            }) };
          });
        })
      }
    };
  }
  return out;
}

/* מאתר את שדות התמונה בתשובה, בלי להניח את המבנה המדויק שלה */
function imageFields(node, found) {
  found = found || [];
  if (Array.isArray(node)) node.forEach(function (n) { imageFields(n, found); });
  else if (node && typeof node === "object") {
    const id = node.field_id || node.id;
    if (id && node.type === "image" && !found.some(function (f) { return f.id === id; })) {
      found.push({ id: id, label: String(node.label || node.name || node.position || "") });
    }
    Object.keys(node).forEach(function (k) { imageFields(node[k], found); });
  }
  return found;
}

async function doAttach() {
  const out = {};
  for (const kind of Object.keys(PRODUCTS)) {
    const l = await loadProduct(kind);
    if (l.error) { out[kind] = l.error; continue; }
    const o = await pf("/products/" + PRODUCTS[kind] + "/personalization_options.json");
    const fields = imageFields(o.data);
    if (!fields.length) { out[kind] = { note: "לא נמצאו שדות תמונה", options: o }; continue; }
    const items = fields.map(function (f, i) {
      const back = /back|גב/i.test(f.label + f.id) || (i === 1 && fields.length === 2);
      return { field_id: f.id, type: "image", input: { image_url: SELF + "?img=1&c=" + (back ? "blue" : "red") + (kind === "front" ? "&padded=1" : "") } };
    });
    out[kind] = {
      fields: fields,
      result: await pf("/products/" + PRODUCTS[kind] + "/personalization.json", "POST", { variant_id: l.v.id, items: items })
    };
  }
  return out;
}

const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

/* מחזיר רק הזמנה שנוצרה מכאן, ורק שדות שאינם פרטי לקוח */
async function readTestOrder(id) {
  if (!/^[a-f0-9]{24}$/i.test(String(id || ""))) return { error: "מזהה הזמנה לא תקין" };
  const r = await pf("/orders/" + id + ".json");
  if (r.status !== 200) return { status: r.status, data: r.data };
  const md = r.data.metadata || {};
  const ext = String(r.data.external_id || md.shop_order_id || "") + " " + String(r.data.label || md.shop_order_label || "");
  if (ext.indexOf(PREFIX) < 0) return { error: "זו לא הזמנת ניסיון. לא נוגעים בה." };
  return {
    mine: true, id: r.data.id, status: r.data.status, total_price: r.data.total_price, total_shipping: r.data.total_shipping,
    items: (r.data.line_items || []).map(function (i) { return { product_id: i.product_id, variant_id: i.variant_id, status: i.status, cost: i.cost, variant: i.metadata && i.metadata.variant_label }; })
  };
}

async function doOrder() {
  const l = await loadProduct("both");
  if (l.error) return l.error;
  const label = PREFIX + new Date().toISOString().slice(0, 16);   // לחיצה כפולה באותה דקה לא יוצרת מזהה חדש
  const created = await pf("/orders.json", "POST", {
    external_id: label,
    label: label,
    line_items: [{
      blueprint_id: l.p.blueprint_id, print_provider_id: l.p.print_provider_id, variant_id: l.v.id, quantity: 1,
      print_areas: {
        front: [{ src: SELF + "?img=1&c=red", scale: 0.25, x: 0.75, y: 0.2, angle: 0 }],
        back: [{ src: SELF + "?img=1&c=blue", scale: 1, x: 0.5, y: 0.5, angle: 0 }]
      }
    }],
    shipping_method: 1,
    send_shipping_notification: false,
    address_to: {
      first_name: "TEST", last_name: "DO NOT PRODUCE", email: "test@example.com", phone: "0500000000",
      country: "IL", region: "", address1: "TEST ORDER 1", address2: "", city: "Nahariya", zip: "2200001"
    }
  });
  const id = created.data && created.data.id;
  if (!id) return { created: created };
  let order = null;
  for (let i = 0; i < 6; i++) {
    await sleep(4000);
    order = await readTestOrder(id);
    if (order.status !== "pending") break;
  }
  const safe = order && (order.status === "on-hold" || order.status === "pending");
  const out = { created: { status: created.status, id: id }, order: order, safe: !!safe };
  if (!safe) out.cancelled = await pf("/orders/" + id + "/cancel.json", "POST");
  return out;
}

async function doCancel(id) {
  const o = await readTestOrder(id);
  if (!o.mine) return o;
  return { cancel: (await pf("/orders/" + o.id + "/cancel.json", "POST")).status, order: await readTestOrder(id) };
}

export default async function handler(req, res) {
  res.setHeader("X-Robots-Tag", "noindex");
  if (req.method === "GET") {
    const q = req.query || {};
    if (q.img) {
      const png = await testImage({ c: String(q.c || ""), padded: q.padded === "1" });
      res.setHeader("Content-Type", "image/png");
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.status(200).send(png);
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(PAGE);
  }
  if (req.method !== "POST") return res.status(405).json({ error: "POST בלבד" });
  res.setHeader("Cache-Control", "no-store");

  const ip = ipOf(req), bad = recentFails(ip);
  if (bad.length >= 5) return res.status(429).json({ error: "יותר מדי ניסיונות. נסה שוב בעוד 10 דקות." });
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const state = codeState(body.code);
  if (state === "unset") return res.status(503).json({ error: "קוד מנהל עוד לא הוגדר בשרת." });
  if (state !== "ok") {
    bad.push(Date.now());
    if (fails.size > 5000) fails.clear();
    fails.set(ip, bad);
    return res.status(403).json({ error: "קוד מנהל שגוי." });
  }
  try {
    let out;
    if (body.action === "check") out = await doCheck();
    else if (body.action === "attach") out = await doAttach();
    else if (body.action === "order") out = await doOrder();
    else if (body.action === "status") out = await readTestOrder(body.id);
    else if (body.action === "cancel") out = await doCancel(body.id);
    else return res.status(400).json({ error: "פעולה לא מוכרת" });
    return res.status(200).json(out);
  } catch (e) {
    console.error("[print-test]", String(e && e.message ? e.message : e));
    return res.status(502).json({ error: "הבדיקה נכשלה: " + String(e && e.message ? e.message : e).slice(0, 200) });
  }
}

const PAGE = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>בדיקת הדפסה</title>
<style>body{margin:0;background:#141414;color:#efecec;font:16px/1.6 Arial,sans-serif;padding:20px}
main{max-width:640px;margin:auto}h1{font-size:22px;margin:0 0 4px}p{margin:0 0 14px;color:#bbb}
input,button{width:100%;box-sizing:border-box;font:inherit;padding:13px;border-radius:8px;margin:0 0 10px}
input{background:#1f1f1f;color:#fff;border:1px solid #555}button{background:#00fc25;color:#111;border:0;font-weight:700}
button:disabled{opacity:.5}button.x{background:#333;color:#fff}
pre{direction:ltr;text-align:left;white-space:pre-wrap;word-break:break-word;background:#1f1f1f;border:1px solid #333;border-radius:8px;padding:12px;font-size:12px}
#m{font-weight:700;color:#fff}</style></head><body><main><h1>בדיקת הדפסה</h1>
<p>בדיקה בלבד. שום דבר לא נשלח לייצור ואין חיוב.</p>
<input id="c" type="password" autocomplete="off" placeholder="קוד מנהל" aria-label="קוד מנהל">
<button data-a="check">1. בדיקת המוצר (קריאה בלבד)</button>
<button data-a="attach">2. צירוף עיצוב מוכן</button>
<button data-a="order">3. הזמנת ניסיון ב-Printify</button>
<button class="x" data-a="cancel">ביטול הזמנת הניסיון</button>
<p id="m" role="status"></p><button class="x" id="copy" hidden>העתק תוצאה</button><pre id="o" hidden></pre></main><script>
(function(){var $=function(i){return document.getElementById(i)},last="",bs=document.querySelectorAll("button[data-a]");
function lock(v){bs.forEach(function(b){b.disabled=v})}
bs.forEach(function(b){b.addEventListener("click",function(){var a=b.getAttribute("data-a");
if(!$("c").value){$("m").textContent="צריך להקליד קוד מנהל.";return}
if(a==="cancel"&&!last){$("m").textContent="אין הזמנת ניסיון לבטל.";return}
lock(true);$("m").textContent="בודק, עד דקה...";$("o").hidden=true;$("copy").hidden=true;
fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:a,code:$("c").value,id:last})})
.then(function(r){return r.json()}).then(function(d){
if(d.created&&d.created.id)last=d.created.id;
$("m").textContent=d.error||"הסתיים. העתק את התוצאה ושלח לקלוד.";
$("o").textContent=JSON.stringify(d,null,1);$("o").hidden=false;$("copy").hidden=false})
.catch(function(){$("m").textContent="אין תשובה מהשרת. אם זו הייתה הזמנת ניסיון, בדוק ב-Printify לפני שמנסים שוב."})
.then(function(){lock(false)})})});
$("copy").addEventListener("click",function(){navigator.clipboard.writeText($("o").textContent).then(function(){$("m").textContent="הועתק."})})})();
</script></body></html>`;
