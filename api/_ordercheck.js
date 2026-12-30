import { codeState } from "./_approve.js";
/* זמני (2026-12-30): אילו תמונות Printify מחזיר להזמנה עם עיצוב אישי. קריאה בלבד (GET), בלי פרטי לקוח.
   דף: GET /api/transform?job=ordercheck */
const SHOP = "26392235";
const arr = (v) => (Array.isArray(v) ? v : []);
async function get(path) {
  let last = "אין מפתח";
  for (const name of ["PRINTIFY_TOKEN", "PRINTIFY_CATALOG_TOKEN"]) {
    const t = String(process.env[name] || "").trim();
    if (!t) continue;
    const r = await fetch("https://api.printify.com/v1/shops/" + SHOP + "/" + path, { headers: { Authorization: "Bearer " + t, "User-Agent": "NodeJS" } });
    if (r.ok) return { ok: true, d: await r.json() };
    last = name + " " + r.status;
    if (![401, 403].includes(r.status)) break;
  }
  return { ok: false, why: last };
}
export async function handleOrderCheck(res, body) {
  res.setHeader("Cache-Control", "no-store");
  const s = codeState(body.code);
  if (s !== "ok") return res.status(403).json({ error: s === "locked" ? "יותר מדי ניסיונות. נסה שוב בעוד 10 דקות." : s === "unset" ? "קוד מנהל לא הוגדר." : "קוד מנהל שגוי." });
  const num = String(body.order || "").replace(/\D/g, "");
  if (!num) return res.status(400).json({ error: "חסר מספר הזמנה." });
  try {
    let hit = null, pages = 0;
    for (let p = 1; p <= 6 && !hit; p++) {
      const r = await get("orders.json?limit=10&page=" + p);
      if (!r.ok) return res.status(502).json({ error: "קריאת ההזמנות נכשלה: " + r.why });
      pages = p;
      hit = arr(r.d.data).find((o) => String((o.metadata && o.metadata.shop_order_label) || "").replace(/\D/g, "").startsWith(num));
      if (!arr(r.d.data).length || p >= (r.d.last_page || 1)) break;
    }
    if (!hit) return res.status(404).json({ error: "ההזמנה לא נמצאה ב-" + pages + " העמודים האחרונים." });
    /* תמונות החולצה המקורית: אותן כתובות, עם מספר המוצר של הלקוח */
    const PARENT = "6b1d14beb04d6b665e03879e";
    const par = await get("products/" + PARENT + ".json"), base = par.ok ? arr(par.d.images) : [];
    const one = await get("orders/" + hit.id + ".json"), o = one.ok ? one.d : hit, lines = [];
    for (const l of arr(o.line_items)) {
      const out = { product_id: l.product_id, variant_id: l.variant_id, status: l.status, fields: Object.keys(l), title: l.metadata && l.metadata.title };
      const extra = {};
      for (const k of Object.keys(l)) if (/person|print|preview|image|mockup/i.test(k)) extra[k] = l[k];
      out.extra = extra;
      const p = await get("products/" + l.product_id + ".json");
      if (!p.ok) out.product = "לא נקרא: " + p.why;
      else {
        const d = p.d, ex = Array.isArray(d.external) ? d.external[0] : d.external;
        out.product = { title: d.title, created: d.created_at, updated: d.updated_at, visible: d.visible, shopify: (ex && ex.id) || null,
          images: arr(d.images).filter((i) => arr(i.variant_ids).includes(l.variant_id)).slice(0, 6).map((i) => ({ src: i.src, position: i.position })),
          design: arr(d.print_areas).filter((a) => arr(a.variant_ids).includes(l.variant_id)).flatMap((a) => arr(a.placeholders)).flatMap((h) => arr(h.images).map((i) => ({ side: h.position, name: i.name, type: i.type, src: i.src, w: i.width, h: i.height, scale: i.scale, x: i.x, y: i.y }))) };
      }
      out.parent = par.ok ? base.length : par.why;
      out.swapped = [];
      let pick = base.filter((i) => arr(i.variant_ids).includes(l.variant_id)).slice(0, 6);
      if (!pick.length) pick = base.slice(0, 2);
      for (const i of pick) {
        const src = String(i.src || ""), url = src.split(PARENT).join(l.product_id);
        const it = { position: i.position, src: url, original: src, same: url === src };
        if (/^https:\/\/[a-z0-9.-]+\.printify\.com\//.test(url)) {
          try { const r = await fetch(url); const b = Buffer.from(await r.arrayBuffer()); it.status = r.status; it.type = r.headers.get("content-type"); it.bytes = b.length; } catch (e) { it.status = "error"; }
        }
        out.swapped.push(it);
      }
      const po = await get("products/" + l.product_id + "/personalization_options.json");
      out.options = po.ok ? po.d : "לא נקרא: " + po.why;
      lines.push(out);
    }
    return res.status(200).json({ order: num, status: o.status, fields: Object.keys(o), lines });
  } catch (e) {
    console.error("[ordercheck]", String((e && e.message) || e));
    return res.status(502).json({ error: "הבדיקה נכשלה: " + String((e && e.message) || e).slice(0, 80) });
  }
}
export function orderCheckPage(res) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("X-Robots-Tag", "noindex");
  res.setHeader("Cache-Control", "no-store");
  return res.status(200).send(PAGE);
}
const PAGE = `<!DOCTYPE html><html lang="he" dir="rtl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>בדיקת תמונות מהזמנה</title>
<style>*{box-sizing:border-box}[hidden]{display:none!important}body{margin:0;background:#141414;color:#efecec;font:16px/1.6 Arial,sans-serif;padding:20px}main{max-width:560px;margin:auto}h1{font-size:22px}
label{display:block;font-weight:700;margin-bottom:12px}input,button{width:100%;font:inherit;padding:13px;border-radius:8px;margin-top:4px}input{background:#1f1f1f;color:#fff;border:1px solid #777}button{background:#00fc25;color:#111;border:0;font-weight:700}
.c{border:1px solid #555;border-radius:10px;padding:12px;margin:14px 0;overflow-wrap:anywhere}.g{display:grid;grid-template-columns:1fr 1fr;gap:8px}img{width:100%;background:#888;border-radius:6px;display:block}#m{font-weight:700}</style></head><body><main>
<h1>בדיקת תמונות מהזמנה</h1><p>קריאה בלבד. לא משנה כלום ב-Printify.</p><form id="f"><label>קוד מנהל<input id="c" type="password" autocomplete="off" required></label><label>מספר הזמנה<input id="o" inputmode="numeric" value="1029" required></label><button id="b">בדוק</button></form><p id="m" role="status"></p><button id="k" hidden>העתק תוצאה</button><div id="r"></div></main><script>
(function(){var $=function(i){return document.getElementById(i)},last="";function el(t,x,c){var e=document.createElement(t);if(x!=null)e.textContent=x;if(c)e.className=c;return e}
function pics(b,h,a){b.appendChild(el("b",h+": "+a.length));var g=el("div",null,"g");a.forEach(function(i){var f=el("div"),m=el("img");m.src=i.src;m.alt="";f.appendChild(m);f.appendChild(el("small",i.position||i.side||""));g.appendChild(f)});b.appendChild(g)}
$("f").onsubmit=function(e){e.preventDefault();$("b").disabled=true;$("k").hidden=true;$("r").textContent="";$("m").textContent="קורא מ-Printify...";
fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"ordercheck",code:$("c").value,order:$("o").value})}).then(function(r){return r.json()}).then(function(d){if(d.error)throw new Error(d.error);last=JSON.stringify(d);$("k").hidden=false;$("m").textContent="הזמנה "+d.order+", מצב: "+d.status;
d.lines.forEach(function(l,n){var b=el("div",null,"c");b.appendChild(el("p","חולצה "+(n+1)+" · "+(l.title||"")));if(typeof l.product==="string")b.appendChild(el("p","המוצר "+l.product));else{pics(b,"תמונות חולצה",l.product.images);pics(b,"קבצי עיצוב",l.product.design)}if(l.swapped)pics(b,"תמונות של החולצה של הלקוח",l.swapped);$("r").appendChild(b)})})
.catch(function(x){$("m").textContent=x.message||"אין חיבור. נסה שוב."}).then(function(){$("b").disabled=false})};
$("k").onclick=function(){navigator.clipboard.writeText(last).then(function(){$("k").textContent="הועתק"},function(){$("m").textContent="ההעתקה לא הצליחה. שלח צילום מסך."})}})();
</script></body></html>`;
