// api/auth.js — התחברות עצמאית לאקדמיה (קוד חד-פעמי למייל)
//
// מחליף את ההתחברות של שופיפיי. התלמיד מקליד מייל בעמוד האקדמיה, מקבל קוד
// בן 6 ספרות, מקליד אותו באותו עמוד — ונכנס. הוא לא עוזב את הדף.
//
// ארבע פעולות, קובץ אחד:
//   POST {action:"send",    email}        -> שולח קוד למייל
//   POST {action:"verify",  email, code}  -> מחזיר token
//   POST {action:"session", token}        -> {loggedIn, email}
//   POST {action:"logout",  token}        -> מוחק את הסשן
//   POST {action:"balance", token}        -> {loggedIn, email, freeLeft, credits}
//   POST {action:"consume", token, tool}  -> מחייב שימוש אחד בכלי (חינם/קרדיט/בעלים)
//   POST {action:"grant", secret, email, credits, reference} -> מוסיף קרדיטים לכלי העיצוב
//   POST {action:"buslaneStatus", token} / {action:"buslaneData", token} -> מנוי נת"צ
//   POST {action:"buslanePlay", token, purchaseToken} -> אימות מנוי Google Play והארכת המנוי
//   POST {action:"adminList",    token}                -> רשימת נרשמים (בעלים בלבד)
//   POST {action:"adminCredits", token, email, amount} -> שינוי קרדיטים (בעלים בלבד)
//   POST {action:"englishChat", token, messages}       -> שיחה חופשית עם המורה באפליקציית האנגלית (בעלים בלבד)
//   send עם app:"english" שולח קוד רק למייל בעלים — האפליקציה סגורה לכל השאר בינתיים.
//
// balance/grant משרתים את כלי "עיצוב מחדש", שחולק את אותן טבלאות students/sessions —
// מי שנרשם לאקדמיה מזוהה גם בכלי, ולהפך. grant מוגן בסוד נפרד (DESIGN_GRANT_SECRET)
// והוא idempotent לפי reference, כך שאותה הזמנה לא תזוכה פעמיים.
//
// אותה תבנית כמו me.js / lessons.js / progress.js: אימות חתימת App Proxy,
// fetch רגיל מול Supabase REST, בלי חבילות npm חדשות.

import crypto from "crypto";
import tls from "tls";
import { BUSLANE_JSON } from "./_buslane-data.js";
import { playCheck, playAcknowledge } from "./_play.js";

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_KEY;
const APP_SECRET   = process.env.SHOPIFY_APP_SECRET;
const RESEND_KEY   = process.env.RESEND_API_KEY;
// גיבוי: כשהמכסה של Resend נגמרת, קוד הכניסה נשלח דרך Gmail
const GMAIL_USER   = process.env.GMAIL_USER || "elronprint@gmail.com";
const GMAIL_PASS   = String(process.env.GMAIL_APP_PASSWORD || "").replace(/\s+/g, "");

const FROM             = "אלרון פרינט <academy@elronprint.co.il>";
const CODE_TTL_MIN     = 10;   // תוקף הקוד בדקות
const SESSION_TTL_DAYS = 30;   // כמה זמן התלמיד נשאר מחובר
const MAX_ATTEMPTS     = 5;    // ניחושים לקוד לפני שהוא נפסל
const MAX_SENDS_PER_HR = 5;    // כמה קודים אפשר לבקש לאותו מייל בשעה
const FREE_RUNS        = 1;    // עיצוב חינם אחד לחשבון בכלי "עיצוב מחדש" (חייב להיות זהה ל-reimagine.js)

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

async function sbDelete(path) {
  const r = await fetch(SUPABASE_URL + "/rest/v1/" + path, {
    method: "DELETE",
    headers: sbHeaders({ Prefer: "return=minimal" })
  });
  if (!r.ok) throw new Error("Supabase DELETE " + path + " -> " + r.status + " " + (await r.text()));
}

/* ---------- חתימת App Proxy ---------- */

function verifyProxySignature(query) {
  if (!APP_SECRET) return false;
  const rest = Object.assign({}, query);
  const signature = rest.signature;
  delete rest.signature;
  if (!signature) return false;

  const msg = Object.keys(rest).sort().map(function (k) {
    const v = rest[k];
    return k + "=" + (Array.isArray(v) ? v.join(",") : v);
  }).join("");

  const digest = crypto.createHmac("sha256", APP_SECRET).update(msg).digest("hex");
  try {
    return crypto.timingSafeEqual(
      Buffer.from(digest, "utf8"),
      Buffer.from(String(signature), "utf8")
    );
  } catch (e) {
    return false;
  }
}

/* ---------- עזרים ---------- */

// הקוד והטוקן אף פעם לא נשמרים כמו שהם — רק הטביעה שלהם
function hash(s) {
  return crypto.createHmac("sha256", APP_SECRET || "fallback").update(String(s)).digest("hex");
}

function normEmail(s) {
  return String(s || "").trim().toLowerCase();
}

function validEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) && s.length <= 254;
}

function newCode() {
  // 6 ספרות, מקור אקראי אמיתי
  return String(crypto.randomInt(100000, 1000000));
}

function newToken() {
  return crypto.randomBytes(32).toString("hex");
}

function plus(ms) {
  return new Date(Date.now() + ms).toISOString();
}

const enc = encodeURIComponent;

/* ---------- שליחת המייל ---------- */

// כותרת בעברית לפי RFC 2047, מחולקת לקטעים קצרים בלי לחתוך אות באמצע
function mimeWord(text) {
  const parts = [];
  let cur = "";
  for (const ch of String(text)) {
    if (Buffer.byteLength(cur + ch, "utf8") > 42) { parts.push(cur); cur = ""; }
    cur += ch;
  }
  if (cur) parts.push(cur);
  return parts.map(function (p) {
    return "=?UTF-8?B?" + Buffer.from(p, "utf8").toString("base64") + "?=";
  }).join("\r\n ");
}

// שליחה דרך smtp.gmail.com:465 (TLS), בלי חבילות npm
async function sendViaGmail(to, fromName, subject, html) {
  if (/[\s<>]/.test(to)) throw new Error("Gmail: bad recipient");
  const message = [
    "From: " + mimeWord(fromName) + " <" + GMAIL_USER + ">",
    "To: <" + to + ">",
    "Subject: " + mimeWord(subject),
    "Date: " + new Date().toUTCString().replace("GMT", "+0000"),
    "Message-ID: <" + crypto.randomUUID() + "@elronprint.co.il>",
    "MIME-Version: 1.0",
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(html, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n")
  ].join("\r\n");

  // [מה שולחים, איזה קוד תשובה מצפים לקבל]
  const steps = [
    [null, "220"],
    ["EHLO elronprint.co.il", "250"],
    ["AUTH PLAIN " + Buffer.from("\0" + GMAIL_USER + "\0" + GMAIL_PASS).toString("base64"), "235"],
    ["MAIL FROM:<" + GMAIL_USER + ">", "250"],
    ["RCPT TO:<" + to + ">", "250"],
    ["DATA", "354"],
    [message + "\r\n.", "250"]
  ];

  await new Promise(function (resolve, reject) {
    let i = 0, buf = "", done = false;
    const sock = tls.connect({ host: "smtp.gmail.com", port: 465, servername: "smtp.gmail.com" });
    const timer = setTimeout(function () { finish(new Error("Gmail: timeout")); }, 8000);
    function finish(err) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (err) { sock.destroy(); reject(err); }
      else { sock.end("QUIT\r\n"); resolve(); }
    }
    sock.setEncoding("utf8");
    sock.on("error", finish);
    sock.on("close", function () { finish(new Error("Gmail: connection closed")); });
    sock.on("data", function (chunk) {
      if (done) return;
      buf += chunk;
      // תשובה מלאה מסתיימת בשורה "250 ..." (ולא "250-...")
      if (!/^\d{3} [^\n]*\r?\n$/m.test(buf.slice(buf.lastIndexOf("\n", buf.length - 2) + 1))) return;
      const reply = buf;
      buf = "";
      if (reply.slice(0, 3) !== steps[i][1]) {
        return finish(new Error("Gmail step " + i + " -> " + reply.trim().slice(0, 200)));
      }
      i++;
      if (i === steps.length) return finish();
      sock.write(steps[i][0] + "\r\n");
    });
  });
}

