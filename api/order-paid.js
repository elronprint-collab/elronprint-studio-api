// api/order-paid.js
// ElronPrint — זיכוי אוטומטי של קרדיטים אחרי תשלום
//
// שופיפיי שולח לכאן הודעה בכל פעם שהזמנה משולמת (webhook: orders/paid).
// הקובץ בודק שההודעה באמת הגיעה משופיפיי, מוצא כמה קרדיטים נקנו לפי ה-SKU,
// ומוסיף אותם לחשבון של הלקוח לפי כתובת המייל שבהזמנה.
//
// משתני סביבה נדרשים ב-Vercel:
//   SUPABASE_URL, SUPABASE_SERVICE_KEY   ← כבר קיימים (auth.js משתמש בהם)
//   SHOPIFY_WEBHOOK_SECRET               ← חדש. מתקבל ממסך יצירת ה-webhook בשופיפיי.
//
// 2026-12-20: אותו קובץ משמש גם למעקב הזמנות (בלי פונקציה חדשה — מכסת 12 ב-Hobby):
//   • webhook "Order update" (orders/updated) לאותה כתובת → שומר סטטוס ומספרי מעקב בטבלה order_tracking
//   • POST {action:"track", order, email} מדף "מעקב הזמנה" בחנות → מחזיר סטטוס וקישורי מעקב
//   • 2026-12-27: כניסת מנהל — המייל של העסק + TRACK_ADMIN_CODE (משתנה סביבה, 8 תווים לפחות) → מעקב לכל הזמנה
//   • 2026-12-28: סימון "נמסר" אוטומטי. קורא מ-Printify מה נמסר, מוצא את ההזמנה לפי מספר מעקב,
//     ומסמן בשופיפיי (שופיפיי שולח ללקוח את מייל "נמסר"). כל עוד DELIVERED_LIVE=false הוא רק מציג רשימה.
//     דף הרשימה: GET /api/order-paid?job=delivered (נפתח עם TRACK_ADMIN_CODE).
//     משתני סביבה: PRINTIFY_TOKEN. לסימון עצמו גם: SHOPIFY_API_CLIENT_ID, SHOPIFY_API_CLIENT_SECRET, CRON_SECRET.
//   זיכוי הקרדיטים לא השתנה: הוא רץ רק על orders/paid, בדיוק כמו קודם.
//
// ⚠ חובה: bodyParser כבוי. חתימת שופיפיי מחושבת על הבייטים הגולמיים,
//   ואם Vercel יפרסר את ה-JSON לפני שנחשב את החתימה — היא לעולם לא תתאים.

export const config = { api: { bodyParser: false } };

import crypto from "crypto";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const HOOK_SECRET  = process.env.SHOPIFY_WEBHOOK_SECRET;

/* כמה קרדיטים כל מוצר נותן, לפי ה-SKU שהוגדר בשופיפיי.
   להוסיף חבילה חדשה = להוסיף שורה כאן, עם הסוג הנכון.

   הסוג הכרחי, לא נוח: קרדיטים של עיצוב ושל אווטאר יושבים בשתי עמודות נפרדות
   במסד ובשתי טבלאות זיכוי נפרדות, כי סרטון אווטאר עולה פי כמה מעיצוב.
   עד 2026-08-30 הקובץ הזה הכיר רק אווטאר, ולכן לקוח שקנה חבילת עיצובים
   שילם ולא קיבל דבר — הזיכוי חייב היה להיעשות ידנית. */
const SKU_CREDITS = {
  "AVATAR-10": { kind: "avatar", credits: 10 },
  "AVATAR-25": { kind: "avatar", credits: 25 },
  "DESIGN-20": { kind: "design", credits: 20 },
  "DESIGN-50": { kind: "design", credits: 50 },
  /* 2026-09-01: ארנק נפרד לכלי המסמכים. סריקת קבלה עולה סנטים בודדים
     ולכן היא מתומחרת אחרת מעיצוב — ואסור ששתיהן יגרעו מאותו ארנק. */
  "DOCS-100": { kind: "document", credits: 100 },
  /* 2026-11-03: מנוי נת"צ — credits כאן = ימים. מתווסף לתאריך הסיום, לא לספירת קרדיטים. */
  "BUSLANE-30": { kind: "buslane", credits: 30 }
};

