// Delivery note reader: web uploads a scanned delivery note / invoice (PDF or image) → Gemini reads it,
// matching lines against open POs and the known item list → st_dn_save posts provisional GR to stock.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, apikey, authorization", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  const t = await r.text(); if (!r.ok) throw new Error(`${r.status} ${t}`); return t ? JSON.parse(t) : null;
}
const rpc = (fn: string, body: unknown) => sb(`rpc/${fn}`, { method: "POST", body: JSON.stringify(body) });

let GEMINI = "", MODEL = "gemini-3.5-flash";
async function gfetch(init: RequestInit) {
  let r: Response | null = null;
  for (const m of [...new Set([MODEL, "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"])]) {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI}`, init);
    if (![404, 429, 500, 503].includes(r.status)) return r;
  }
  return r!;
}

const prompt = (pos: unknown, items: unknown) => `This file is a scanned supplier delivery note / tax invoice / receipt (ใบส่งของ / ใบกำกับภาษี / ใบเสร็จ) delivered to a Thai Japanese restaurant (Shiniji). It may be printed or handwritten, Thai or English.
If the file contains SEVERAL separate documents (different suppliers or document numbers), return each one.
For each document extract:
- vendor: supplier company name as printed
- doc_no: the document / invoice number
- doc_date: YYYY-MM-DD (Thai Buddhist year 2569 or 69 = 2026)
- po_no: our PO number if printed (like PO2600821), else match it from OPEN_POS below when the vendor and items clearly match one PO, else null
- total: grand total before VAT if shown, else total
- lines: every product line with name (as printed), qty (the DELIVERED quantity; for weighed goods use the actual weight), unit, unit_price, amount.
For each line set "code" to our 10-digit item code: first look for the same product in the matching PO in OPEN_POS, otherwise in ITEMS. Only set a code when you are confident it is the same product (same kind, compatible size); otherwise code = null.
Ignore delivery fees, deposits, discounts and VAT lines (do not return them as lines).
Numbers: read decimals carefully (5.5 not 55); never invent lines that are not on the document.
OPEN_POS (last 10 days): ${JSON.stringify(pos)}
ITEMS ([code, name, stock unit]): ${JSON.stringify(items)}
Return JSON: {"docs":[{"vendor":string,"doc_no":string|null,"doc_date":string|null,"po_no":string|null,"total":number|null,"lines":[{"name":string,"code":string|null,"qty":number,"unit":string|null,"unit_price":number|null,"amount":number|null}]}]}`;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    const S = Object.fromEntries(((await sb("st_secrets?select=name,value")) as any[]).map((r) => [r.name, r.value]));
    GEMINI = S.GEMINI_API_KEY ?? ""; MODEL = S.GEMINI_MODEL || MODEL;
    const body = await req.json().catch(() => ({}));
    const u = body.token ? await rpc("st_login", { p_pin: body.token }).catch(() => null) : null;
    if (!u || !(u.is_admin || u.can_issue || u.can_receive)) return json({ error: "ไม่มีสิทธิ์ (ต้องเป็นสโตร์หรือแอดมิน)" }, 401);
    if (!body.data || !body.mime) return json({ error: "ไม่มีไฟล์" }, 400);

    const [pos, items] = await Promise.all([rpc("st_dn_po_hint", {}), rpc("st_dn_item_hint", {})]);
    const r = await gfetch({
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt(pos, items) }, { inline_data: { mime_type: body.mime, data: body.data } }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0 },
      }),
    });
    const j = await r.json();
    const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!t) return json({ error: "อ่านไฟล์ไม่ได้ ลองสแกนใหม่ให้ชัดขึ้น", detail: JSON.stringify(j).slice(0, 300) }, 422);
    let res = JSON.parse(t); if (Array.isArray(res)) res = { docs: res };
    const docs = (res.docs ?? []).filter((d: any) => (d.lines ?? []).length);
    if (!docs.length) return json({ error: "ไม่เจอรายการสินค้าในไฟล์นี้" }, 422);
    const out = [];
    for (const d of docs) out.push({ vendor: d.vendor, doc_no: d.doc_no, ...(await rpc("st_dn_save", { p_doc: d, p_by: u.name, p_file: body.name ?? null, p_auto: body.auto !== false })) });
    return json({ ok: true, docs: out });
  } catch (e) { return json({ error: String(e) }, 500); }
});