/* ---------- התראות לבעלים (ntfy) ---------- */

const QUOTA_ALERTS  = [80, 95, 100];        // באיזה מספר מיילים יומי להתריע (המכסה החינמית: 100)
const BACKUP_QUIET  = 30 * 60 * 1000;       // לא לחזור על "עברנו לגיבוי" יותר מפעם בחצי שעה
let lastBackupAlert = 0;

// הערוץ ב-ntfy ציבורי למי שיודע את שמו, לכן לא שולחים כתובת מלאה של לקוח
function maskEmail(email) {
  const at = String(email).lastIndexOf("@");
  return String(email).slice(0, Math.min(2, at)) + "***" + String(email).slice(at);
}

async function sendViaResend(to, from, subject, html) {
  const r = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + RESEND_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ from: from, to: [to], subject: subject, html: html }),
    signal: AbortSignal.timeout(8000)
  });
  if (!r.ok) throw new Error("Resend -> " + r.status + " " + (await r.text()).slice(0, 200));
  return parseInt(r.headers.get("x-resend-daily-quota"), 10) || 0;
}

// לעולם לא זורקת שגיאה: התראה שנכשלה לא תפיל כניסה של לקוח
async function alertOwner(title, message, priority) {
  const topic = String(process.env.NTFY_TOPIC || "").trim();
  try {
    if (!topic) throw new Error("NTFY_TOPIC missing");
    const r = await fetch("https://ntfy.sh/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ topic: topic, title: title, message: message, priority: priority }),
      signal: AbortSignal.timeout(4000)
    });
    if (!r.ok) throw new Error("ntfy -> " + r.status);
    return true;
  } catch (e) {
    console.error("alert via ntfy failed:", e && e.message);
  }
  // ntfy לא זמין: מנסים להתריע במייל
  const html = '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px">' + message + "</div>";
  try { await sendViaGmail(GMAIL_USER, 'התראת נת"צ - שרת', title, html); return false; } catch (e) {}
  try { await sendViaResend(GMAIL_USER, FROM, title, html); } catch (e) { console.error("alert failed everywhere"); }
  return false;
}

async function alertQuota(used) {
  if (QUOTA_ALERTS.indexOf(used) === -1) return;
  await alertOwner(
    used >= 100 ? "🟡 המכסה היומית של Resend נגמרה" : "🟡 המכסה של Resend כמעט נגמרה",
    "נשלחו היום " + used + " מתוך 100 מיילים. אם Resend יפסיק לשלוח, הקודים יצאו דרך Gmail.", 3);
}

// בדיקה יומית: מייל אמיתי לבעלים בכל אחד משני המסלולים, ואז התראה אחת עם התוצאה
async function doMailCheck() {
  const html = '<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px">בדיקה אוטומטית. אין צורך לעשות כלום.</div>';
  let used = 0;
  const results = await Promise.allSettled([
    sendViaResend(GMAIL_USER, FROM, "בדיקת מייל יומית: Resend עובד", html).then(function (n) { used = n; }),
    sendViaGmail(GMAIL_USER, 'התראת נת"צ', "בדיקת מייל יומית: Gmail עובד", html)
  ]);
  const ok = results.map(function (x) { return x.status === "fulfilled"; });
  results.forEach(function (x, i) {
    if (!ok[i]) console.error("mailcheck " + (i ? "gmail" : "resend") + " failed:", x.reason && x.reason.message);
  });
  const lines = "Resend: " + (ok[0] ? "תקין" : "לא עובד") + "\nGmail (גיבוי): " + (ok[1] ? "תקין" : "לא עובד");
  const all = ok[0] && ok[1], none = !ok[0] && !ok[1];
  const alerted = await alertOwner(
    all ? "🟢 המיילים תקינים" : none ? "🔴 שני מסלולי המייל לא עובדים" : "🟠 מסלול מייל אחד לא עובד",
    lines + (none ? "\nלקוחות לא יכולים לקבל קוד כניסה." : ""), all ? 2 : none ? 5 : 4);
  return { resend: ok[0], gmail: ok[1], alertSent: alerted, usedToday: used };
}

async function sendCodeEmail(email, code, brand) {
  // brand === "netz": מייל בשם "התראת נת\"צ" (אפליקציית הנת"צ). כל השאר: אלרון פרינט כמו היום.
  const netz = brand === "netz";
  const NAME = netz ? 'התראת נת"צ' : "אלרון פרינט";
  const SUB  = netz ? 'התראה בכניסה לנתיב תחבורה ציבורית' : "כלי ה-AI של אלרון פרינט";
  const html =
    '<div dir="rtl" style="font-family:Arial,Helvetica,sans-serif;background:#f6f7f9;padding:32px">' +
      '<div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px;text-align:center">' +
        '<h1 style="margin:0 0 4px;font-size:22px;color:#111">' + NAME + '</h1>' +
        '<p style="margin:0 0 20px;color:#888;font-size:14px">' + SUB + '</p>' +
        '<p style="margin:0 0 24px;color:#555;font-size:15px">זה קוד הכניסה שלך:</p>' +
        '<div style="font-size:38px;font-weight:700;letter-spacing:10px;color:#2f6fed;' +
             'background:#f0f4ff;border-radius:10px;padding:18px 0;margin-bottom:24px">' + code + '</div>' +
        '<p style="margin:0 0 6px;color:#555;font-size:14px">הקוד תקף ל-' + CODE_TTL_MIN + ' דקות.</p>' +
        '<p style="margin:0;color:#999;font-size:13px">אם לא ביקשת קוד — אפשר להתעלם מהמייל הזה.</p>' +
      '</div>' +
      '<p style="text-align:center;color:#aaa;font-size:12px;margin-top:20px">elronprint.co.il</p>' +
    '</div>';

  const subject = (netz ? 'קוד הכניסה שלך להתראת נת"צ: ' : "קוד הכניסה שלך לאלרון פרינט: ") + code;

  let used = 0;
  try {
    used = await sendViaResend(email, netz ? 'התראת נת"צ <academy@elronprint.co.il>' : FROM, subject, html);
  } catch (first) {
    console.warn("Resend failed, trying Gmail:", first && first.message);
    try {
      if (!GMAIL_PASS) throw new Error("GMAIL_APP_PASSWORD missing");
      await sendViaGmail(email, NAME, subject, html);
    } catch (second) {
      console.error("Gmail failed too:", second && second.message);
      await alertOwner("🔴 לקוח לא קיבל קוד כניסה",
        "גם Resend וגם Gmail נכשלו. הלקוח: " + maskEmail(email), 5);
      throw second;
    }
    if (Date.now() - lastBackupAlert > BACKUP_QUIET) {
      lastBackupAlert = Date.now();
      await alertOwner("🟠 Resend לא שלח, עברנו ל-Gmail",
        "הלקוח קיבל את הקוד דרך Gmail. אין צורך לעשות כלום כרגע.", 4);
    }
    return;
  }
  await alertQuota(used);
}