/* לאן כל סוג נכתב. שינוי כאן בלי שינוי במסד ישבור זיכויים. */
const KINDS = {
  avatar:   { column: "avatar_credits",   table: "avatar_grants",   label: "avatar" },
  design:   { column: "design_credits",   table: "design_grants",   label: "design" },
  document: { column: "document_credits", table: "document_grants", label: "document" },
  buslane:  { column: "buslane_until",    table: "buslane_grants",  label: "buslane" }
};

/* ---------- Supabase ---------- */

function sbHeaders(extra) {
  return Object.assign({
    apikey: SUPABASE_KEY,
    Authorization: "Bearer " + SUPABASE_KEY,
    "Content-Type": "application/json"
  }, extra || {});
}

async function sbGet(path) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, { headers: sbHeaders() });
  const t = await r.text();
  if (!r.ok) throw new Error("Supabase GET " + path + " -> " + r.status + " " + t);
  return t ? JSON.parse(t) : [];
}

async function sbPost(path, body, prefer) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    method: "POST",
    headers: sbHeaders({ Prefer: prefer || "return=representation" }),
    body: JSON.stringify(body)
  });
  const t = await r.text();
  if (!r.ok) throw new Error("Supabase POST " + path + " -> " + r.status + " " + t);
  return t ? JSON.parse(t) : [];
}

async function sbPatch(path, body) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    method: "PATCH",
    headers: sbHeaders({ Prefer: "return=minimal" }),
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error("Supabase PATCH " + path + " -> " + r.status + " " + (await r.text()));
}

const enc = encodeURIComponent;

/* ---------- קריאת הגוף הגולמי ---------- */

function rawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/* השוואת חתימות בזמן קבוע — מונעת דליפת מידע דרך מדידת זמן.
   timingSafeEqual זורק אם האורכים שונים, ולכן הבדיקה הראשונה חובה. */
