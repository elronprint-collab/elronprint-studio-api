// ElronPrint - שרת AI בחינם ב-Cloudflare (Worker נפרד, לא נוגע במסיר הרקע)
// /api/generate: ציור מטקסט בעברית (לכלי "עיצוב עם כיתוב בעברית").
// /api/remix: "עיצוב מחדש".
// /api/background: רקעים מלאים (כלי יצירת הרקעים), 1-4 בכל בקשה.
// צריך חיבור Workers AI בשם AI.
// שלב 1: מודל ראייה (Llama 4 Scout) מזהה את הדמות והטקסט ובוחר החלפה.
// שלב 2: FLUX.2 [klein] 4B מצייר מחדש את אותו עיצוב עם הדמות והטקסט החדשים.

const PAGE = new TextDecoder().decode(Uint8Array.from(atob("PCFkb2N0eXBlIGh0bWw+PGh0bWwgbGFuZz0iaGUiIGRpcj0icnRsIj48aGVhZD48bWV0YSBjaGFyc2V0PSJ1dGYtOCI+CjxtZXRhIG5hbWU9InZpZXdwb3J0IiBjb250ZW50PSJ3aWR0aD1kZXZpY2Utd2lkdGgsaW5pdGlhbC1zY2FsZT0xIj48bWV0YSBuYW1lPSJyb2JvdHMiIGNvbnRlbnQ9Im5vaW5kZXgiPgo8dGl0bGU+15HXk9eZ16fXqiDXm9ec15kgQUk8L3RpdGxlPjxzdHlsZT4KYm9keXttYXJnaW46MDtiYWNrZ3JvdW5kOiMxNDE0MTQ7Y29sb3I6I2ZmZjtmb250LWZhbWlseTpzeXN0ZW0tdWksc2Fucy1zZXJpZjtwYWRkaW5nOjE2cHh9Ci5jYXJke21heC13aWR0aDo3NjBweDttYXJnaW46MCBhdXRvO2JhY2tncm91bmQ6IzFjMWMxYztib3JkZXItcmFkaXVzOjE2cHg7cGFkZGluZzoxOHB4fQpoMXtmb250LXNpemU6MjFweDt0ZXh0LWFsaWduOmNlbnRlcjttYXJnaW46MCAwIDE0cHh9CmxhYmVsLmRyb3B7ZGlzcGxheTpibG9jaztib3JkZXI6MnB4IGRhc2hlZCAjNTU1O2JvcmRlci1yYWRpdXM6MTJweDtwYWRkaW5nOjI4cHg7dGV4dC1hbGlnbjpjZW50ZXI7Y3Vyc29yOnBvaW50ZXJ9Ci5ncmlke2Rpc3BsYXk6Z3JpZDtncmlkLXRlbXBsYXRlLWNvbHVtbnM6MWZyIDFmcjtnYXA6MTJweDttYXJnaW4tdG9wOjE0cHh9CkBtZWRpYShtYXgtd2lkdGg6NTYwcHgpey5ncmlke2dyaWQtdGVtcGxhdGUtY29sdW1uczoxZnJ9fQouYm94e2JhY2tncm91bmQ6I2ZmZjtib3JkZXItcmFkaXVzOjEwcHg7bWluLWhlaWdodDoxMjBweDtkaXNwbGF5OmZsZXg7YWxpZ24taXRlbXM6Y2VudGVyO2p1c3RpZnktY29udGVudDpjZW50ZXI7b3ZlcmZsb3c6aGlkZGVufQouYm94IGltZ3ttYXgtd2lkdGg6MTAwJTtkaXNwbGF5OmJsb2NrfQouY2Fwe2ZvbnQtc2l6ZToxM3B4O2NvbG9yOiNhYWE7bWFyZ2luOjZweCAwIDA7dGV4dC1hbGlnbjpjZW50ZXJ9CmJ1dHRvbnt3aWR0aDoxMDAlO21hcmdpbi10b3A6MTRweDtiYWNrZ3JvdW5kOiMwMGZjMjU7Y29sb3I6IzAwMDtib3JkZXI6MDtib3JkZXItcmFkaXVzOjEwcHg7cGFkZGluZzoxM3B4O2ZvbnQtd2VpZ2h0OjgwMDtmb250LXNpemU6MTZweH0KYnV0dG9uOmRpc2FibGVke29wYWNpdHk6LjV9CiNtc2d7dGV4dC1hbGlnbjpjZW50ZXI7bWFyZ2luLXRvcDoxMnB4O2NvbG9yOiMwMGZjMjU7d2hpdGUtc3BhY2U6cHJlLWxpbmV9I21zZy5lcnJ7Y29sb3I6I2ZmOGY4Zn0KI2luZm97Zm9udC1zaXplOjEzcHg7Y29sb3I6I2NjYzttYXJnaW4tdG9wOjEwcHg7ZGlyZWN0aW9uOmx0cjt0ZXh0LWFsaWduOmxlZnQ7d2hpdGUtc3BhY2U6cHJlLXdyYXB9Cjwvc3R5bGU+PC9oZWFkPjxib2R5PjxkaXYgY2xhc3M9ImNhcmQiPgo8aDE+16bXmdeV16gg15zXm9eZ16rXldeRINeR16LXkdeo15nXqiAoQ2xvdWRmbGFyZSwg15fXmdeg150pPC9oMT4KPHRleHRhcmVhIGlkPSJncCIgcm93cz0iMiIgc3R5bGU9IndpZHRoOjEwMCU7Ym94LXNpemluZzpib3JkZXItYm94O2JvcmRlci1yYWRpdXM6MTBweDtwYWRkaW5nOjEwcHg7Zm9udC1zaXplOjE2cHg7YmFja2dyb3VuZDojMTExO2NvbG9yOiNmZmY7Ym9yZGVyOjFweCBzb2xpZCAjNDQ0Ij7XkNeo15nXlCDXntec15og15HXodeS16DXldefINem15nXldeoINem15HXoteV16DXmTwvdGV4dGFyZWE+CjxzZWxlY3QgaWQ9ImdtIiBzdHlsZT0id2lkdGg6MTAwJTttYXJnaW4tdG9wOjhweDtwYWRkaW5nOjEwcHg7Ym9yZGVyLXJhZGl1czoxMHB4O2JhY2tncm91bmQ6IzExMTtjb2xvcjojZmZmO2JvcmRlcjoxcHggc29saWQgIzQ0NCI+PG9wdGlvbiB2YWx1ZT0ia2xlaW4iPkZMVVguMiBrbGVpbiA0Qjwvb3B0aW9uPjxvcHRpb24gdmFsdWU9InNjaG5lbGwiPkZMVVguMSBzY2huZWxsPC9vcHRpb24+PC9zZWxlY3Q+CjxidXR0b24gaWQ9ImdnIj7XpteZ15nXqDwvYnV0dG9uPgo8ZGl2IGNsYXNzPSJib3giIHN0eWxlPSJtYXJnaW4tdG9wOjEycHgiPjxpbWcgaWQ9ImdpIiBhbHQ9IiI+PC9kaXY+CjxkaXYgaWQ9Imdtc2ciIHN0eWxlPSJ0ZXh0LWFsaWduOmNlbnRlcjttYXJnaW4tdG9wOjEwcHg7Y29sb3I6IzAwZmMyNSI+PC9kaXY+PGRpdiBpZD0iZ2luZm8iIHN0eWxlPSJmb250LXNpemU6MTNweDtjb2xvcjojY2NjO2RpcmVjdGlvbjpsdHI7dGV4dC1hbGlnbjpsZWZ0O3doaXRlLXNwYWNlOnByZS13cmFwIj48L2Rpdj4KPC9kaXY+PGRpdiBjbGFzcz0iY2FyZCIgc3R5bGU9Im1hcmdpbi10b3A6MThweCI+CjxoMT7XoteZ16bXldeRINee15fXk9epIChDbG91ZGZsYXJlLCDXl9eZ16DXnSk8L2gxPgo8aW5wdXQgdHlwZT0iZmlsZSIgaWQ9ImYiIGFjY2VwdD0iaW1hZ2UvKiIgaGlkZGVuPgo8bGFiZWwgY2xhc3M9ImRyb3AiIGZvcj0iZiI+15zXl9em15Ug15zXkdeX15nXqNeqINei15nXpteV15E8L2xhYmVsPgo8ZGl2IGNsYXNzPSJncmlkIj48ZGl2PjxkaXYgY2xhc3M9ImJveCI+PGltZyBpZD0iYSIgYWx0PSIiPjwvZGl2PjxwIGNsYXNzPSJjYXAiPteU157Xp9eV16g8L3A+PC9kaXY+CjxkaXY+PGRpdiBjbGFzcz0iYm94Ij48aW1nIGlkPSJiIiBhbHQ9IiI+PC9kaXY+PHAgY2xhc3M9ImNhcCI+15TXoteZ16bXldeRINeU15fXk9epPC9wPjwvZGl2PjwvZGl2Pgo8YnV0dG9uIGlkPSJnbyIgZGlzYWJsZWQ+16bXldeoINei15nXpteV15Eg157Xl9eT16k8L2J1dHRvbj4KPGRpdiBpZD0ibXNnIj48L2Rpdj48ZGl2IGlkPSJpbmZvIj48L2Rpdj48L2Rpdj4KPHNjcmlwdD4KdmFyIGY9ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2YnKSxnbz1kb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ28nKSxtc2c9ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ21zZycpLGluZm89ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2luZm8nKSxmaWxlPW51bGw7CmZ1bmN0aW9uIHNheSh0LGUpe21zZy50ZXh0Q29udGVudD10O21zZy5jbGFzc05hbWU9ZT8nZXJyJzonJzt9CmZ1bmN0aW9uIHNocmluayhpbWcsbWF4LHR5cGUpe3ZhciBzPU1hdGgubWluKDEsbWF4L01hdGgubWF4KGltZy5uYXR1cmFsV2lkdGgsaW1nLm5hdHVyYWxIZWlnaHQpKTt2YXIgYz1kb2N1bWVudC5jcmVhdGVFbGVtZW50KCdjYW52YXMnKTsKYy53aWR0aD1NYXRoLm1heCgxLE1hdGgucm91bmQoaW1nLm5hdHVyYWxXaWR0aCpzKSk7Yy5oZWlnaHQ9TWF0aC5tYXgoMSxNYXRoLnJvdW5kKGltZy5uYXR1cmFsSGVpZ2h0KnMpKTt2YXIgeD1jLmdldENvbnRleHQoJzJkJyk7CnguZmlsbFN0eWxlPScjZmZmJzt4LmZpbGxSZWN0KDAsMCxjLndpZHRoLGMuaGVpZ2h0KTt4LmRyYXdJbWFnZShpbWcsMCwwLGMud2lkdGgsYy5oZWlnaHQpOwpyZXR1cm4gbmV3IFByb21pc2UoZnVuY3Rpb24ocil7Yy50b0Jsb2IociwnaW1hZ2UvanBlZycsMC45Mik7fSk7fQpmLmFkZEV2ZW50TGlzdGVuZXIoJ2NsaWNrJyxmdW5jdGlvbigpe3RoaXMudmFsdWU9Jyc7fSk7CmYuYWRkRXZlbnRMaXN0ZW5lcignY2hhbmdlJyxmdW5jdGlvbigpe2ZpbGU9Zi5maWxlcyYmZi5maWxlc1swXTtpZighZmlsZSlyZXR1cm47CmRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdhJykuc3JjPVVSTC5jcmVhdGVPYmplY3RVUkwoZmlsZSk7ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2InKS5yZW1vdmVBdHRyaWJ1dGUoJ3NyYycpO2dvLmRpc2FibGVkPWZhbHNlO3NheSgnJyk7aW5mby50ZXh0Q29udGVudD0nJzt9KTsKZ28uYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLGFzeW5jIGZ1bmN0aW9uKCl7aWYoIWZpbGUpcmV0dXJuO2dvLmRpc2FibGVkPXRydWU7c2F5KCfXmdeV16bXqCDXoteZ16bXldeRINeX15PXqeKApicpO3ZhciB0MD1wZXJmb3JtYW5jZS5ub3coKTsKdHJ5e3ZhciBpbWc9ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2EnKTtpZighaW1nLmNvbXBsZXRlKWF3YWl0IG5ldyBQcm9taXNlKGZ1bmN0aW9uKHIpe2ltZy5vbmxvYWQ9cjt9KTsKdmFyIGZkPW5ldyBGb3JtRGF0YSgpO2ZkLmFwcGVuZCgncmVmJyxhd2FpdCBzaHJpbmsoaW1nLDUxMSksJ3JlZi5qcGcnKTtmZC5hcHBlbmQoJ2JpZycsYXdhaXQgc2hyaW5rKGltZywxMDI0KSwnYmlnLmpwZycpOwp2YXIgcj1hd2FpdCBmZXRjaCgnL2FwaS9yZW1peCcse21ldGhvZDonUE9TVCcsYm9keTpmZH0pO3ZhciBqPWF3YWl0IHIuanNvbigpLmNhdGNoKGZ1bmN0aW9uKCl7cmV0dXJuIHtlcnJvcjon16rXqdeV15HXlCDXnNeQINeq16fXmdeg15QgKCcrci5zdGF0dXMrJyknfTt9KTsKaWYoIXIub2t8fGouZXJyb3Ipe3NheSgn16DXm9ep15w6ICcrKGouZXJyb3J8fHIuc3RhdHVzKSx0cnVlKTtpbmZvLnRleHRDb250ZW50PUpTT04uc3RyaW5naWZ5KGoucGxhbnx8e30sbnVsbCwxKTtyZXR1cm47fQpkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnYicpLnNyYz1qLmltYWdlO3ZhciBzPSgocGVyZm9ybWFuY2Uubm93KCktdDApLzEwMDApLnRvRml4ZWQoMSk7CnNheSgn157Xldeb158g15EtJytzKycg16nXoNeZ15XXqiAo16DXmdeq15XXlyAnKyhqLm1zLmFuYWx5emUvMTAwMCkudG9GaXhlZCgxKSsnLCDXpteZ15XXqCAnKyhqLm1zLmdlbmVyYXRlLzEwMDApLnRvRml4ZWQoMSkrJylcbteQ16TXqdeoINec15zXl9eV16Ug16nXldeRINec15LXqNeh15Qg15DXl9eo16onKTsKaW5mby50ZXh0Q29udGVudD1KU09OLnN0cmluZ2lmeShqLnBsYW4sbnVsbCwxKTsKfWNhdGNoKGUpe3NheSgn16nXkteZ15DXlDogJytlLm1lc3NhZ2UsdHJ1ZSk7fWZpbmFsbHl7Z28uZGlzYWJsZWQ9ZmFsc2U7fX0pOwoKdmFyIGdnPWRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnZycpLGdtc2c9ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dtc2cnKTsKZ2cuYWRkRXZlbnRMaXN0ZW5lcignY2xpY2snLGFzeW5jIGZ1bmN0aW9uKCl7Z2cuZGlzYWJsZWQ9dHJ1ZTtnbXNnLnN0eWxlLmNvbG9yPScjMDBmYzI1JztnbXNnLnRleHRDb250ZW50PSfXntem15nXmdeo4oCmJzt2YXIgdDA9cGVyZm9ybWFuY2Uubm93KCk7CnRyeXt2YXIgcj1hd2FpdCBmZXRjaCgnL2FwaS9nZW5lcmF0ZScse21ldGhvZDonUE9TVCcsaGVhZGVyczp7J0NvbnRlbnQtVHlwZSc6J2FwcGxpY2F0aW9uL2pzb24nfSxib2R5OkpTT04uc3RyaW5naWZ5KHtwcm9tcHQ6ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dwJykudmFsdWUsbW9kZWw6ZG9jdW1lbnQuZ2V0RWxlbWVudEJ5SWQoJ2dtJykudmFsdWV9KX0pOwp2YXIgaj1hd2FpdCByLmpzb24oKS5jYXRjaChmdW5jdGlvbigpe3JldHVybiB7ZXJyb3I6J9eq16nXldeR15Qg15zXkCDXqten15nXoNeUICgnK3Iuc3RhdHVzKycpJ307fSk7CmlmKCFyLm9rfHxqLmVycm9yKXtnbXNnLnN0eWxlLmNvbG9yPScjZmY4ZjhmJztnbXNnLnRleHRDb250ZW50PSfXoNeb16nXnDogJysoai5lcnJvcnx8ci5zdGF0dXMpO3JldHVybjt9CmRvY3VtZW50LmdldEVsZW1lbnRCeUlkKCdnaScpLnNyYz1qLmltYWdlO2dtc2cudGV4dENvbnRlbnQ9J9ee15XXm9efINeRLScrKChwZXJmb3JtYW5jZS5ub3coKS10MCkvMTAwMCkudG9GaXhlZCgxKSsnINep16DXmdeV16ogKNeq16jXkteV150gJysoai5tcy50cmFuc2xhdGUvMTAwMCkudG9GaXhlZCgxKSsnLCDXpteZ15XXqCAnKyhqLm1zLmdlbmVyYXRlLzEwMDApLnRvRml4ZWQoMSkrJyknOwpkb2N1bWVudC5nZXRFbGVtZW50QnlJZCgnZ2luZm8nKS50ZXh0Q29udGVudD1qLmVuZ2xpc2grJ1xuWycrai5tb2RlbCsnXSc7Cn1jYXRjaChlKXtnbXNnLnN0eWxlLmNvbG9yPScjZmY4ZjhmJztnbXNnLnRleHRDb250ZW50PSfXqdeS15nXkNeUOiAnK2UubWVzc2FnZTt9ZmluYWxseXtnZy5kaXNhYmxlZD1mYWxzZTt9fSk7Cjwvc2NyaXB0PjwvYm9keT48L2h0bWw+Cg=="), c => c.charCodeAt(0)));