/* ---------- סשן ---------- */

async function studentByToken(token) {
  if (!token || String(token).length < 32) return null;
  const rows = await sbGet(
    "sessions?token_hash=eq." + enc(hash(token)) +
    "&select=id,student_id,expires_at,students(id,email)&limit=1"
  );
  const s = rows[0];
  if (!s) return null;
  if (new Date(s.expires_at).getTime() < Date.now()) {
    await sbDelete("sessions?id=eq." + enc(s.id));
    return null;
  }
  // last_seen לא חייב להצליח — לא מפיל את הבקשה
  sbPatch("sessions?id=eq." + enc(s.id), { last_seen_at: new Date().toISOString() }).catch(function () {});
  return {
    sessionId: s.id,
    studentId: s.student_id,
    email: (s.students && s.students.email) || null
  };
}

/* ---------- הפעולות ---------- */

async function doSend(email, brand) {
  // חשבון הבדיקה של Google Play: לא שולחים מייל, הקוד הקבוע נמסר לבודק ב-Play Console
  if (isReviewEmail(email)) return { status: 200, body: { sent: true, ttlMinutes: CODE_TTL_MIN } };
  const since = new Date(Date.now() - 3600 * 1000).toISOString();
  const recent = await sbGet(
    "login_codes?email=eq." + enc(email) + "&created_at=gte." + enc(since) + "&select=id"
  );
  if (recent.length >= MAX_SENDS_PER_HR) {
    return { status: 429, body: { error: "ביקשת יותר מדי קודים. נסה שוב בעוד שעה." } };
  }

  const code = newCode();
  await sbPost("login_codes", {
    email: email,
    code_hash: hash(code),
    expires_at: plus(CODE_TTL_MIN * 60 * 1000)
  }, "return=minimal");

  await sendCodeEmail(email, code, brand);
  return { status: 200, body: { sent: true, ttlMinutes: CODE_TTL_MIN } };
}

async function doVerify(email, code) {
  if (!/^\d{6}$/.test(String(code || ""))) {
    return { status: 400, body: { error: "הקוד צריך להיות 6 ספרות." } };
  }

  // חשבון בדיקה לגוגל פלאי: מייל וקוד קבועים מתוך משתני סביבה בלבד (לא בקוד)
  const reviewEmail = String(process.env.REVIEW_LOGIN_EMAIL || "").trim().toLowerCase();
  const reviewCode = String(process.env.REVIEW_LOGIN_CODE || "");
  if (reviewEmail && reviewCode && email === reviewEmail && String(code) === reviewCode) {
    let found = await sbGet("students?email=eq." + enc(email) + "&select=id&limit=1");
    let studentId = found[0] && found[0].id;
    if (!studentId) {
      const created = await sbPost("students", { email: email });
      studentId = created[0] && created[0].id;
    }
    if (!studentId) return { status: 500, body: { error: "לא הצלחנו ליצור את התלמיד." } };
    const token = newToken();
    await sbPost("sessions", {
      token_hash: hash(token),
      student_id: studentId,
      expires_at: plus(SESSION_TTL_DAYS * 86400 * 1000)
    }, "return=minimal");
    return { status: 200, body: { token: token, email: email, loggedIn: true } };
  }

  const rows = await sbGet(
    "login_codes?email=eq." + enc(email) +
    "&used_at=is.null&order=created_at.desc&limit=" + MAX_SENDS_PER_HR +
    "&select=id,code_hash,expires_at,attempts"
  );
  const rec = rows[0];
  if (!rec) return { status: 400, body: { error: "לא נמצא קוד פעיל. בקש קוד חדש." } };

  if (new Date(rec.expires_at).getTime() < Date.now()) {
    return { status: 400, body: { error: "הקוד פג תוקף. בקש קוד חדש." } };
  }
  if (rec.attempts >= MAX_ATTEMPTS) {
    return { status: 429, body: { error: "יותר מדי ניסיונות. בקש קוד חדש." } };
  }
  // כל קוד שעדיין בתוקף מתקבל, לא רק האחרון: מי שביקש פעמיים יכול להקליד גם את הקוד מהמייל הראשון
  const active = rows.filter(function (r) {
    return new Date(r.expires_at).getTime() >= Date.now() && r.attempts < MAX_ATTEMPTS;
  });
  const wanted = hash(code);
  if (!active.some(function (r) { return r.code_hash === wanted; })) {
    await sbPatch("login_codes?id=eq." + enc(rec.id), { attempts: rec.attempts + 1 });
    return { status: 400, body: { error: "קוד שגוי. נסה שוב." } };
  }

  // אחרי כניסה מוצלחת כל הקודים הפתוחים של המייל נסגרים
  await sbPatch("login_codes?email=eq." + enc(email) + "&used_at=is.null", { used_at: new Date().toISOString() });

  // מוצאים או יוצרים את התלמיד לפי המייל
  let found = await sbGet("students?email=eq." + enc(email) + "&select=id&limit=1");
  let studentId = found[0] && found[0].id;
  if (!studentId) {
    const created = await sbPost("students", { email: email });
    studentId = created[0] && created[0].id;
  }
  if (!studentId) return { status: 500, body: { error: "לא הצלחנו ליצור את התלמיד." } };

  const token = newToken();
  await sbPost("sessions", {
    token_hash: hash(token),
    student_id: studentId,
    expires_at: plus(SESSION_TTL_DAYS * 86400 * 1000)
  }, "return=minimal");

  return { status: 200, body: { token: token, email: email, loggedIn: true } };
}

/* ---------- כלי "עיצוב מחדש": יתרה וזיכוי ---------- */

function isOwnerEmail(email) {
  const list = String(process.env.OWNER_EMAILS || "")
    .split(",")
    .map(function (x) { return x.trim().toLowerCase(); })
    .filter(Boolean);
  return !!email && list.indexOf(String(email).trim().toLowerCase()) !== -1;
}

/* ---------- מנוי נת"צ (10 ₪ לחודש) ----------
   buslane_until בטבלת students = עד מתי המנוי בתוקף. ריק = עוד לא נכנס אף פעם:
   בבדיקה הראשונה מתחיל ניסיון חינם. בעלים תמיד פעיל. הנתונים עצמם
   (buslaneData) לא יוצאים מהשרת למי שאין לו מנוי בתוקף. */
const BUSLANE_TRIAL_DAYS = 30;

function isReviewEmail(email) {
  const r = String(process.env.REVIEW_LOGIN_EMAIL || "").trim().toLowerCase();
  return !!r && !!process.env.REVIEW_LOGIN_CODE && String(email || "").trim().toLowerCase() === r;
}