function validSignature(raw, header) {
  if (!HOOK_SECRET || !header) return false;
  const mine = crypto.createHmac("sha256", HOOK_SECRET).update(raw).digest("base64");
  const a = Buffer.from(mine, "utf8");
  const b = Buffer.from(String(header), "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/* ---------- כמה קרדיטים בהזמנה ---------- */

/* מחזיר סכום לכל סוג בנפרד. הזמנה אחת יכולה להכיל גם וגם. */
function creditsInOrder(order) {
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  /* נבנה מ-KINDS ולא מרשימה קשיחה: הרשימה הקשיחה הייתה מייצרת NaN לכל סוג
     חדש שנוסף ל-SKU_CREDITS ונשכח כאן, והזיכוי היה נכשל בשקט. */
  const totals = {};
  for (const k of Object.keys(KINDS)) totals[k] = 0;
  for (const it of items) {
    const hit = SKU_CREDITS[String(it.sku || "").trim().toUpperCase()];
    if (hit) totals[hit.kind] += hit.credits * (parseInt(it.quantity, 10) || 1);
  }
  return totals;
}

function orderEmail(order) {
  const e = order.email ||
            (order.customer && order.customer.email) ||
            (order.contact_email) || "";
  return String(e).trim().toLowerCase();
}

/* ---------- מעקב הזמנות ---------- */

/* הגבלת קצב לחיפוש: 10 ניסיונות ל-IP ב-10 דקות — מונע ניחוש של מספרי הזמנה */
const trackHits = new Map();
function trackLimited(req) {
  const fwd = req.headers["x-forwarded-for"];
  const ip = (typeof fwd === "string" ? fwd.split(",")[0].trim() : "") || "unknown";
  const now = Date.now();
  const arr = (trackHits.get(ip) || []).filter(function (t) { return now - t < 600000; });
  if (arr.length >= 10) { trackHits.set(ip, arr); return true; }
  arr.push(now);
  trackHits.set(ip, arr);
  if (trackHits.size > 5000) trackHits.clear();
  return false;
}

/* חיפוש מוצלח של המנהל לא נספר — אחרת הוא נחסם אחרי 10 הזמנות */
function trackUncount(req) {
  const fwd = req.headers["x-forwarded-for"];
  const ip = (typeof fwd === "string" ? fwd.split(",")[0].trim() : "") || "unknown";
  const arr = trackHits.get(ip);
  if (arr) arr.pop();
}

/* המייל של העסק ידוע ללקוחות, ולכן הוא לבדו לא פותח כלום — חייבים גם קוד */
const TRACK_ADMIN_EMAIL = "elronprint@gmail.com";
function adminCodeState(code) {
  const real = String(process.env.TRACK_ADMIN_CODE || "").trim();
  if (real.length < 8) return "unset";
  const a = crypto.createHash("sha256").update(real).digest();
  const b = crypto.createHash("sha256").update(String(code || "").trim()).digest();
  return crypto.timingSafeEqual(a, b) ? "ok" : "bad";
}

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function orderStatus(order) {
  if (order.cancelled_at) return "cancelled";
  const fs = order.fulfillment_status;
  const ff = Array.isArray(order.fulfillments) ? order.fulfillments : [];
  if (ff.some(function (f) { return f.shipment_status === "delivered"; }) && fs === "fulfilled") return "delivered";
  if (fs === "fulfilled") return "shipped";
  if (fs === "partial") return "partial";
  if (order.financial_status === "pending") return "pending";
  return "processing";
}

function trackingRow(order) {
  const ff = Array.isArray(order.fulfillments) ? order.fulfillments : [];
  const tracking = [];
  for (const f of ff) {
    if (f.status === "cancelled") continue;
    const nums = Array.isArray(f.tracking_numbers) && f.tracking_numbers.length ? f.tracking_numbers
               : (f.tracking_number ? [f.tracking_number] : []);
    const urls = Array.isArray(f.tracking_urls) ? f.tracking_urls : (f.tracking_url ? [f.tracking_url] : []);
    if (!nums.length && !urls.length) {
      tracking.push({ company: f.tracking_company || "", number: "", url: "", shipment: f.shipment_status || "", at: f.created_at || null });
    }
    nums.forEach(function (n, i) {
      tracking.push({ company: f.tracking_company || "", number: String(n), url: urls[i] || urls[0] || "",
                      shipment: f.shipment_status || "", at: f.created_at || null });
    });
  }
  const items = (Array.isArray(order.line_items) ? order.line_items : []).map(function (it) {
    return { title: String(it.title || ""), variant: String(it.variant_title || ""), qty: parseInt(it.quantity, 10) || 1 };
  });
  return {
    order_id: order.id,
    order_number: parseInt(order.order_number, 10) || parseInt(String(order.name || "").replace(/\D/g, ""), 10) || null,
    email: orderEmail(order),
    status: orderStatus(order),
    tracking: tracking,
    items: items,
    ordered_at: order.created_at || null,
    source_updated_at: order.updated_at || new Date().toISOString(),
    updated_at: new Date().toISOString()
  };
}

/* שומר את מצב ההזמנה. webhooks יכולים להגיע לא לפי הסדר — עדכון ישן לא דורס חדש. */
async function saveTracking(order) {
  if (!order || !order.id) return;
  const row = trackingRow(order);
  const cur = await sbGet("order_tracking?order_id=eq." + enc(order.id) + "&select=source_updated_at&limit=1");
  if (cur[0] && cur[0].source_updated_at &&
      new Date(cur[0].source_updated_at).getTime() > new Date(row.source_updated_at).getTime()) {
    return;
  }
  await sbPost("order_tracking?on_conflict=order_id", row, "resolution=merge-duplicates,return=minimal");
}

async function handleTrack(req, res, raw) {
  cors(res);
  if (trackLimited(req)) {
    return res.status(429).json({ error: "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." });
  }
  let body = {};
  try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch (e) { body = {}; }
  if (body && body.action === "delivered") return handleDeliveredList(res, body);
  const num = parseInt(String(body.order || "").replace(/\D/g, ""), 10);
  const email = String(body.email || "").trim().toLowerCase();
  if (!num || !email || email.indexOf("@") < 0) {
    return res.status(400).json({ error: "יש להזין מספר הזמנה וכתובת מייל." });
  }
  const isAdmin = email === TRACK_ADMIN_EMAIL;
  if (isAdmin) {
    const state = adminCodeState(body.code);
    if (state === "unset") return res.status(503).json({ error: "קוד מנהל עוד לא הוגדר בשרת." });
    if (state !== "ok") return res.status(403).json({ error: "קוד מנהל שגוי." });
    trackUncount(req);
  }
  try {
    const rows = await sbGet(
      "order_tracking?order_number=eq." + enc(num) + (isAdmin ? "" : "&email=eq." + enc(email)) +
      "&select=order_number,status,tracking,items,ordered_at,updated_at&limit=1"
    );
    if (!rows.length) {
      // אותה תשובה גם כשמספר ההזמנה קיים עם מייל אחר — לא חושפים שההזמנה קיימת
      return res.status(404).json({ error: "notfound" });
    }
    return res.status(200).json({ ok: true, order: rows[0] });
  } catch (e) {
    console.error("[track] lookup failed", String(e && e.message ? e.message : e));
    return res.status(500).json({ error: "שגיאה זמנית. נסו שוב בעוד רגע." });
  }
}

/* ---------- סימון "נמסר" ---------- */

/* false = רק רשימה, שום דבר לא נכתב לשופיפיי ושום לקוח לא מקבל מייל. */
const DELIVERED_LIVE = true;
/* רק משלוחים שנמסרו אחרי המועד הזה. לקוחות ישנים לא יקבלו מייל. */
const DELIVERED_SINCE = Date.parse("2026-12-28T16:00:00+02:00");
const PRINTIFY_SHOP = "26392235";
const SHOPIFY_SHOP = "mxgb4q-em.myshopify.com";
const SHOPIFY_API = "https://" + SHOPIFY_SHOP + "/admin/api/2026-10/graphql.json";

function normTracking(n) { return String(n || "").replace(/\s+/g, "").toUpperCase(); }

/* כל המשלוחים ש-Printify מסמן כנמסרו. עד 10 הזמנות בעמוד — מגבלה של Printify. */
async function printifyDelivered() {
  const token = String(process.env.PRINTIFY_TOKEN || "").trim();
  if (!token) throw new Error("NO_PRINTIFY_TOKEN");
  const out = [];
  for (let page = 1; page <= 10; page++) {
    const r = await fetch("https://api.printify.com/v1/shops/" + PRINTIFY_SHOP + "/orders.json?limit=10&page=" + page, {
      headers: { Authorization: "Bearer " + token, "User-Agent": "NodeJS" }
    });
    if (r.status === 401 || r.status === 403) throw new Error("BAD_PRINTIFY_TOKEN");
    if (!r.ok) throw new Error("Printify orders -> " + r.status);
    const j = await r.json();
    const rows = Array.isArray(j.data) ? j.data : [];
    for (const o of rows) {
      const label = String((o.metadata && o.metadata.shop_order_label) || "");
      for (const sh of (Array.isArray(o.shipments) ? o.shipments : [])) {
        if (!sh.delivered_at || !sh.number) continue;
        out.push({ label: label, number: normTracking(sh.number), delivered_at: sh.delivered_at });
      }
    }
    if (rows.length < 10 || (j.last_page && page >= j.last_page)) break;
  }
  return out;
}

/* Printify שולח תאריך בלי אזור זמן ("2026-12-28 10:00:00+00:00" או בלי הסיומת) */
function deliveredTime(v) {
  let t = String(v || "").trim().replace(" ", "T");
  if (t && !/(Z|[+-]\d\d:?\d\d)$/i.test(t)) t += "Z";
  const n = Date.parse(t);
  return isNaN(n) ? 0 : n;
}

async function shopifyToken() {
  const id = String(process.env.SHOPIFY_API_CLIENT_ID || "").trim();
  const secret = String(process.env.SHOPIFY_API_CLIENT_SECRET || "").trim();
  if (!id || !secret) throw new Error("NO_SHOPIFY_KEY");
  const r = await fetch("https://" + SHOPIFY_SHOP + "/admin/oauth/access_token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: id, client_secret: secret })
  });
  const j = await r.json().catch(function () { return {}; });
  if (!r.ok || !j.access_token) throw new Error("BAD_SHOPIFY_KEY");
  return j.access_token;
}

async function shopifyGql(token, query, variables) {
  const r = await fetch(SHOPIFY_API, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": token },
    body: JSON.stringify({ query: query, variables: variables || {} })
  });
  const j = await r.json().catch(function () { return {}; });
  if (!r.ok || j.errors || !j.data) throw new Error("Shopify -> " + r.status + " " + JSON.stringify(j.errors || "").slice(0, 300));
  return j.data;
}