const ALLOWED = [
  "https://elronprint.co.il",
  "https://www.elronprint.co.il",
  "https://mxgb4q-em.myshopify.com",
];
const VISION = ["@cf/meta/llama-4-scout-17b-16e-instruct", "@cf/google/gemma-3-12b-it"];
const PAINT = "@cf/black-forest-labs/flux-2-klein-4b";
const SCHNELL = "@cf/black-forest-labs/flux-1-schnell";
const TEXT_LLM = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const GEN_W = 1024, GEN_H = 1024;
const TR_SYS = `You turn a short Hebrew (or English) request for a T-shirt illustration into one English image prompt.
Describe only the artwork: the subject, its look, pose and the drawing style the user asked for (keep their style words; if none, use "bold colourful illustration").
Never include any words, letters, slogans or text to be written in the picture.
Answer with the English prompt only, one line, at most 60 words.`;
const BG_W = 816, BG_H = 1024; // 4:5
const BG_SYS = `You turn a short Hebrew (or English) description of a picture background into one English image prompt.
Describe a full-frame scene or texture that fills the whole picture, keep the user's style words, and say "soft, with calm empty space in the centre for a greeting text".
Never include any words, letters or text to be written in the picture.
Answer with the English prompt only, one line, at most 60 words.`;
const BG_SUFFIX = ", full-frame background, high quality, no text, no letters, no words, no watermark";
const GEN_SUFFIX = ", T-shirt print artwork, single centred subject with wide empty margins, plain pure white background, no text, no letters, no words, no t-shirt, no mockup, no frame, no backdrop shape";
const W = 880, H = 1056; // יחס 4500x5400, מתחת למגה-פיקסל אחד