async function buslaneState(s) {
  if (isOwnerEmail(s.email)) return { active: true, owner: true, until: null };
  // חשבון הבדיקה של Google Play: תמיד פעיל, כדי שהבודק יראה את כל האפליקציה
  if (isReviewEmail(s.email)) return { active: true, owner: false, until: new Date(Date.now() + 365 * 86400000).toISOString(), trial: false };
  const rows = await sbGet("students?id=eq." + enc(s.studentId) + "&select=buslane_until&limit=1");
  let until = rows[0] && rows[0].buslane_until;
  let trial = false;
  if (!until) {
    until = new Date(Date.now() + BUSLANE_TRIAL_DAYS * 86400000).toISOString();
    await sbPatch("students?id=eq." + enc(s.studentId), { buslane_until: until });
    trial = true;
  }
  let active = new Date(until).getTime() > Date.now();
  if (!active) {
    // מנוי Google Play מתחדש לבד: כשהתאריך עבר, בודקים מול גוגל אם יש חידוש.
    const renewed = await buslanePlayRefresh(s.studentId).catch(function () { return null; });
    if (renewed && new Date(renewed).getTime() > Date.now()) { until = renewed; active = true; }
  }
  return { active: active, owner: false, until: until, trial: trial };
}

/* ---------- מנוי נת"צ דרך Google Play ----------
   טבלת buslane_play: token_hash (מפתח), purchase_token, student_id, expiry.
   רכישה אחת שייכת לחשבון אחד בלבד — הראשון ששלח אותה. */
async function buslanePlayRefresh(studentId) {
  const rows = await sbGet("buslane_play?student_id=eq." + enc(studentId) + "&select=token_hash,purchase_token&order=created_at.desc&limit=3");
  let best = null;
  for (let i = 0; i < rows.length; i++) {
    const c = await playCheck(rows[i].purchase_token);
    if (c.ok && (!best || c.expiry > best)) best = c.expiry;
    if (c.expiry) await sbPatch("buslane_play?token_hash=eq." + enc(rows[i].token_hash), { expiry: c.expiry }).catch(function () {});
  }
  if (best) await sbPatch("students?id=eq." + enc(studentId), { buslane_until: best });
  return best;
}

async function doBuslanePlay(body) {
  const s = await studentByToken(body.token);
  if (!s) return { status: 401, body: { error: "יש להתחבר." } };
  const pt = String(body.purchaseToken || "");
  if (pt.length < 20 || pt.length > 4000) return { status: 400, body: { error: "רכישה לא תקינה." } };
  const th = hash("play:" + pt);
  const owned = await sbGet("buslane_play?token_hash=eq." + enc(th) + "&select=student_id&limit=1");
  if (owned[0] && String(owned[0].student_id) !== String(s.studentId)) {
    return { status: 409, body: { error: "הרכישה הזו כבר משויכת לחשבון אחר." } };
  }
  const c = await playCheck(pt);
  if (!c.ok && c.status) {
    // גוגל דחתה את הבקשה עצמה (הרשאה / API כבוי / טוקן לא מוכר) — זה לא אומר שהמנוי לא פעיל.
    console.error("buslanePlay: Google API " + c.status + " " + (c.error || ""));
    return { status: 502, body: { error: "לא הצלחנו לאמת מול גוגל (שגיאה " + c.status + "). נסה \"שחזור רכישה\"." } };
  }
  if (!c.ok) {
    console.error("buslanePlay: not active, state=" + c.state + " expiry=" + c.expiry);
    return { status: 402, body: { error: "המנוי ב-Google Play לא פעיל. (" + (String(c.state || "").replace("SUBSCRIPTION_STATE_", "") || "ללא מצב") + ")", state: c.state || null } };
  }
  if (!c.acknowledged) await playAcknowledge(pt).catch(function () {});
  if (!owned[0]) {
    await sbPost("buslane_play", { token_hash: th, purchase_token: pt, student_id: String(s.studentId), expiry: c.expiry }, "return=minimal");
  } else {
    await sbPatch("buslane_play?token_hash=eq." + enc(th), { expiry: c.expiry });
  }
  const rows = await sbGet("students?id=eq." + enc(s.studentId) + "&select=buslane_until&limit=1");
  const cur = rows[0] && rows[0].buslane_until;
  const until = (!cur || new Date(c.expiry).getTime() > new Date(cur).getTime()) ? c.expiry : cur;
  if (until !== cur) await sbPatch("students?id=eq." + enc(s.studentId), { buslane_until: until });
  return { status: 200, body: { ok: true, active: true, until: until } };
}

async function designBalance(studentId, credits) {
  const runs = await sbGet(
    "design_runs?student_id=eq." + enc(studentId) + "&charged=is.false&select=id"
  );
  return {
    freeLeft: Math.max(0, FREE_RUNS - runs.length),
    credits: credits || 0
  };
}

/* חיוב שימוש אחד בכלי דפדפן (הסרת רקע, עורך תמונות, ברכות וכו').
   אותו מונה בדיוק כמו "עיצוב מחדש": ריצה חינם אחת לחשבון, אחר כך קרדיט לשימוש.
   הבעלים לא מחויב אף פעם, אבל השימוש נרשם ל-design_runs לצורך היסטוריה. */
/* כלים שרצים כולום בדפדפן ולא פונים לשום שרת בתשלום.
   הם מאחורי התחברות — כדי לאסוף מייל ולהכיר את הלקוח — אבל לעולם לא
   נחסמים על חוסר יתרה. לחסום אותם זה לגבות על משהו שלא עולה לחנות דבר,
   והוא גם מבריח לקוח שהיה יכול לחזור ולקנות אחר כך. הוחלט 2026-08-31. */
const FREE_TOOLS = [
  "image-editor", "text-art", "collage", "qr-generator",
  "video-tool", "greeting-tool", "transparent-tool",
  "black-white-design"
];

async function doConsume(body) {
  /* 2026-08-31: הפעולה הזו כבר לא מנכה קרדיט.

     epd-gate קורא לכאן ברגע שלקוח פותח עמוד כלי, לפני שעשה משהו.
     מאז שהכלים עצמם מחייבים בשרת על הפעולה האמיתית, ניכוי גם כאן גבה
     פעמיים על אותו שימוש: פעם על פתיחת העמוד ופעם על הלחיצה.

     עכשיו היא בודקת בלבד: מחובר? יש יתרה? — ומחזירה אותה בלי לגעת בה.
     כך epd-gate נשאר קיר התחברות ומסך חבילות, והחיוב קורה במקום היחיד
     שבו אפשר לאכוף אותו — בנתיב שמבצע את העבודה בפועל.

     תוצאת לוואי: כלים שרצים רק בדפדפן (עורך תמונות, קולאז, QR, סרטונים, ברכות)
     כבר לא גובים קרדיט — הם דורשים התחברות אבל חינמיים, כפי שהוחלט 2026-08-31. */
  const s = await studentByToken(body.token);
  if (!s) return { status: 401, body: { error: "\u05e6\u05e8\u05d9\u05da \u05dc\u05d4\u05ea\u05d7\u05d1\u05e8.", needLogin: true } };

  const tool = String(body.tool || "").slice(0, 40);

  if (isOwnerEmail(s.email)) {
    return { status: 200, body: { ok: true, owner: true, tool: tool, freeLeft: null, credits: null } };
  }

  const rows = await sbGet(
    "students?id=eq." + enc(s.studentId) + "&select=design_credits&limit=1"
  );
  const credits = (rows[0] && rows[0].design_credits) || 0;
  const bal = await designBalance(s.studentId, credits);

  /* כלי חינמי נפתח תמיד למי שמחובר, גם בלי יתרה. */
  if (FREE_TOOLS.indexOf(tool) !== -1) {
    return {
      status: 200,
      body: { ok: true, owner: false, tool: tool, free: true, freeLeft: bal.freeLeft, credits: credits }
    };
  }

  /* כלי בתשלום בלי יתרה — עוצרים כבר בכניסה, עדיף מלגלות אחרי העלאת קובץ. */
  if (bal.freeLeft <= 0 && credits <= 0) {
    return {
      status: 402,
      body: { error: "\u05e0\u05d2\u05de\u05e8\u05d5 \u05d4\u05e7\u05e8\u05d3\u05d9\u05d8\u05d9\u05dd.", needCredits: true, freeLeft: 0, credits: 0 }
    };
  }

  return {
    status: 200,
    body: { ok: true, owner: false, tool: tool, freeLeft: bal.freeLeft, credits: credits }
  };
}