/* מספר מעקב → המשלוח בשופיפיי. מספר שמופיע ביותר ממשלוח אחד מסומן null — לא מנחשים. */
async function shopifyShipments(token) {
  const map = new Map();
  const d = await shopifyGql(token,
    "{orders(first:100,sortKey:CREATED_AT,reverse:true,query:\"fulfillment_status:shipped OR fulfillment_status:partial\")" +
    "{nodes{name cancelledAt fulfillments(first:10){id status displayStatus trackingInfo(first:10){number}}}}}");
  for (const o of d.orders.nodes) {
    if (o.cancelledAt) continue;
    for (const f of o.fulfillments) {
      if (f.status !== "SUCCESS") continue;
      for (const t of f.trackingInfo) {
        const n = normTracking(t.number);
        if (!n) continue;
        map.set(n, map.has(n) && map.get(n) && map.get(n).id !== f.id ? null : { id: f.id, order: o.name, done: f.displayStatus === "DELIVERED" });
      }
    }
  }
  return map;
}

/* מחזיר מה ייעשה עם כל משלוח. כותב לשופיפיי רק כש-write=true וגם DELIVERED_LIVE=true. */
async function runDelivered(write) {
  const live = write === true && DELIVERED_LIVE === true;
  const list = await printifyDelivered();
  let token = "", ships = null;
  try {
    token = await shopifyToken();
    ships = await shopifyShipments(token);
  } catch (e) {
    if (live || String(e.message) !== "NO_SHOPIFY_KEY") throw e;   // במצב רשימה אפשר גם בלי מפתח שופיפיי
  }
  const rows = [], seen = new Set();
  for (const s of list) {
    if (seen.has(s.number)) continue;
    seen.add(s.number);
    const row = { order: s.label, number: s.number, delivered_at: s.delivered_at, result: "" };
    rows.push(row);
    if (deliveredTime(s.delivered_at) < DELIVERED_SINCE) { row.result = "old"; continue; }
    if (!ships) { row.result = "would-mark"; continue; }
    const hit = ships.get(s.number);
    if (!hit) { row.result = "no-match"; continue; }
    row.order = hit.order;
    if (hit.done) { row.result = "already"; continue; }
    if (!live) { row.result = "would-mark"; continue; }
    try {
      const d = await shopifyGql(token,
        "mutation($e:FulfillmentEventInput!){fulfillmentEventCreate(fulfillmentEvent:$e){fulfillmentEvent{id} userErrors{message}}}",
        { e: { fulfillmentId: hit.id, status: "DELIVERED" } });
      const errs = d.fulfillmentEventCreate.userErrors || [];
      row.result = errs.length ? "failed" : "marked";
      if (errs.length) console.error("[delivered]", hit.order, errs[0].message);
    } catch (e) {
      row.result = "failed";
      console.error("[delivered]", hit.order, String(e.message));
    }
  }
  return { live: DELIVERED_LIVE, shopify: !!ships, rows: rows };
}