const SYS = `You plan a "same design, different cast" remix of a printed T-shirt graphic.
Look only at the printed artwork (ignore any person wearing it, the garment, the room).
Return ONLY a JSON object with these keys:
"subject": the main character(s) of the artwork, short and concrete (e.g. "a smiling bubble tea cup, a croissant and an ice cream cone with cartoon faces").
"new_subject": a DIFFERENT individual of the SAME category, same count, same size, same pose and same position. A woman stays a woman of the same age and build with a different face and hair; a man stays a man; an animal becomes a different animal of similar size; a food or object character becomes a different food or object character. Never turn a human into an animal. Never the same thing with a new adjective.
"text": every piece of lettering in the artwork, exactly as written, lines separated by " / ". Empty string if none.
"text_is_hebrew": true if any of the lettering is Hebrew.
"new_text": new English wording with the same intent and roughly the same length and line count, lines separated by " / ". Empty string if "text" is empty or Hebrew.
"style": one short phrase naming the rendering style (e.g. "flat two-colour vector print", "semi-realistic painted illustration").`;

function cors(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function json(obj, status, h) {
  return new Response(JSON.stringify(obj), { status: status || 200, headers: { ...h, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
function b64(bytes) {
  const u = new Uint8Array(bytes); let s = "";
  for (let i = 0; u.length > i; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
function dataUrl(b) {
  const t = b.startsWith("iVBOR") ? "image/png" : b.startsWith("UklGR") ? "image/webp" : "image/jpeg";
  return "data:" + t + ";base64," + b;
}
function parsePlan(out) {
  let r = out && (out.response !== undefined ? out.response : out);
  if (r && typeof r === "object") return r;
  r = String(r || "");
  const a = r.indexOf("{"), b = r.lastIndexOf("}");
  if (0 > a || a >= b) throw new Error("no JSON in vision answer: " + r.slice(0, 200));
  return JSON.parse(r.slice(a, b + 1));
}
function clean(s, n) { return String(s || "").replace(/["\\]/g, "'").replace(/\s+/g, " ").trim().slice(0, n || 300); }

async function plan(env, bigBytes, type) {
  const url = "data:" + type + ";base64," + b64(bigBytes);
  let lastErr;
  for (const model of VISION) {
    try {
      const out = await env.AI.run(model, {
        messages: [
          { role: "system", content: SYS },
          { role: "user", content: [
            { type: "text", text: "Plan the remix of this T-shirt artwork. JSON only." },
            { type: "image_url", image_url: { url } },
          ] },
        ],
        max_tokens: 500, temperature: 0.8,
      });
      const p = parsePlan(out);
      p.model = model;
      return p;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error("vision failed");
}

function paintPrompt(p) {
  const parts = [
    "Recreate the T-shirt graphic shown in image 0 as a new print design.",
    "Keep exactly the same layout, composition, proportions, art style, rendering technique, line work, colour palette and typography style as image 0.",
  ];
  if (p.subject && p.new_subject) parts.push(`Change only the character: replace ${clean(p.subject)} with ${clean(p.new_subject)}, same size, same pose, same position.`);
  if (p.text && p.text_is_hebrew) parts.push("Remove all lettering and leave its area empty; draw no letters at all.");
  else if (p.text && p.new_text) parts.push(`Replace the lettering "${clean(p.text, 160)}" with "${clean(p.new_text, 160)}", spelled exactly, same font style, same size and same place.`);
  else parts.push("Draw no lettering at all.");
  parts.push("Flat artwork only, centred on a plain pure white background with wide empty margins. No t-shirt, no fabric, no person, no mockup, no frame, no backdrop shape.");
  return parts.join(" ");
}

async function paint(env, refBytes, type, prompt) {
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", String(W));
  form.append("height", String(H));
  form.append("input_image_0", new Blob([refBytes], { type }), "ref.jpg");
  const r = new Response(form);
  const out = await env.AI.run(PAINT, { multipart: { body: r.body, contentType: r.headers.get("content-type") } });
  if (!out || !out.image) throw new Error("no image from model");
  return out.image; // base64
}

async function translate(env, text, sys) {
  const out = await env.AI.run(TEXT_LLM, { messages: [{ role: "system", content: sys || TR_SYS }, { role: "user", content: text }], max_tokens: 160, temperature: 0.3 });
  const r = String((out && out.response) || "").replace(/[\r\n]+/g, " ").replace(/^["']|["']$/g, "").trim();
  if (!r) throw new Error("empty translation");
  return r.slice(0, 500);
}

async function generate(env, english, model, size, suffix) {
  const prompt = english + (suffix || GEN_SUFFIX);
  const w = (size && size[0]) || GEN_W, h = (size && size[1]) || GEN_H;
  if (model === "schnell") {
    const out = await env.AI.run(SCHNELL, { prompt, steps: 4 });
    if (!out || !out.image) throw new Error("no image from model");
    return { b64: out.image, model: SCHNELL };
  }
  const form = new FormData();
  form.append("prompt", prompt);
  form.append("width", String(w));
  form.append("height", String(h));
  const r = new Response(form);
  const out = await env.AI.run(PAINT, { multipart: { body: r.body, contentType: r.headers.get("content-type") } });
  if (!out || !out.image) throw new Error("no image from model");
  return { b64: out.image, model: PAINT };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/generate") {
      const origin = request.headers.get("Origin") || "";
      const ok = ALLOWED.includes(origin) || origin === url.origin;
      if (!ok) return new Response("forbidden", { status: 403 });
      const h = cors(origin);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
      if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: h });
      if (!env.AI) return json({ error: "חסר חיבור Workers AI בשם AI" }, 500, h);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const text = String(body.prompt || "").trim().slice(0, 300);
      if (!text) return json({ error: "כתבו מה לצייר" }, 400, h);
      const t0 = Date.now(); let english;
      try { english = await translate(env, text); }
      catch (e) { return json({ error: "התרגום נכשל: " + String(e && e.message || e).slice(0, 300) }, 502, h); }
      const t1 = Date.now(); let g;
      try { g = await generate(env, english, body.model === "schnell" ? "schnell" : "klein"); }
      catch (e) { return json({ error: "הציור נכשל: " + String(e && e.message || e).slice(0, 300), english }, 502, h); }
      const t2 = Date.now();
      return json({ image: dataUrl(g.b64), english, model: g.model, ms: { translate: t1 - t0, generate: t2 - t1 } }, 200, h);
    }

    if (url.pathname === "/api/background") {
      const origin = request.headers.get("Origin") || "";
      const ok = ALLOWED.includes(origin) || origin === url.origin;
      if (!ok) return new Response("forbidden", { status: 403 });
      const h = cors(origin);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
      if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: h });
      if (!env.AI) return json({ error: "חסר חיבור Workers AI בשם AI" }, 500, h);
      let body = {};
      try { body = await request.json(); } catch (e) {}
      const text = String(body.prompt || "").trim().slice(0, 400);
      if (3 > text.length) return json({ error: "כתבו תיאור קודם" }, 400, h);
      const count = Math.max(1, Math.min(4, parseInt(body.count, 10) || 1));
      const t0 = Date.now(); let english;
      try { english = await translate(env, text, BG_SYS); }
      catch (e) { return json({ error: "התרגום נכשל: " + String(e && e.message || e).slice(0, 300) }, 502, h); }
      const images = []; let lastErr = "";
      for (let i = 0; count > i; i++) {
        try { const g = await generate(env, english, "klein", [BG_W, BG_H], BG_SUFFIX); images.push(dataUrl(g.b64)); }
        catch (e) { lastErr = String(e && e.message || e).slice(0, 300); break; }
      }
      if (!images.length) return json({ error: "היצירה נכשלה: " + lastErr, english }, 502, h);
      return json({ images, english, asked: count, made: images.length, error_after: lastErr || undefined, seconds: Math.round((Date.now() - t0) / 100) / 10 }, 200, h);
    }

    if (url.pathname === "/api/remix") {
      const origin = request.headers.get("Origin") || "";
      const ok = ALLOWED.includes(origin) || origin === url.origin;
      if (!ok) return new Response("forbidden", { status: 403 });
      const h = cors(origin);
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: h });
      if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: h });
      if (!env.AI) return json({ error: "חסר חיבור Workers AI בשם AI" }, 500, h);

      let fd;
      try { fd = await request.formData(); } catch (e) { return json({ error: "צריך קובץ תמונה" }, 400, h); }
      const ref = fd.get("ref"), big = fd.get("big") || ref;
      if (!ref || typeof ref === "string") return json({ error: "צריך קובץ תמונה" }, 400, h);
      if (ref.size > 2 * 1024 * 1024 || big.size > 6 * 1024 * 1024) return json({ error: "התמונה גדולה מדי" }, 400, h);
      const refBytes = await ref.arrayBuffer(), bigBytes = await big.arrayBuffer();
      const type = ref.type && ref.type.startsWith("image/") ? ref.type : "image/jpeg";

      const t0 = Date.now(); let p;
      try { p = await plan(env, bigBytes, big.type || type); }
      catch (e) { return json({ error: "שלב הניתוח נכשל: " + String(e && e.message || e).slice(0, 300) }, 502, h); }
      const t1 = Date.now();
      const prompt = paintPrompt(p);
      let img;
      try { img = await paint(env, refBytes, type, prompt); }
      catch (e) { return json({ error: "שלב הציור נכשל: " + String(e && e.message || e).slice(0, 300), plan: p }, 502, h); }
      const t2 = Date.now();
      return json({ image: dataUrl(img), plan: { ...p, prompt }, ms: { analyze: t1 - t0, generate: t2 - t1 } }, 200, h);
    }

    if (url.pathname === "/") {
      return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  },
};