/* ═══════════════════════════════════════════════════════════════════
   קרדיטים של כלי האווטר — בריכה נפרדת לגמרי מ"עיצוב מחדש".
   נוסף 2026-08-27.

   למה נפרד: סרטון אווטר עולה ~35 אגורות ונמכר ב-~10 ש"ח,
   בעוד שעיצוב עולה אגורות בודדות. בריכה משותפת הייתה מאפשרת ללקוח
   לקנות קרדיטים בזול בכלי אחד ולהוציא אותם ביקר בכלי השני.

   עמודה: students.avatar_credits    טבלאות: avatar_runs, avatar_grants
   כל הפעולות כאן נוגעות רק בהן, ולעולם לא ב-design_credits.
   ═══════════════════════════════════════════════════════════════════ */

const AVATAR_FREE_RUNS = 1;   // סרטון חינם אחד לחשבון, כדי שלקוח יראה תוצאה לפני שהוא משלם

async function avatarBalance(studentId, credits) {
  const runs = await sbGet(
    "avatar_runs?student_id=eq." + enc(studentId) + "&charged=is.false&select=id"
  );
  return {
    freeLeft: Math.max(0, AVATAR_FREE_RUNS - runs.length),
    credits: credits || 0
  };
}

async function doAvatarConsume(body) {
  const s = await studentByToken(body.token);
  if (!s) return { status: 401, body: { error: "צריך להתחבר.", needLogin: true } };

  if (isOwnerEmail(s.email)) {
    await sbPost("avatar_runs", { student_id: s.studentId, charged: false }, "return=minimal")
      .catch(function (e) { console.error("owner avatar run log failed:", e); });
    return { status: 200, body: { ok: true, owner: true, freeLeft: null, credits: null } };
  }

  const rows = await sbGet(
    "students?id=eq." + enc(s.studentId) + "&select=avatar_credits&limit=1"
  );
  const credits = (rows[0] && rows[0].avatar_credits) || 0;
  const bal = await avatarBalance(s.studentId, credits);

  if (bal.freeLeft > 0) {
    await sbPost("avatar_runs", { student_id: s.studentId, charged: false }, "return=minimal");
    return {
      status: 200,
      body: { ok: true, owner: false, freeLeft: bal.freeLeft - 1, credits: credits }
    };
  }

  if (credits > 0) {
    await sbPost("avatar_runs", { student_id: s.studentId, charged: true }, "return=minimal");
    await sbPatch("students?id=eq." + enc(s.studentId), {
      avatar_credits: Math.max(0, credits - 1)
    });
    return {
      status: 200,
      body: { ok: true, owner: false, freeLeft: 0, credits: credits - 1 }
    };
  }

  return {
    status: 402,
    body: { error: "נגמרו הקרדיטים.", needCredits: true, freeLeft: 0, credits: 0 }
  };
}

/* שמירת סרטון מוגמר לחשבון הלקוח.
   נקראת אחרי שהסרטון כבר הועבר ל-Cloudinary, כך שהכתובת קבועה.
   לא מחייבת כלום — החיוב כבר קרה ב-avatarConsume לפני היצירה. */
async function doAvatarSave(body) {
  const s = await studentByToken(body.token);
  if (!s) return { status: 401, body: { error: "\u05e6\u05e8\u05d9\u05da \u05dc\u05d4\u05ea\u05d7\u05d1\u05e8.", needLogin: true } };

  const url = String(body.url || "").trim();
  if (!/^https:\/\//.test(url)) {
    return { status: 400, body: { error: "\u05db\u05ea\u05d5\u05d1\u05ea \u05dc\u05d0 \u05ea\u05e7\u05d9\u05e0\u05d4." } };
  }

  const seconds = Number(body.seconds);
  await sbPost("avatar_videos", {
    student_id: s.studentId,
    url: url.slice(0, 500),
    avatar_name: body.avatarName ? String(body.avatarName).slice(0, 80) : null,
    seconds: Number.isFinite(seconds) ? Math.round(seconds) : null
  }, "return=minimal");

  return { status: 200, body: { saved: true } };
}

/* רשימת הסרטונים של הלקוח, החדש ראשון.
   יושבת בשרת ולא בדפדפן — לכן היא זהה בנייד ובמחשב. */
async function doAvatarVideos(body) {
  const s = await studentByToken(body.token);
  if (!s) return { status: 200, body: { loggedIn: false, videos: [] } };

  const rows = await sbGet(
    "avatar_videos?student_id=eq." + enc(s.studentId) +
    "&select=url,avatar_name,seconds,created_at&order=created_at.desc&limit=100"
  );
  return { status: 200, body: { loggedIn: true, videos: rows || [] } };
}

async function doAvatarGrant(body) {
  const secret = process.env.DESIGN_GRANT_SECRET;
  if (!secret || String(body.secret || "") !== secret) {
    return { status: 401, body: { error: "לא מורשה" } };
  }

  const email = normEmail(body.email);
  if (!validEmail(email)) {
    return { status: 400, body: { error: "כתובת המייל לא תקינה." } };
  }

  const credits = parseInt(body.credits, 10);
  if (!Number.isFinite(credits) || credits < 1 || credits > 1000) {
    return { status: 400, body: { error: "מספר קרדיטים לא תקין." } };
  }

  // אותה הזמנה לא מזוכה פעמיים
  const reference = body.reference ? String(body.reference).slice(0, 200) : null;
  if (reference) {
    const seen = await sbGet("avatar_grants?reference=eq." + enc(reference) + "&select=id&limit=1");
    if (seen.length) {
      return { status: 200, body: { granted: false, already: true } };
    }
  }

  let found = await sbGet("students?email=eq." + enc(email) + "&select=id,avatar_credits&limit=1");
  let student = found[0];
  if (!student) {
    const created = await sbPost("students", { email: email });
    student = created[0];
  }
  if (!student) return { status: 500, body: { error: "לא הצלחנו ליצור את החשבון." } };

  const next = (student.avatar_credits || 0) + credits;
  await sbPatch("students?id=eq." + enc(student.id), { avatar_credits: next });
  await sbPost(
    "avatar_grants",
    { student_id: student.id, credits: credits, reference: reference },
    "return=minimal"
  );

  return { status: 200, body: { granted: true, credits: next } };
}