const DELIVERED_ERRORS = {
  NO_PRINTIFY_TOKEN: "המפתח של Printify עוד לא הוכנס לשרת.",
  BAD_PRINTIFY_TOKEN: "Printify לא קיבל את המפתח. צריך ליצור מפתח חדש.",
  NO_SHOPIFY_KEY: "המפתח של שופיפיי עוד לא הוכנס לשרת.",
  BAD_SHOPIFY_KEY: "שופיפיי לא קיבל את המפתח."
};

/* הרשימה, אחרי קוד מנהל. לעולם לא כותבת לשופיפיי. */
async function handleDeliveredList(res, body) {
  const state = adminCodeState(body.code);
  if (state === "unset") return res.status(503).json({ error: "קוד מנהל עוד לא הוגדר בשרת." });
  if (state !== "ok") return res.status(403).json({ error: "קוד מנהל שגוי." });
  try {
    return res.status(200).json(await runDelivered(false));
  } catch (e) {
    const m = String(e && e.message ? e.message : e);
    console.error("[delivered] list failed", m);
    return res.status(502).json({ error: DELIVERED_ERRORS[m] || "הבדיקה נכשלה. נסו שוב בעוד רגע." });
  }
}

/* GET: מתזמן Vercel (עם CRON_SECRET) מריץ את הסימון. כל אחד אחר מקבל רק טופס שמבקש קוד. */
async function handleDeliveredGet(req, res) {
  const auth = String(req.headers.authorization || "");
  if (auth) {
    const secret = String(process.env.CRON_SECRET || "");
    const a = crypto.createHash("sha256").update("Bearer " + secret).digest();
    const b = crypto.createHash("sha256").update(auth).digest();
    if (secret.length < 16 || !crypto.timingSafeEqual(a, b)) return res.status(401).send("unauthorized");
    if (!DELIVERED_LIVE) return res.status(200).send("list mode");
    try {
      const out = await runDelivered(true);
      const count = function (k) { return out.rows.filter(function (r) { return r.result === k; }).length; };
      console.log("[delivered] marked", count("marked"), "failed", count("failed"), "no-match", count("no-match"));
      return res.status(count("failed") ? 500 : 200).send("done");
    } catch (e) {
      console.error("[delivered] run failed", String(e && e.message ? e.message : e));
      return res.status(500).send("failed");
    }
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(DELIVERED_PAGE);
}

const DELIVERED_PAGE = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>משלוחים שנמסרו</title>
<style>body{margin:0;background:#141414;color:#efecec;font:16px/1.6 Arial,sans-serif;padding:20px}
main{max-width:560px;margin:auto}h1{font-size:22px;margin:0 0 4px}p{margin:0 0 14px;color:#bbb}
input,button{width:100%;box-sizing:border-box;font:inherit;padding:13px;border-radius:8px;margin:0 0 10px}
input{background:#1f1f1f;color:#fff;border:1px solid #555}button{background:#00fc25;color:#111;border:0;font-weight:700}
.r{border:1px solid #333;border-radius:8px;padding:12px;margin:0 0 8px}.r b{display:block}.r.go{border-color:#00fc25}
#m{font-weight:700;color:#fff}</style></head><body><main><h1>משלוחים שנמסרו</h1>
<p>רשימה בלבד. הדף הזה לא שולח מייל לאף לקוח.</p>
<form id="f"><input id="c" type="password" autocomplete="off" placeholder="קוד מנהל" aria-label="קוד מנהל"><button id="b">הצג רשימה</button></form>
<p id="m" role="status"></p><div id="l"></div></main><script>
(function(){var T={"would-mark":"יסומן כנמסר, והלקוח יקבל מייל","old":"נמסר לפני ההפעלה. לא יישלח מייל","already":"כבר מסומן כנמסר","no-match":"לא נמצאה הזמנה עם מספר המעקב הזה","marked":"סומן"};
var $=function(i){return document.getElementById(i)};
$("f").addEventListener("submit",function(e){e.preventDefault();$("b").disabled=true;$("m").textContent="בודק ב-Printify...";$("l").textContent="";
fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"delivered",code:$("c").value})})
.then(function(r){return r.json()}).then(function(d){
if(d.error){$("m").textContent=d.error;return}
var n=d.rows.filter(function(x){return x.result==="would-mark"}).length;
$("m").textContent="נמצאו "+d.rows.length+" משלוחים שנמסרו. "+(n?n+" מהם יסומנו.":"אין כרגע מה לסמן.");
d.rows.forEach(function(x){var v=document.createElement("div");v.className="r"+(x.result==="would-mark"?" go":"");
var b=document.createElement("b");b.textContent="הזמנה "+(x.order||"ידנית");v.appendChild(b);
["מעקב: "+x.number,"נמסר: "+String(x.delivered_at).slice(0,10).split("-").reverse().join("."),T[x.result]||x.result].forEach(function(t){var s=document.createElement("div");s.textContent=t;v.appendChild(s)});
$("l").appendChild(v)})}).catch(function(){$("m").textContent="אין תשובה מהשרת. נסה שוב."}).then(function(){$("b").disabled=false})})})();
</script></body></html>`;

/* ---------- handler ---------- */

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    cors(res);
    return res.status(204).end();
  }
  /* המתזמן של Vercel מגיע ל-/api/order-paid בלי job, עם כותרת Authorization */
  if (req.method === "GET" && (req.headers.authorization || /[?&]job=delivered(&|$)/.test(String(req.url || "")))) {
    return handleDeliveredGet(req, res);
  }
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST בלבד" });
  }

  let raw;
  try {
    raw = await rawBody(req);
  } catch (e) {
    console.error("[order-paid] could not read body:", e);
    return res.status(400).send("bad body");
  }

  /* בקשה מדף "מעקב הזמנה" — אין לה חתימת שופיפיי */
  if (!req.headers["x-shopify-hmac-sha256"]) {
    return handleTrack(req, res, raw);
  }

  if (!validSignature(raw, req.headers["x-shopify-hmac-sha256"])) {
    // לא מפרטים למה — מי שמזייף לא צריך רמזים
    console.warn("[order-paid] rejected: bad or missing signature");
    return res.status(401).send("unauthorized");
  }

  let order;
  try {
    order = JSON.parse(raw.toString("utf8"));
  } catch (e) {
    return res.status(400).send("bad json");
  }

  /* מעקב הזמנות: כל webhook של הזמנה מעדכן את הטבלה. כישלון כאן לא עוצר זיכוי קרדיטים. */
  const topic = String(req.headers["x-shopify-topic"] || "");
  if (topic.indexOf("fulfillments/") === 0) {
    return res.status(200).send("fulfillment topic ignored — orders/updated carries tracking");
  }
  try {
    await saveTracking(order);
  } catch (e) {
    console.error("[track] save failed for order", order.id, String(e && e.message ? e.message : e));
    if (topic && topic !== "orders/paid") return res.status(500).send("retry");
  }
  /* זיכוי קרדיטים רק על orders/paid — אחרת כל עדכון הזמנה היה מנסה לזכות */
  if (topic && topic !== "orders/paid") {
    return res.status(200).send("tracking saved");
  }

  const totals = creditsInOrder(order);
  const email = orderEmail(order);
  const kinds = Object.keys(totals).filter(function (k) { return totals[k] > 0; });

  // הזמנה של חולצות בלבד — לא נוגעים בה, ומחזירים 200 כדי ששופיפיי לא ינסה שוב
  if (!kinds.length) {
    console.log("[order-paid] order", order.id, "has no credit items — ignored");
    return res.status(200).send("no credit items");
  }

  if (!email || email.indexOf("@") < 0) {
    // 200 בכוונה: ניסיון חוזר לא יעזור, אין מייל בהזמנה. נרשם ללוג לטיפול ידני.
    console.error("[order-paid] order", order.id, "has no email — MANUAL GRANT NEEDED,",
                  JSON.stringify(totals));
    return res.status(200).send("no email");
  }

  const reference = "order:" + order.id;

  try {
    /* הלקוח נטען פעם אחת, עם שתי העמודות, כדי לא לפנות למסד לכל סוג בנפרד. */
    let found = await sbGet(
      "students?email=eq." + enc(email) +
      "&select=id,avatar_credits,design_credits,document_credits,buslane_until&limit=1"
    );
    let student = found[0];
    if (!student) {
      const created = await sbPost("students", { email: email });
      student = created[0];
    }
    if (!student) throw new Error("could not find or create student for " + email);

    const done = [];
    for (const kind of kinds) {
      const spec = KINDS[kind];
      const amount = totals[kind];

      /* בדיקת כפילות לכל סוג בנפרד, בטבלה שלו. שופיפיי שולח את אותו webhook שוב
         בכל תשובה שאינה 200 — ואם בניסיון קודם רק אחד מהסוגים הצליח, הבדיקה הזו
         מדלגת עליו ומשלימה רק את מה שחסר, במקום לזכות פעמיים או לוותר על השני. */
      const seen = await sbGet(
        spec.table + "?reference=eq." + enc(reference) + "&select=id&limit=1"
      );
      if (seen.length) {
        console.log("[order-paid] order", order.id, spec.label, "already granted — skipped");
        continue;
      }

      let next;
      if (kind === "buslane") {
        /* ימים, לא קרדיטים: מוסיפים 30 יום מהמאוחר מבין עכשיו לבין סוף המנוי הנוכחי */
        const cur = student[spec.column] ? new Date(student[spec.column]).getTime() : 0;
        next = new Date(Math.max(Date.now(), cur) + amount * 86400000).toISOString();
      } else {
        next = (student[spec.column] || 0) + amount;
      }
      const patch = {};
      patch[spec.column] = next;
      await sbPatch("students?id=eq." + enc(student.id), patch);
      await sbPost(
        spec.table,
        { student_id: student.id, credits: amount, reference: reference },
        "return=minimal"
      );
      student[spec.column] = next;
      done.push(amount + " " + spec.label + " -> " + next);
    }

    if (!done.length) {
      console.log("[order-paid] order", order.id, "was already fully granted");
      return res.status(200).send("already granted");
    }

    console.log("[order-paid] granted", done.join(", "), "to", email, "(order", order.id + ")");
    return res.status(200).send("ok");

  } catch (e) {
    // 500 בכוונה: שופיפיי ינסה שוב, וההגנה על כפילות למעלה תמנע זיכוי כפול.
    console.error("[order-paid] FAILED for order", order.id, email, String(e && e.message ? e.message : e));
    return res.status(500).send("retry");
  }
}
