// api/gemini/index.js — חיבור אחד ל-Gemini (Nano Banana 3) לכל הכלים הפשוטים.
//
// למה בתיקייה ולא api/gemini.js: ב-vercel.json הכלל "api/*.js" מגביל כל פונקציה
// ל-60 שניות, ותמונה יכולה לקחת יותר. קובץ בתיקייה לא נתפס בכלל הזה.
//
// ההוראה לכל כלי מגיעה מהדף, ולכן הוספת כלי לא דורשת שינוי כאן.
// פתוח לבעלים בלבד. המפתח נמצא רק ב-Vercel, בשם GEMINI_API_KEY.
//
// הבקשה:  { token, action:"status" }  -> { ready }
//         { token, prompt, image?, mime?, size?, aspect?, background? } -> תמונה (WebP)

import sharp from "sharp";
import { gate } from "../_account.js";
import { checkRateLimit } from "../_ratelimit.js";

export const config = { maxDuration: 180 };

const API = "https://generativelanguage.googleapis.com/v1beta/interactions";
const MODEL = process.env.GEMINI_IMAGE_MODEL || "gemini-nano-banana-3";
const MIMES = ["image/jpeg", "image/png", "image/webp"];
const SIZES = ["1K", "2K", "4K"];
const ASPECTS = ["1:1", "4:5", "3:4", "2:3", "5:4", "4:3", "3:2"];
const MAX_OUT = 4 * 1024 * 1024; // Vercel חוסם תשובה מעל 4.5MB

const ALLOWED = ["https://elronprint.co.il", "https://www.elronprint.co.il"];

function cors(req, res) {
  const origin = req.headers.origin;
  if (origin && ALLOWED.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-epai-token");
}

/* WebP עם שקיפות מלאה, באיכות הגבוהה ביותר שנכנסת במגבלת הגודל */
export async function pack(buf) {
  for (const quality of [96, 90, 82, 70]) {
    const out = await sharp(buf).webp({ quality, alphaQuality: 100, effort: 3 }).toBuffer();
    if (out.length <= MAX_OUT) return out;
  }
  throw new Error("result too large");
}

export function readImage(data) {
  for (const step of [...(data?.steps || [])].reverse()) {
    if (step?.type !== "model_output") continue;
    const block = (step.content || []).find((c) => c?.type === "image" && c.data);
    if (block) return block.data;
  }
  return null;
}

function explain(status, text) {
  const t = String(text).toLowerCase();
  if (/prepay|credit|billing|balance/.test(t) || status === 402) return "היתרה אצל גוגל נגמרה, או שהתשלום עוד לא הופעל.";
  if (status === 401 || status === 403 || /api key/.test(t)) return "גוגל לא קיבלה את המפתח.";
  if (status === 429) return "גוגל עמוסה או שהגעת למגבלה. נסה שוב בעוד דקה.";
  if (status === 400) return "גוגל לא קיבלה את הבקשה.";
  return "Gemini לא זמין כרגע. נסה שוב.";
}

export default async function handler(req, res) {
  cors(req, res);
  if (req.method === "OPTIONS") return res.status(204).end();
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const body = req.body || {};
  let acct;
  try {
    acct = await gate(req, body, undefined, { ownerOnly: true });
  } catch (e) {
    console.error("[gemini] account check failed:", e.message);
    return res.status(503).json({ error: "לא הצלחנו לאמת את החשבון. נסה שוב." });
  }
  if (acct.deny) return res.status(acct.deny.status).json(acct.deny.body);

  const key = process.env.GEMINI_API_KEY;
  if (body.action === "status") return res.status(200).json({ ready: !!key });
  if (!key) return res.status(503).json({ error: "Gemini בתשלום עוד לא הופעל." });

  const wait = checkRateLimit(req);
  if (wait !== null) return res.status(429).json({ error: `יותר מדי תמונות ברצף. נסה שוב בעוד ${Math.ceil(wait / 60)} דקות.` });

  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt || prompt.length > 4000) return res.status(400).json({ error: "חסרה הוראה." });

  const input = [{ type: "text", text: prompt }];
  if (body.image) {
    if (typeof body.image !== "string" || !MIMES.includes(body.mime) || !/^[A-Za-z0-9+/]+=*$/.test(body.image)) {
      return res.status(400).json({ error: "התמונה לא תקינה." });
    }
    input.push({ type: "image", mime_type: body.mime, data: body.image });
  }

  const format = {
    type: "image",
    mime_type: "image/png",
    background: ["opaque", "auto"].includes(body.background) ? body.background : "transparent",
    image_size: SIZES.includes(body.size) ? body.size : "2K",
  };
  if (format.background === "opaque") format.mime_type = "image/jpeg";
  if (ASPECTS.includes(body.aspect)) format.aspect_ratio = body.aspect;

  try {
    const r = await fetch(API, {
      method: "POST",
      headers: { "x-goog-api-key": key, "Content-Type": "application/json", "Api-Revision": "2026-05-20" },
      body: JSON.stringify({ model: MODEL, input, response_format: format, store: false }),
      signal: AbortSignal.timeout(170000),
    });
    const text = await r.text();
    if (!r.ok) {
      console.error("[gemini]", r.status, text.slice(0, 600));
      return res.status(502).json({ error: explain(r.status, text) });
    }
    const b64 = readImage(JSON.parse(text));
    if (!b64) {
      console.error("[gemini] no image:", text.slice(0, 600));
      return res.status(502).json({ error: "Gemini לא החזיר תמונה. נסה תמונה או ניסוח אחר." });
    }
    const out = await pack(Buffer.from(b64, "base64"));
    res.setHeader("Content-Type", "image/webp");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(out);
  } catch (e) {
    console.error("[gemini] failed:", e.name, e.message);
    return res.status(502).json({ error: e.name === "TimeoutError" ? "Gemini לא ענה בזמן. נסה שוב." : "משהו השתבש בדרך. נסה שוב." });
  }
}