async function doGrant(body) {
  const secret = process.env.DESIGN_GRANT_SECRET;
  if (!secret || String(body.secret || "") !== secret) {
    return { status: 401, body: { error: "לא מורשה" } };
  }

  const email = normEmail(body.email);
  if (!validEmail(email)) {
    return { status: 400, body: { error: "כתובת המייל לא תקינה." } };
  }

  const credits = parseInt(body.credits, 10);
  if (!Number.isFinite(credits) || credits < 1 || credits > 1000) {
    return { status: 400, body: { error: "מספר קרדיטים לא תקין." } };
  }

  // אותה הזמנה לא מזוכה פעמיים
  const reference = body.reference ? String(body.reference).slice(0, 200) : null;
  if (reference) {
    const seen = await sbGet("design_grants?reference=eq." + enc(reference) + "&select=id&limit=1");
    if (seen.length) {
      return { status: 200, body: { granted: false, already: true } };
    }
  }

  // החשבון נוצר אם עוד לא קיים, כדי שאפשר יהיה לזכות לפני ההתחברות הראשונה
  let found = await sbGet("students?email=eq." + enc(email) + "&select=id,design_credits&limit=1");
  let student = found[0];
  if (!student) {
    const created = await sbPost("students", { email: email });
    student = created[0];
  }
  if (!student) return { status: 500, body: { error: "לא הצלחנו ליצור את החשבון." } };

  const next = (student.design_credits || 0) + credits;
  await sbPatch("students?id=eq." + enc(student.id), { design_credits: next });
  await sbPost(
    "design_grants",
    { student_id: student.id, credits: credits, reference: reference },
    "return=minimal"
  );

  return { status: 200, body: { granted: true, credits: next } };
}

/* ---------- handler ---------- */

/* ---------- לוח בקרה לבעלים ----------
   נוסף לכאן ולא כ-endpoint נפרד בגלל מגבלת מספר הפונקציות בתוכנית Hobby.
   ההרשאה נבדקת בשרת בלבד: הטוקן -> חשבון -> המייל מול OWNER_EMAILS.
   שום דגל שמגיע מהדפדפן לא נלקח בחשבון. */

async function requireOwner(token) {
  const s = await studentByToken(token);
  if (!s) return { err: { status: 401, body: { error: "צריך להתחבר.", needLogin: true } } };
  if (!isOwnerEmail(s.email)) {
    return { err: { status: 403, body: { error: "אין הרשאה לדף הזה." } } };
  }
  return { session: s };
}

/* ---------- בקשות להיות בודק (דף ההצטרפות netz/join.html) ----------
   טבלת netz_tester_requests: id, email (ייחודי), created_at. רק השרת ניגש אליה. */
async function doTesterJoin(body) {
  const email = String(body.email || "").trim().toLowerCase();
  if (email.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    return { status: 400, body: { error: "כתובת המייל לא תקינה." } };
  }
  await sbPost("netz_tester_requests?on_conflict=email", { email: email },
    "resolution=ignore-duplicates,return=minimal");
  return { status: 200, body: { ok: true } };
}

async function doTesterList(body) {
  const gate = await requireOwner(body.token);
  if (gate.err) return gate.err;
  const rows = await sbGet("netz_tester_requests?select=email,created_at&order=created_at.desc&limit=1000");
  return { status: 200, body: { requests: rows } };
}

async function doAdminList(body) {
  const gate = await requireOwner(body.token);
  if (gate.err) return gate.err;

  const students = await sbGet("students?select=*&order=id.desc&limit=500");
  const runs = await sbGet("design_runs?select=student_id,charged&limit=5000");
  // סשנים פעילים לכל משתמש (מחובר / מנותק) + מתי נראה לאחרונה
  const sess = await sbGet("sessions?select=student_id,expires_at,last_seen_at&limit=5000").catch(function () { return []; });
  const nowMs = Date.now();
  const bySess = {};
  for (const x of sess) {
    if (new Date(x.expires_at).getTime() < nowMs) continue;
    const k = String(x.student_id);
    if (!bySess[k]) bySess[k] = { n: 0, seen: null };
    bySess[k].n += 1;
    if (x.last_seen_at && (!bySess[k].seen || x.last_seen_at > bySess[k].seen)) bySess[k].seen = x.last_seen_at;
  }

  const byStudent = {};
  for (const r of runs) {
    const k = String(r.student_id);
    if (!byStudent[k]) byStudent[k] = { total: 0, charged: 0 };
    byStudent[k].total += 1;
    if (r.charged) byStudent[k].charged += 1;
  }

  const list = students.map(function (st) {
    const stats = byStudent[String(st.id)] || { total: 0, charged: 0 };
    return {
      id: st.id,
      email: st.email || "",
      credits: st.design_credits || 0,
      buslaneUntil: st.buslane_until || null,
      runs: stats.total,
      paidRuns: stats.charged,
      createdAt: st.created_at || st.inserted_at || null,
      sessions: (bySess[String(st.id)] || { n: 0 }).n,
      lastSeen: (bySess[String(st.id)] || { seen: null }).seen,
      lastLogout: st.last_logout_at || null,
      owner: isOwnerEmail(st.email)
    };
  });

  return {
    status: 200,
    body: {
      students: list,
      totals: {
        students: list.length,
        runs: runs.length,
        paidRuns: runs.filter(function (r) { return r.charged; }).length
      }
    }
  };
}

async function doAdminCredits(body) {
  const gate = await requireOwner(body.token);
  if (gate.err) return gate.err;

  const target = normEmail(body.email);
  const amount = parseInt(body.amount, 10);

  if (!validEmail(target)) return { status: 400, body: { error: "מייל לא תקין." } };
  if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000) {
    return { status: 400, body: { error: "כמות לא תקינה." } };
  }

  const rows = await sbGet(
    "students?email=eq." + enc(target) + "&select=id,email,design_credits&limit=1"
  );
  const st = rows[0];
  if (!st) return { status: 404, body: { error: "לא נמצא לקוח עם המייל הזה." } };

  const next = Math.max(0, (st.design_credits || 0) + amount);
  await sbPatch("students?id=eq." + enc(st.id), { design_credits: next });

  return { status: 200, body: { email: st.email, credits: next } };
}

/* מחיקת לקוח מלוח הבקרה.
   הרשאה נבדקת בשרת בלבד, כמו בשאר פעולות הלוח — הטוקן מול OWNER_EMAILS.

   שתי הגנות שקיימות כאן ולא בשאר הפעולות:
   1. חשבון בעלים לא ניתן למחיקה. מחיקה בטעות של חשבון הבעלים מנתקת את הגישה ללוח עצמו, ואז אין
      דרך לתקן מהממשק.
   2. מחיקת השורות התלויות קודמת למחיקת הלקוח. ל-design_runs יש student_id, ואם מוגדר עליו מפתח זר
      מחיקת הלקוח לבדו תיחסם. סדר כזה עובד בשני המקרים — עם מפתח זר ובלעדיו.

   הטוקנים של אותו לקוח נמחקים גם הם, אחרת טוקן שכבר בדפדפן שלו ממשיך להיות תקף אחרי המחיקה. */
