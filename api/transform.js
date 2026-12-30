import crypto from "crypto";
import { checkRateLimit } from "./_ratelimit.js";
import { gate, settle } from "./_account.js";
import { handleApprove, approvePage } from "./_approve.js";
import { handleOrderCheck, orderCheckPage } from "./_ordercheck.js";
// api/transform.js — עריכת תמונה לפי הוראה (FLUX.1 Kontext)
// הלקוח מעלה תמונה + הוראה בעברית ("תהפכו את הלוגו לסגנון גרפיטי")

const ALLOWED = [
  "https://elronprint.co.il",
  "https://www.elronprint.co.il",
];
function allowOrigin(origin) {
  if (!origin) return null;
  if (ALLOWED.includes(origin)) return origin;
  try {
    const host = new URL(origin).hostname;
    if (host.endsWith(".myshopify.com") || host.endsWith(".shopifypreview.com")) return origin;
  } catch {}
  return null;
}
function cors(req, res) {
  const origin = allowOrigin(req.headers.origin);
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-epai-token");
}

// תרגום אוטומטי לאנגלית — כמו ב-generate.js
async function translateToEnglish(text) {
  if (!/[\u0590-\u05FF]/.test(text)) return text;
  try {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=" +
      encodeURIComponent(text);
    const r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
    if (!r.ok) return text;
    const data = await r.json();
    const translated = (data && data[0] ? data[0] : [])
      .map((seg) => (seg && seg[0]) || "")
      .join("")
      .trim();
    return translated || text;
  } catch {
    return text;
  }
}

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  /* גודלי הדפסה מ-Printify (קריאה בלבד, קוד מנהל). יושב כאן כי מכסת 12 הפונקציות מלאה. */
  if (req.method === "GET" && /[?&]job=sizes(&|$)/.test(String(req.url || ""))) return sizesPage(res);
  if (req.method === "POST" && req.body && req.body.action === "sizes") return handleSizes(res, req.body);
  /* אישור עיצוב לפני ייצור — api/_approve.js */
  if (req.method === "GET" && /[?&]job=approve(&|$)/.test(String(req.url || ""))) return approvePage(res);
  if (req.method === "POST" && req.body && /^approve-/.test(String(req.body.action || ""))) return handleApprove(req, res, req.body);
  /* זמני: בדיקת תמונות מהזמנת Printify, קריאה בלבד */
  if (req.method === "GET" && /[?&]job=ordercheck(&|$)/.test(String(req.url || ""))) return orderCheckPage(res);
  if (req.method === "POST" && req.body && req.body.action === "ordercheck") return handleOrderCheck(res, req.body);
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const retryAfter = checkRateLimit(req);
  if (retryAfter !== null) {
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({ error: "Too many requests", retryAfter });
  }

  const body = req.body || {};
  const { prompt, image } = body;
  if (!prompt || typeof prompt !== "string" || prompt.length > 1000) {
    return res.status(400).json({ error: "Invalid prompt" });
  }
  // התמונה מגיעה כ-Data URL (base64) אחרי הקטנה בצד הלקוח
  if (
    !image ||
    typeof image !== "string" ||
    !/^data:image\/(png|jpe?g|webp);base64,[A-Za-z0-9+/=]+$/.test(image) ||
    image.length > 4_000_000
  ) {
    return res.status(400).json({ error: "Invalid image" });
  }

  const englishPrompt = await translateToEnglish(prompt);


  /* 2026-08-30: הכלי עבר לחיוב. כל קריאה דורשת התחברות, אבל קרדיט נגבה פעם אחת
     לכל שימוש בכלי, ולא לכל פעולה פנימית. כלי שקורא לכאן כשלב ביניים בתוך
     תהליך אחר שולח step:"inner" — אז מאמתים אותו אבל לא מחייבים פעמיים. */
  let acct;
  try {
    acct = await gate(req, body, undefined, { ownerOnly: true });
  } catch (e) {
    console.error("[transform] account check failed:", e.message);
    return res.status(503).json({ error: "לא הצלחנו לאמת את החשבון. נסו שוב." });
  }
  if (acct.deny) return res.status(acct.deny.status).json(acct.deny.body);
  const chargeable = String(body.step || "") !== "inner";

  try {
    // FLUX.1 Kontext — מודל עריכה לפי הוראה: "תמחק / תחליף / תוסיף / תשנה"
    const r = await fetch("https://fal.run/fal-ai/flux-pro/kontext", {
      method: "POST",
      headers: {
        "Authorization": `Key ${process.env.FAL_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        image_url: image, // fal מקבל גם Data URL
        prompt: englishPrompt,
        guidance_scale: 3.5,
        output_format: "png",
        safety_tolerance: "2",
      }),
    });
    if (!r.ok) {
      const t = await r.text();
      console.error("fal transform failed:", r.status, t);
      return res.status(502).json({ error: "Transform failed" });
    }
    const data = await r.json();
    const imageUrl = data?.images?.[0]?.url;
    if (!imageUrl) return res.status(502).json({ error: "No image returned" });

    const left = chargeable ? await settle(acct.student, acct.quota, acct.owner)
      : { freeLeft: acct.quota.freeLeft, credits: acct.quota.credits };
    return res.status(200).json({ freeLeft: left.freeLeft, credits: left.credits, owner: !!acct.owner, imageUrl });
  } catch (err) {
    console.error(err);
    return res.status(502).json({ error: "Transform failed" });
  }
}

/* ---------- גודלי הדפסה (2026-12-28) ----------
   דף: GET /api/transform?job=sizes. צריך TRACK_ADMIN_CODE ו-PRINTIFY_CATALOG_TOKEN.
   מוריד קובץ מידות. לא משנה כלום בחנות או ב-Printify, ולא נוגע בעריכת התמונות שלמעלה. */

const PRINTIFY_SHOP = "26392235";
let badCodes = [];

function sizesCode(code) {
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

async function printifyCatalog(path) {
  const token = String(process.env.PRINTIFY_CATALOG_TOKEN || "").trim();
  if (!token) throw new Error("NO_TOKEN");
  const r = await fetch("https://api.printify.com/v1/" + path, {
    headers: { Authorization: "Bearer " + token, "User-Agent": "NodeJS" },
  });
  if (r.status === 401 || r.status === 403) throw new Error("BAD_TOKEN");
  if (r.status === 429) throw new Error("SLOW");
  if (!r.ok) throw new Error("Printify -> " + r.status);
  return r.json();
}

async function handleSizes(res, body) {
  const state = sizesCode(body.code);
  if (state === "unset") return res.status(503).json({ error: "קוד מנהל עוד לא הוגדר בשרת." });
  if (state === "locked") return res.status(403).json({ error: "יותר מדי ניסיונות. נסו שוב בעוד 10 דקות." });
  if (state !== "ok") return res.status(403).json({ error: "קוד מנהל שגוי." });
  const list = (v) => (Array.isArray(v) ? v : []);
  try {
    if (body.bp) {
      const bp = parseInt(body.bp, 10), pp = parseInt(body.pp, 10);
      if (!(bp > 0) || !(pp > 0)) return res.status(400).json({ error: "bad ids" });
      const d = await printifyCatalog("catalog/blueprints/" + bp + "/print_providers/" + pp + "/variants.json?show-out-of-stock=1");
      const sizes = {};
      for (const v of list(d.variants)) {
        const size = String((v.options && v.options.size) || "");
        const set = (sizes[size] = sizes[size] || []);
        for (const p of list(v.placeholders)) {
          const key = [p.position, p.decoration_method || "", p.width, p.height].join("|");
          if (/^(front|back)/.test(String(p.position)) && !set.includes(key)) set.push(key);
        }
      }
      return res.status(200).json({ sizes });
    }
    const page = Math.max(1, parseInt(body.page, 10) || 1);
    const d = await printifyCatalog("shops/" + PRINTIFY_SHOP + "/products.json?limit=50&page=" + page);
    const rows = list(d.data).map((p) => {
      const ext = Array.isArray(p.external) ? p.external[0] : p.external;
      const areas = [];
      for (const a of list(p.print_areas)) for (const h of list(a.placeholders)) {
        const img = list(h.images).map((i) => [i.scale, i.x, i.y].join("/")).join(",");
        const key = [h.position, h.decoration_method || "", img].join("|");
        if (!areas.includes(key)) areas.push(key);
      }
      return { id: String((ext && ext.id) || ""), title: String(p.title || ""), bp: p.blueprint_id, pp: p.print_provider_id, areas: areas.slice(0, 6) };
    });
    return res.status(200).json({ rows, page, last: parseInt(d.last_page, 10) || page });
  } catch (e) {
    const m = String(e && e.message ? e.message : e);
    if (m === "SLOW") return res.status(429).json({ slow: true, error: "Printify ביקש להאט." });
    console.error("[sizes] failed", m);
    return res.status(502).json({ error: m === "NO_TOKEN" ? "מפתח הקטלוג עוד לא הוכנס לשרת."
      : m === "BAD_TOKEN" ? "Printify לא קיבל את מפתח הקטלוג, או שחסרה בו הרשאה."
      : "הקריאה מ-Printify נכשלה (" + m.slice(0, 60) + ")." });
  }
}

function sizesPage(res) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(SIZES_PAGE);
}

const SIZES_PAGE = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>גודלי הדפסה</title>
<style>body{margin:0;background:#141414;color:#efecec;font:16px/1.6 Arial,sans-serif;padding:20px}
main{max-width:560px;margin:auto}h1{font-size:22px;margin:0 0 4px}p{margin:0 0 14px;color:#bbb}
input,button{width:100%;box-sizing:border-box;font:inherit;padding:13px;border-radius:8px;margin:0 0 10px}
input{background:#1f1f1f;color:#fff;border:1px solid #555}button{background:#00fc25;color:#111;border:0;font-weight:700}
button:disabled{opacity:.5}#m{font-weight:700;color:#fff}</style></head><body><main><h1>גודלי הדפסה</h1>
<p>קריאה בלבד מ-Printify. לוקח כמה דקות, להשאיר את הדף פתוח.</p>
<form id="f"><input id="c" type="password" autocomplete="off" placeholder="קוד מנהל" aria-label="קוד מנהל"><button id="b">אסוף מידות</button></form>
<p id="m" role="status"></p><button id="d" hidden>הורד את הקובץ</button></main><script>
(function(){var $=function(i){return document.getElementById(i)},out=null;
var wait=function(t){return new Promise(function(r){setTimeout(r,t)})};
function call(b,n){b.action="sizes";b.code=$("c").value;
return fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(b)})
.then(function(r){return r.json().catch(function(){return{retry:true}})},function(){return{retry:true}})
.then(function(d){if((d.slow||d.retry)&&n<6)return wait(d.slow?20000:4000).then(function(){return call(b,n+1)});
if(d.retry)throw new Error("אין תשובה מהשרת. נסה שוב.");if(d.error)throw new Error(d.error);return d})}
$("f").addEventListener("submit",async function(e){e.preventDefault();$("b").disabled=true;$("d").hidden=true;
try{var P=[],last=1;for(var i=1;i<=last&&i<=60;i++){$("m").textContent="קורא מוצרים, עמוד "+i+(last>1?" מתוך "+last:"");
var r=await call({page:i},0);P=P.concat(r.rows);last=r.last}
var K={},ks=[];P.forEach(function(p){var k=p.bp+"-"+p.pp;if(p.title.indexOf("עצבו")===0&&!K[k]){K[k]=1;ks.push(k)}});
var A={},bad=[];for(var j=0;j<ks.length;j++){$("m").textContent="קורא מידות, דגם "+(j+1)+" מתוך "+ks.length;var x=ks[j].split("-");
try{A[ks[j]]=(await call({bp:x[0],pp:x[1]},0)).sizes}catch(q){bad.push(ks[j]);if(bad.length>10)throw q}await wait(650)}
out=JSON.stringify({products:P,areas:A,failed:bad});
$("m").textContent="סיימתי: "+P.length+" מוצרים, "+ks.length+" דגמים"+(bad.length?", "+bad.length+" נכשלו":"")+". הורד את הקובץ ושלח אותו בצ'אט.";
$("d").hidden=false}catch(q){$("m").textContent=q.message}$("b").disabled=false});
$("d").addEventListener("click",function(){var a=document.createElement("a");
a.href=URL.createObjectURL(new Blob([out],{type:"application/json"}));a.download="print-sizes.json";document.body.appendChild(a);a.click();a.remove()})})();
</script></body></html>`;