async function doAdminDelete(body) {
  const gate = await requireOwner(body.token);
  if (gate.err) return gate.err;

  /* Identify by id first. A row can exist with a blank e-mail — one did — and such a row can never
     be addressed by e-mail at all, so it was undeletable from the dashboard. The id always exists. */
  const rawId = body.id;
  const hasId = rawId !== undefined && rawId !== null && String(rawId).trim() !== "";

  let st;
  if (hasId) {
    const rows = await sbGet("students?id=eq." + enc(String(rawId).trim()) + "&select=id,email&limit=1");
    st = rows[0];
    if (!st) return { status: 404, body: { error: "הלקוח כבר לא קיים. רעננו את הרשימה." } };
    if (st.email && isOwnerEmail(st.email)) {
      return { status: 400, body: { error: "אי אפשר למחוק חשבון בעלים." } };
    }
  } else {
    const target = normEmail(body.email);
    if (!validEmail(target)) return { status: 400, body: { error: "מייל לא תקין." } };
    if (isOwnerEmail(target)) {
      return { status: 400, body: { error: "אי אפשר למחוק חשבון בעלים." } };
    }
    const rows = await sbGet("students?email=eq." + enc(target) + "&select=id,email&limit=1");
    st = rows[0];
    if (!st) return { status: 404, body: { error: "לא נמצא לקוח עם המייל הזה." } };
  }

  /* Every table that references students must be cleared first, or Postgres refuses the delete with
     a foreign-key error. avatar_runs was found the hard way, from a real 23503 telling us the row
     was "still referenced from table avatar_runs". Rather than wait for the next failure, the rest
     of this list was read off the tables this same file writes to with a student_id. login_codes is
     keyed by e-mail rather than student in some builds, which is why an unknown-column response is
     tolerated below instead of failing the delete.
     Unknown tables are tolerated (a 404 from PostgREST is fine); a real FK failure is not, and is
     reported below with the table named so the next one takes minutes instead of a debugging round. */
  const DEPENDENTS = [
    "design_runs", "design_grants",
    "avatar_runs", "avatar_grants", "avatar_videos",
    "login_codes", "sessions"
  ];
  const stuck = [];
  for (const table of DEPENDENTS) {
    try {
      await sbDelete(table + "?student_id=eq." + enc(st.id));
    } catch (e) {
      const msg = String(e.message || "");
      /* A table that does not exist in this project is not a problem worth failing over. */
      if (/-> 40[04]\b/.test(msg) && !/23503/.test(msg)) {
        console.warn("[auth] adminDelete: skipping " + table + " (" + msg.slice(0, 80) + ")");
        continue;
      }
      stuck.push(table);
      console.error("[auth] adminDelete: could not clear " + table + ":", msg.slice(0, 200));
    }
  }

  /* Stop before touching students. Deleting the dependants and then failing leaves the account
     present but stripped of its history — which is what happened here on the first attempt, and is
     worse than not starting, because a retry looks like it changed nothing. */
  if (stuck.length) {
    return {
      status: 409,
      body: {
        error: "לא ניתן למחוק — נשארו רשומות מקושרות בטבלאות: " + stuck.join(", ") + ".",
        blockedBy: stuck
      }
    };
  }

  try {
    await sbDelete("students?id=eq." + enc(st.id));
  } catch (e) {
    const msg = String(e.message || "");
    /* Name the table in the message so the next unknown dependant is a one-line fix. */
    const m = msg.match(/referenced from table \\?"([^"\\]+)/);
    console.error("[auth] adminDelete: students delete failed:", msg.slice(0, 300));
    return {
      status: 409,
      body: {
        error: m
          ? ("לא ניתן למחוק — יש רשומות מקושרות בטבלה \"" + m[1] + "\". צריך להוסיף אותה לרשימת התלויות.")
          : "לא ניתן למחוק את הלקוח. בדקו את הלוג.",
        blockedBy: m ? [m[1]] : []
      }
    };
  }
  const label = st.email || ("\u05dc\u05e7\u05d5\u05d7 #" + st.id);
  console.log("[auth] adminDelete: removed " + label);

  return { status: 200, body: { deleted: true, email: st.email || "", label: label } };
}

/* ---------- אפליקציית האנגלית: שיחה חופשית עם המורה (Groq) ----------
   בעלים בלבד בשלב זה. ההרשאה נבדקת בשרת: הטוקן -> חשבון -> המייל מול OWNER_EMAILS.
   המפתח GROQ_API_KEY נשאר בשרת ולא מגיע לדפדפן. */
const ENGLISH_MODELS = [process.env.GROQ_MODEL || "openai/gpt-oss-20b", "openai/gpt-oss-120b"];
const ENGLISH_SYSTEM =
  "You are Emma, a warm, patient English teacher talking by voice with a Hebrew speaker who is learning English. " +
  "Reply ONLY in simple, natural spoken English, one or two short sentences, then ask one short follow-up question to keep the conversation going. " +
  "If the learner makes a mistake, first say the correct sentence briefly (for example: You can say: ...), then continue. " +
  "Match the learner's level: use easy words when their English is basic. " +
  "Plain text only: no lists, no markdown, no emojis, no Hebrew. Keep every topic friendly and suitable for all ages.";

function englishMessages(raw) {
  const out = [];
  const list = Array.isArray(raw) ? raw.slice(-16) : [];
  for (let i = 0; i < list.length; i++) {
    const m = list[i] || {};
    const role = m.role === "assistant" ? "assistant" : (m.role === "user" ? "user" : "");
    const content = String(m.content == null ? "" : m.content).trim().slice(0, 400);
    if (role && content) out.push({ role: role, content: content });
  }
  return out;
}

async function groqOnce(model, messages, withEffort) {
  const payload = {
    model: model,
    messages: [{ role: "system", content: ENGLISH_SYSTEM }].concat(messages),
    temperature: 0.7,
    max_completion_tokens: 600
  };
  if (withEffort) payload.reasoning_effort = "low";
  const ctrl = new AbortController();
  const timer = setTimeout(function () { ctrl.abort(); }, 20000);
  try {
    const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: "Bearer " + process.env.GROQ_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const t = await r.text();
    let j = null;
    try { j = JSON.parse(t); } catch (e) {}
    const msg = j && j.choices && j.choices[0] && j.choices[0].message;
    const reply = String((msg && msg.content) || "").trim();
    return { ok: r.ok && !!reply, status: r.status, reply: reply, raw: t.slice(0, 300) };
  } catch (e) {
    return { ok: false, status: 0, reply: "", raw: String(e && e.message || e).slice(0, 300) };
  } finally {
    clearTimeout(timer);
  }
}

async function doEnglishChat(body) {
  const s = await studentByToken(body.token);
  if (!s) return { status: 401, body: { error: "יש להתחבר.", needLogin: true } };
  if (!isOwnerEmail(s.email)) {
    return { status: 403, body: { error: "השיחה החופשית עדיין לא פתוחה." } };
  }
  if (!process.env.GROQ_API_KEY) {
    return { status: 500, body: { error: "חסר מפתח GROQ_API_KEY בשרת." } };
  }
  const messages = englishMessages(body.messages);
  if (!messages.length || messages[messages.length - 1].role !== "user") {
    return { status: 400, body: { error: "לא התקבלה הודעה." } };
  }
  let last = null;
  for (let i = 0; i < ENGLISH_MODELS.length; i++) {
    last = await groqOnce(ENGLISH_MODELS[i], messages, true);
    if (!last.ok && last.status === 400) last = await groqOnce(ENGLISH_MODELS[i], messages, false);
    if (last.ok) return { status: 200, body: { reply: last.reply.slice(0, 600) } };
    console.error("[auth] englishChat " + ENGLISH_MODELS[i] + " -> " + last.status + " " + last.raw);
    if (last.status === 429) break;
  }
  if (last && last.status === 429) {
    return { status: 429, body: { error: "הגענו למגבלת השימוש כרגע. נסו שוב בעוד דקה." } };
  }
  return { status: 502, body: { error: "המורה לא זמינה כרגע. נסו שוב.", code: last ? last.status : 0 } };
}

// נת"צ בדומיין העצמאי (netz.elronprint.co.il): בלי חתימת App Proxy של שופיפיי,
// רק לפעולות הנת"צ, ורק מהמקור המותר.
const BUSLANE_ORIGINS = ["https://netz.elronprint.co.il", "https://elronprint-studio-api.vercel.app"];
const BUSLANE_ACTIONS = ["send", "verify", "logout", "buslaneStatus", "buslaneData", "buslanePlay"];
// דף הניהול העצמאי (netz/admin.html באותו שרת) — רשימת המנויים. adminList מוגן ממילא בבדיקת בעלים (requireOwner).
const BUSLANE_ADMIN_ORIGIN = "https://elronprint-studio-api.vercel.app";

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const origin = String(req.headers.origin || "");
  const fromBuslaneOrigin = BUSLANE_ORIGINS.indexOf(origin) !== -1;
  if (fromBuslaneOrigin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") {
    return res.status(fromBuslaneOrigin ? 204 : 405).end();
  }

  try {
    // הבדיקה היומית: רק המתזמן של Vercel, עם CRON_SECRET
    if (req.method === "GET" && /[?&]job=mailcheck(&|$)/.test(String(req.url || ""))) {
      const secret = String(process.env.CRON_SECRET || "");
      if (!secret || String(req.headers.authorization || "") !== "Bearer " + secret) {
        return res.status(401).json({ error: "אין הרשאה" });
      }
      return res.status(200).json(await doMailCheck());
    }
    if (req.method !== "POST") {
      return res.status(405).json({ error: "Method not allowed" });
    }

    let body = req.body;
    if (typeof body === "string") { try { body = JSON.parse(body); } catch (e) { body = {}; } }
    body = body || {};

    const bodyAction = String(body.action || "");
    const buslaneOnly = fromBuslaneOrigin && (BUSLANE_ACTIONS.indexOf(bodyAction) !== -1 ||
      (origin === BUSLANE_ADMIN_ORIGIN && (bodyAction === "adminList" || bodyAction === "testerJoin" || bodyAction === "testerList")));
    if (!buslaneOnly && !verifyProxySignature(req.query || {})) {
      return res.status(401).json({ error: "חתימה לא תקינה" });
    }

    const action = String(body.action || "");
    const email  = normEmail(body.email);

    if (action === "send" || action === "verify") {
      if (!validEmail(email)) {
        return res.status(400).json({ error: "כתובת המייל לא תקינה." });
      }
    }

    if (action === "send") {
      if (String(body.app || "") === "english" && !isOwnerEmail(email)) {
        return res.status(403).json({ error: "השיחה החופשית עדיין לא פתוחה להרשמה." });
      }
      const brand = (fromBuslaneOrigin || String(body.app || "") === "netz") ? "netz" : "";
      const out = await doSend(email, brand);
      return res.status(out.status).json(out.body);
    }

    if (action === "verify") {
      const out = await doVerify(email, body.code);
      return res.status(out.status).json(out.body);
    }

    if (action === "session") {
      const s = await studentByToken(body.token);
      return res.status(200).json(s ? { loggedIn: true, email: s.email } : { loggedIn: false });
    }

    if (action === "balance") {
      const s = await studentByToken(body.token);
      if (!s) return res.status(200).json({ loggedIn: false });
      const rows = await sbGet("students?id=eq." + enc(s.studentId) + "&select=design_credits&limit=1");
      if (isOwnerEmail(s.email)) {
        return res.status(200).json({ loggedIn: true, email: s.email, owner: true });
      }
      const bal = await designBalance(s.studentId, rows[0] && rows[0].design_credits);
      return res.status(200).json(Object.assign({ loggedIn: true, email: s.email }, bal));
    }

    if (action === "buslaneStatus") {
      const s = await studentByToken(body.token);
      if (!s) return res.status(200).json({ loggedIn: false });
      const st = await buslaneState(s);
      return res.status(200).json({ loggedIn: true, email: s.email, active: st.active, owner: st.owner, until: st.until, trial: !!st.trial });
    }

    if (action === "buslaneData") {
      const s = await studentByToken(body.token);
      if (!s) return res.status(401).json({ error: "יש להתחבר." });
      const st = await buslaneState(s);
      if (!st.active) return res.status(402).json({ error: "המנוי הסתיים.", until: st.until });
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ until: st.until, data: JSON.parse(BUSLANE_JSON) });
    }

    if (action === "buslanePlay") {
      const out = await doBuslanePlay(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "consume") {
      const out = await doConsume(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "avatarBalance") {
      const s = await studentByToken(body.token);
      if (!s) return res.status(200).json({ loggedIn: false });
      if (isOwnerEmail(s.email)) {
        return res.status(200).json({ loggedIn: true, email: s.email, owner: true });
      }
      const rows = await sbGet("students?id=eq." + enc(s.studentId) + "&select=avatar_credits&limit=1");
      const bal = await avatarBalance(s.studentId, rows[0] && rows[0].avatar_credits);
      return res.status(200).json(Object.assign({ loggedIn: true, email: s.email }, bal));
    }

    if (action === "avatarConsume") {
      const out = await doAvatarConsume(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "avatarSave") {
      const out = await doAvatarSave(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "avatarVideos") {
      const out = await doAvatarVideos(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "avatarGrant") {
      const out = await doAvatarGrant(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "englishChat") {
      const out = await doEnglishChat(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "testerJoin") {
      const out = await doTesterJoin(body);
      return res.status(out.status).json(out.body);
    }
    if (action === "testerList") {
      const out = await doTesterList(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "adminList") {
      const out = await doAdminList(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "adminCredits") {
      const out = await doAdminCredits(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "adminDelete") {
      const out = await doAdminDelete(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "grant") {
      const out = await doGrant(body);
      return res.status(out.status).json(out.body);
    }

    if (action === "logout") {
      if (body.token) {
        // רישום זמן ההתנתקות (לדף הניהול) — לא חייב להצליח
        const who = await studentByToken(body.token).catch(function () { return null; });
        if (who) {
          await sbPatch("students?id=eq." + enc(who.studentId), { last_logout_at: new Date().toISOString() }).catch(function () {});
        }
        await sbDelete("sessions?token_hash=eq." + enc(hash(body.token))).catch(function () {});
      }
      return res.status(200).json({ loggedIn: false });
    }

    return res.status(400).json({ error: "פעולה לא מוכרת" });

  } catch (err) {
    console.error("auth handler error:", err);
    return res.status(500).json({ error: "שגיאה בשרת. נסה שוב בעוד רגע." });
  }
}
