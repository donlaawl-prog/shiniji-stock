// Shiniji Store LINE bot — group roles, internal commands, form reading (Gemini), silent capture in supplier groups, PO PDF capture, prep/yield sheets, waste
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

let LINE_TOKEN = "", LINE_SECRET = "", GEMINI = "", MODEL = "gemini-3.5-flash", FORM_MODE = "manual", CRON = "";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP = "https://donlaawl-prog.github.io/shiniji-stock/";
const DEPT: Record<string, string> = { service: "บริการ", hot: "ครัวร้อน", cold: "ครัวเย็น", bar: "บาร์" };
const LOC: Record<string, string> = { store: "สโตร์หลังบ้าน", bar: "สโตร์บาร์", front: "หน้าบ้าน" };

const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}
const rpc = (fn: string, body: unknown) => sb(`rpc/${fn}`, { method: "POST", body: JSON.stringify(body) });
const log = (o: Record<string, unknown>) => sb("st_bot_log", { method: "POST", body: JSON.stringify(o), headers: { Prefer: "return=minimal" } }).catch(() => {});

async function verify(body: string, sig: string | null) {
  if (!LINE_SECRET || !sig) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(LINE_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return btoa(String.fromCharCode(...new Uint8Array(mac))) === sig;
}
async function reply(token: string, text: string) {
  await fetch("https://api.line.me/v2/bot/message/reply", {
    method: "POST",
    headers: { Authorization: `Bearer ${LINE_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify({ replyToken: token, messages: [{ type: "text", text: text.slice(0, 4900) }] }),
  });
}
// reply; if the reply token expired (slow AI), push to the group instead
async function replyOrPush(token: string, to: string | undefined, text: string) {
  const r = await fetch("https://api.line.me/v2/bot/message/reply", { method: "POST", headers: { Authorization: `Bearer ${LINE_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ replyToken: token, messages: [{ type: "text", text: text.slice(0, 4900) }] }) });
  if (r.ok || !to) return;
  await fetch("https://api.line.me/v2/bot/message/push", { method: "POST", headers: { Authorization: `Bearer ${LINE_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ to, messages: [{ type: "text", text: text.slice(0, 4900) }] }) }).catch(() => {});
}
async function lineImage(id: string): Promise<{ b64: string; mime: string }> {
  const r = await fetch(`https://api-data.line.me/v2/bot/message/${id}/content`, { headers: { Authorization: `Bearer ${LINE_TOKEN}` } });
  const buf = new Uint8Array(await r.arrayBuffer());
  let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { b64: btoa(s), mime: r.headers.get("content-type") ?? "image/jpeg" };
}

// Gemini with model fallback (models get retired / overloaded); 2 rounds with a short wait, then AI_BUSY so the caller can tell the user instead of going silent
class AIBusy extends Error {}
async function gfetch(init: RequestInit) {
  let last = "";
  for (let round = 0; round < 2; round++) {
    for (const m of [...new Set([MODEL, "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"])]) {
      let r: Response;
      try { r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI}`, { ...init, signal: AbortSignal.timeout(30000) }); }
      catch (e) { last = "timeout"; continue; }
      if (![404, 429, 500, 503].includes(r.status)) return r;
      last = String(r.status);
    }
    if (round === 0) await new Promise((ok) => setTimeout(ok, 4000));
  }
  throw new AIBusy("AI_BUSY " + last);
}

// ---------- groups
async function groupInfo(gid: string): Promise<{ role: string; name?: string }> {
  const g: any[] = await sb(`st_groups?select=role,name&group_id=eq.${encodeURIComponent(gid)}`);
  if (g.length) return g[0];
  let name = "";
  try { const r = await fetch(`https://api.line.me/v2/bot/group/${gid}/summary`, { headers: { Authorization: `Bearer ${LINE_TOKEN}` } }); name = (await r.json()).groupName ?? ""; } catch { /* ignore */ }
  await sb("st_groups", { method: "POST", headers: { Prefer: "resolution=ignore-duplicates,return=minimal" }, body: JSON.stringify({ group_id: gid, name, role: "unset" }) });
  return { role: "unset", name };
}

// ---------- form reading
const PROMPT = `This is a photo of a printed stock form from a Japanese restaurant (Thai language).
Top-right corner has a form ID box: one of REQ-SERVICE, REQ-HOT, REQ-COLD, REQ-BAR, CNT-STORE, CNT-BAR, FRT-COLD, FRT-HOT, PRP-COLD, PRP-HOT. If none is visible, form_id = null.
Each table row has: row number (#), a 10-digit item code column (bold), item name, unit, and handwritten number box(es) on the right. FRT forms have two boxes: whole units, and leftover grams/partial (put leftover in "partial", as a number in the SAME unit if it is a fraction like 0.5, otherwise grams).
Read ONLY rows whose number box has a handwritten number. Ignore empty boxes, crossed-out values use the corrected value.
For handwritten extra rows without a printed code, set code=null and copy the handwritten item name.
Also read the handwritten date (convert to YYYY-MM-DD; Thai Buddhist years: 69 or 2569 means 2026) and the person's name if written.
Return JSON: {"form_id":string|null,"date":string|null,"by":string|null,"rows":[{"no":int,"code":string|null,"name":string,"qty":number,"partial":number|null,"partial_is_grams":boolean}]}`;

async function readForm(img: { b64: string; mime: string }) {
  const r = await gfetch({
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: img.mime, data: img.b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }),
  });
  const j = await r.json();
  const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!t) throw new Error("Gemini: " + JSON.stringify(j).slice(0, 300));
  let fx = JSON.parse(t); if (Array.isArray(fx)) fx = fx[0] ?? {};
  return fx as { form_id: string | null; date: string | null; by: string | null; rows: { no: number; code: string | null; name: string; qty: number; partial?: number | null; partial_is_grams?: boolean }[] };
}

const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const f = (n: number) => Number(n).toLocaleString("th-TH", { maximumFractionDigits: 2 });
const short = (s: string) => (s ?? "").replace(/^\[\d+\]\s*/, "").replace(/\s*\(.*$/, "");
const vshort = (s: string) => (s ?? "-").replace(/บริษัท|จำกัด|\(มหาชน\)|ห้างหุ้นส่วน/g, "").trim();

// ---------- PO (PDF from purchasing) → st_po / st_po_lines
const PO_PROMPT = `This file is a Purchase Order (ใบสั่งซื้อ) PDF from a Thai restaurant's purchasing system (TVS). If it is NOT a purchase order, return {"is_po":false}.
Otherwise extract: PO number (like PO2600821), supplier/vendor name exactly as printed, PO date (YYYY-MM-DD; convert Thai Buddhist year 2569 → 2026), every line item: product code as printed, item name, quantity, unit, unit price (before VAT), line amount (before VAT), and the total before VAT.
If the PDF contains several POs, return them all.
Return JSON {"is_po":boolean,"pos":[{"po_no":string,"supplier":string,"po_date":string|null,"total":number|null,"lines":[{"code":string|null,"name":string,"qty":number,"unit":string|null,"price":number|null,"amount":number|null}]}]}`;
async function sha(s: string) { const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)); return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join(""); }
async function handlePO(ev: any, gid: string) {
  const file = await lineImage(ev.message.id);
  const hash = await sha(file.b64);
  const seen: any[] = await sb(`st_bot_log?select=id,at,result&msg_type=eq.po&result->>hash=eq.${hash}&order=at.desc&limit=1`);
  if (seen.length) {
    const r0 = seen[0].result ?? {};
    if (!r0.pending) return (r0.pos ?? []).length ? `📄 PO นี้เก็บไว้แล้ว ✅ (${r0.pos.map((p: any) => p.po_no).join(", ")})` : null;
    if (Date.now() - new Date(seen[0].at).getTime() < 5 * 60e3) return null; // the same file is being read right now (sent to 2 groups)
    await sb(`st_bot_log?id=eq.${seen[0].id}`, { method: "DELETE" }).catch(() => {});
  }
  const [mark] = await sb("st_bot_log?select=id", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ group_id: gid, user_id: ev.source.userId ?? null, msg_type: "po", result: { hash, pending: true } }) });
  try { return await readPO(ev, gid, file, hash, mark.id); }
  catch (e) { await sb(`st_bot_log?id=eq.${mark.id}`, { method: "DELETE" }).catch(() => {}); throw e; }
}
async function readPO(ev: any, gid: string, file: { b64: string; mime: string }, hash: string, logId: number) {
  const r = await gfetch({
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: PO_PROMPT }, { inline_data: { mime_type: "application/pdf", data: file.b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }),
  });
  const j = await r.json(); const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!t) throw new Error("Gemini PO: " + JSON.stringify(j).slice(0, 300));
  const res = JSON.parse(t);
  await sb(`st_bot_log?id=eq.${logId}`, { method: "PATCH", body: JSON.stringify({ result: { ...res, hash } }) });
  if (!res.is_po || !res.pos?.length) return null;
  const out: string[] = [];
  for (const p of res.pos) {
    if (!p.po_no) continue;
    await sb("st_po", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ po_no: p.po_no, supplier: p.supplier, po_date: p.po_date, total: p.total, group_id: gid, message_id: ev.message.id, file_name: ev.message.fileName ?? null, raw: p }) });
    await sb(`st_po_lines?po_no=eq.${encodeURIComponent(p.po_no)}`, { method: "DELETE" });
    const lines = [];
    for (const [k, l] of (p.lines ?? []).entries()) {
      const code = await rpc("st_match_item", { p_code: l.code ?? "", p_name: l.name ?? "" }).catch(() => null);
      lines.push({ po_no: p.po_no, line: k + 1, code_printed: l.code, item_code: code, name: l.name, qty: l.qty, unit: l.unit, price: l.price, amount: l.amount });
    }
    if (lines.length) await sb("st_po_lines", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(lines) });
    const miss = lines.filter((l) => !l.item_code).length;
    out.push(`📄 ${p.po_no} · ${vshort(p.supplier)} · ${lines.length} รายการ${p.total ? ` · ฿${f(p.total)}` : ""}${miss ? ` (จับคู่รหัสไม่ได้ ${miss})` : ""}`);
  }
  return out.length ? "เก็บ PO แล้ว ✅\n" + out.join("\n") : null;
}
const isPdf = (m: any) => m.type === "file" && /\.pdf$/i.test(m.fileName ?? "");

// ---------- PREP (butchering) sheet PRP-COLD / PRP-HOT → draft logs, confirmed with "ok"
const PREP_PROMPT = `This is a photo of a printed butchering/portioning log from a Japanese restaurant (Thai). Top-right box: PRP-COLD or PRP-HOT.
Table columns: #, 10-digit item code (printed), item name, then handwritten numbers: "ก่อนแล่ (kg)" = weight_in, "จำนวนตัว/ชิ้น" = pieces, "ได้เนื้อ/พอร์ชัน (kg)" = main, "หัว (kg)" = head, "เศษใช้ได้ (kg)" = trim, "ทิ้ง (kg)" = waste, "คนแล่" = by (a name).
Read ONLY rows where weight_in is written. Empty cell = null. Use corrected values if crossed out. Decimals matter (5.5 not 55). Rows without a printed code: copy the handwritten item name and set code=null.
Also read the date (YYYY-MM-DD; Thai year 69/2569 = 2026).
Return JSON {"form_id":string,"date":string|null,"rows":[{"code":string|null,"name":string,"weight_in":number,"pieces":number|null,"main":number|null,"head":number|null,"trim":number|null,"waste":number|null,"by":string|null}]}`;
const pct = (a: number, b: number) => (b ? ((a / b) * 100).toFixed(1) : "-");
function prepLine(l: any, name: string) {
  const out = [l.out_main, l.out_head, l.out_trim, l.out_waste].reduce((a: number, x: any) => a + (+x || 0), 0);
  const miss = +l.qty_in - out;
  return `• ${short(name)} ${f(l.qty_in)} kg → เนื้อ ${l.out_main != null ? f(l.out_main) : "-"} (${l.out_main != null ? pct(+l.out_main, +l.qty_in) : "-"}%)` +
    `${l.out_head != null ? " · หัว " + f(l.out_head) : ""}${l.out_trim != null ? " · เศษ " + f(l.out_trim) : ""}${l.out_waste != null ? " · ทิ้ง " + f(l.out_waste) : ""}` +
    `${Math.abs(miss) > 0.05 ? `\n   ${miss > 0 ? "⚠️ หายไป" : "⚠️ เกินมา"} ${f(Math.abs(miss))} kg` : ""}${l.by_who ? " · " + l.by_who : ""}`;
}
async function handlePrep(ev: any, img: { b64: string; mime: string }, station: string) {
  const r = await gfetch({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: PREP_PROMPT }, { inline_data: { mime_type: img.mime, data: img.b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }) });
  const j = await r.json(); const t = j?.candidates?.[0]?.content?.parts?.[0]?.text; if (!t) throw new Error("Gemini prep: " + JSON.stringify(j).slice(0, 200));
  let res = JSON.parse(t); if (Array.isArray(res)) res = res[0];
  const gid = ev.source.groupId ?? ev.source.roomId;
  await log({ group_id: gid, msg_type: "prep", result: res });
  const date = res.date && /^\d{4}-\d{2}-\d{2}$/.test(res.date) ? res.date : today();
  await sb(`st_prep_log?group_id=eq.${encodeURIComponent(gid)}&status=eq.draft`, { method: "PATCH", body: JSON.stringify({ status: "cancelled" }) });
  const lines: string[] = []; const bad: string[] = [];
  for (const x of res.rows ?? []) {
    if (!x.weight_in) continue;
    const code = (x.code && /^\d{10}$/.test(x.code) ? x.code : null) ?? (await rpc("st_match_item", { p_code: x.code ?? "", p_name: x.name ?? "" }).catch(() => null));
    if (!code) { bad.push(x.name); continue; }
    const row = { prep_date: date, station, item_code: code, qty_in: x.weight_in, pieces: x.pieces, out_main: x.main, out_head: x.head, out_trim: x.trim, out_waste: x.waste, by_who: x.by, status: "draft", source: "bot", group_id: gid, message_id: ev.message.id };
    const [ins] = await sb("st_prep_log?select=*", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
    lines.push(prepLine(ins, x.name));
  }
  if (!lines.length) return `🔪 อ่านใบแปรรูปไม่ได้ ลองถ่ายใหม่ให้เห็นทั้งแผ่นและตัวเลขชัด ๆ`;
  return `🔪 ใบแปรรูป ${DEPT[station]} · ${date}\n${lines.join("\n")}` + (bad.length ? `\n❓ ไม่รู้จัก: ${bad.join(", ")}` : "") +
    `\n\nถูกต้องพิมพ์ ok · ผิดพิมพ์ เช่น "แก้ แซลมอน เนื้อ 3.7" · ทิ้งพิมพ์ "ยกเลิก"`;
}
const SLOT: Record<string, string> = { "ก่อน": "qty_in", "ก่อนแล่": "qty_in", "เนื้อ": "out_main", "พอร์ชัน": "out_main", "หัว": "out_head", "เศษ": "out_trim", "ทิ้ง": "out_waste", "ตัว": "pieces" };
async function handlePrepText(gid: string, m: string): Promise<string | null> {
  const drafts: any[] = await sb(`st_prep_log?select=*&group_id=eq.${encodeURIComponent(gid)}&status=eq.draft&created_at=gt.${new Date(Date.now() - 12 * 3600e3).toISOString()}&order=id`);
  if (!drafts.length) return null;
  if (/^(ok|โอเค|โอเคร|ถูก|ถูกต้อง|ยืนยัน|ตกลง)$/i.test(m)) {
    const n = await rpc("st_prep_confirm", { p_ids: drafts.map((d) => d.id), p_by: null });
    return `✅ บันทึกแปรรูปแล้ว ${n} รายการ · สต๊อกหน้าบ้านปรับให้แล้ว`;
  }
  if (/^ยกเลิก$/.test(m)) { await sb(`st_prep_log?group_id=eq.${encodeURIComponent(gid)}&status=eq.draft`, { method: "PATCH", body: JSON.stringify({ status: "cancelled" }) }); return "ยกเลิกใบแปรรูปที่รอยืนยันแล้ว"; }
  const a = m.match(/^แก้\s+(.+?)\s+(ก่อนแล่|ก่อน|เนื้อ|พอร์ชัน|หัว|เศษ|ทิ้ง|ตัว)\s+([\d.]+)$/);
  if (a) {
    const names: any[] = await sb(`st_items?select=code,name&code=in.(${drafts.map((d) => d.item_code).join(",")})`);
    const hit = names.find((n) => n.name.includes(a[1]));
    const d = hit && drafts.find((x) => x.item_code === hit.code);
    if (!d) return `ไม่เจอ "${a[1]}" ในใบที่รอยืนยัน`;
    const [u] = await sb(`st_prep_log?id=eq.${d.id}&select=*`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify({ [SLOT[a[2]]]: +a[3] }) });
    return `แก้แล้ว\n${prepLine(u, hit.name)}\n\nครบแล้วพิมพ์ ok`;
  }
  return null;
}

// ---------- WASTE: "เสีย <ของ> <จำนวน> [หน่วย] [สาเหตุ]" (optional station word; number may come from a scale photo sent just before)
const ST_WORD: Record<string, string> = { "เย็น": "cold", "ครัวเย็น": "cold", "ร้อน": "hot", "ครัวร้อน": "hot", "บาร์": "bar", "บริการ": "service", "สโตร์": "store", "หลังบ้าน": "store" };
const ST_NAME: Record<string, string> = { cold: "ครัวเย็น", hot: "ครัวร้อน", bar: "บาร์", service: "บริการ", store: "สโตร์หลังบ้าน" };
const SCALE_PROMPT = `Photo of food on a digital kitchen scale. Read the number on the scale display. Return JSON {"weight":number|null,"unit":"kg"|"g"|null}. If the display is not readable return nulls.`;
// ---------- WASTE v2: photo of scale + 1–2 words + one tap. Drafts in st_waste_draft; buttons are LINE quick-reply postbacks "w|<draft>|<field>|<value>"
const REASONS = ["ช้ำ/เสีย", "หมดอายุ", "ทำตก/หก", "ทำผิด/ลูกค้าคืน", "อื่นๆ"];
const REASON_WORDS: [RegExp, string][] = [
  [/^(ช้ำ|เน่า|บูด|เหม็น|ขึ้นรา|ไหม้|เละ|เสีย)$/, "ช้ำ/เสีย"], [/^(หมดอายุ|เก่า|ค้าง|เลยวัน)$/, "หมดอายุ"],
  [/^(ตก|หก|ทำตก|ทำหก|แตก|ร่วง)$/, "ทำตก/หก"], [/^(ผิด|ทำผิด|คืน|ลูกค้าคืน|ตีกลับ|ทำเกิน)$/, "ทำผิด/ลูกค้าคืน"]];
const UNIT_RE = /^(kg|กก|กิโล|โล|g|กรัม|ลูก|ชิ้น|แพ็ค|แพค|pack|ขวด|bt|ตัว|ที่|ถุง|กล่อง|แผ่น|ขา|หัว|ซอง)$/i;
const norm = (s: string) => (s ?? "").toLowerCase().replace(/[\s่้๊๋็์ะ]/g, "");
const lbl = (s: string) => { const t = short(s); return t.length > 20 ? t.slice(0, 19) + "…" : t; };
// button labels for a candidate list: short Thai name, plus the distinguishing (English) part when two look the same
function candLabels(cs: any[]) {
  const base = (n: string) => short(n).replace(/^FG\./, "").replace(/^เนื้อปลา|^ปลา/, "");
  const cnt: Record<string, number> = {}; cs.forEach((c) => { const b = base(c.name); cnt[b] = (cnt[b] ?? 0) + 1; });
  return cs.map((c) => { const b = base(c.name); if (cnt[b] < 2) return lbl(b);
    const ex = [...(c.name ?? "").matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).filter((x) => !/^\d|kg|pack|pcs|กก|กรัม/i.test(x));
    const tail = ex[ex.length - 1] ?? c.code.slice(-4); const room = 20 - tail.length - 1; return (b.slice(0, Math.max(room, 4)) + " " + tail).slice(0, 20); });
}
type QR = { label: string; data: string; text?: string };
async function replyQ(token: string, text: string, qr: QR[] = []) {
  const msg: any = { type: "text", text: text.slice(0, 4900) };
  if (qr.length) msg.quickReply = { items: qr.slice(0, 13).map((q) => ({ type: "action", action: { type: "postback", label: q.label.slice(0, 20), data: q.data, displayText: (q.text ?? q.label).slice(0, 300) } })) };
  await fetch("https://api.line.me/v2/bot/message/reply", { method: "POST", headers: { Authorization: `Bearer ${LINE_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ replyToken: token, messages: [msg] }) });
}
async function replyM(token: string, gid: string | undefined, a: Ans) {
  if (!a.qr?.length) return replyOrPush(token, gid, a.text);
  const msg = { type: "text", text: a.text.slice(0, 4900), quickReply: { items: a.qr.slice(0, 13).map((t) => ({ type: "action", action: { type: "message", label: t.slice(0, 20), text: t } })) } };
  await fetch("https://api.line.me/v2/bot/message/reply", { method: "POST", headers: { Authorization: `Bearer ${LINE_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ replyToken: token, messages: [msg] }) });
}
async function readScale(mid: string) {
  const img = await lineImage(mid);
  const r = await gfetch({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: SCALE_PROMPT }, { inline_data: { mime_type: img.mime, data: img.b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }) });
  const j = await r.json(); const t = j?.candidates?.[0]?.content?.parts?.[0]?.text; if (!t) return null;
  let x = JSON.parse(t); if (Array.isArray(x)) x = x[0];
  if (!x?.weight) return null;
  return { qty: x.unit === "g" ? x.weight / 1000 : +x.weight, unit: "kg", photo: mid };
}
async function scaleFromLastPhoto(gid: string, uid: string | null) {
  const rows: any[] = await sb(`st_bot_log?select=payload,at&msg_type=eq.image&group_id=eq.${encodeURIComponent(gid)}${uid ? `&user_id=eq.${encodeURIComponent(uid)}` : ""}&at=gt.${new Date(Date.now() - 10 * 60e3).toISOString()}&order=at.desc&limit=1`);
  const mid = rows[0]?.payload?.message_id; if (!mid) return null;
  const used: any[] = await sb(`st_waste_draft?select=id&photo=eq.${encodeURIComponent(mid)}&status=not.in.(replaced,cancel)&limit=1`);
  if (used.length) return null; // that photo already belongs to another waste entry
  return await readScale(mid);
}
async function personOf(gid: string, uid: string | null) {
  if (!uid) return { name: null as string | null, station: null as string | null };
  const p: any[] = await sb(`st_line_people?select=display_name,station&user_id=eq.${encodeURIComponent(uid)}`);
  let name = p[0]?.display_name ?? null;
  if (!name) { try { const r = await fetch(`https://api.line.me/v2/bot/group/${gid}/member/${uid}`, { headers: { Authorization: `Bearer ${LINE_TOKEN}` } }); name = (await r.json()).displayName ?? null; } catch { /* ignore */ }
    await sb("st_line_people", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ user_id: uid, display_name: name }) }).catch(() => {}); }
  return { name, station: p[0]?.station ?? null };
}
const setStationMemory = (uid: string | null, st: string) => uid ? sb("st_line_people", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify({ user_id: uid, station: st, updated_at: new Date().toISOString() }) }).catch(() => {}) : null;
const dUpd = (id: number, o: Record<string, unknown>) => sb(`st_waste_draft?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ ...o, updated_at: new Date().toISOString() }) });
async function openDraft(gid: string, uid: string | null, statuses = "open,need_qty") {
  if (!uid) return null;
  const r: any[] = await sb(`st_waste_draft?select=*&group_id=eq.${encodeURIComponent(gid)}&user_id=eq.${encodeURIComponent(uid)}&status=in.(${statuses})&created_at=gt.${new Date(Date.now() - 30 * 60e3).toISOString()}&order=id.desc&limit=1`);
  return r[0] ?? null;
}

// pick the item: learned alias (≥2 picks) → strong name match → single candidate in the station → else ask
async function resolveItem(q: string, station: string | null) {
  const cands: any[] = await rpc("st_find_item", { p_q: q, p_station: station });
  const al: any[] = await sb(`st_item_alias?select=item_code,hits&alias=eq.${encodeURIComponent(norm(q))}&hits=gte.2&order=hits.desc&limit=2`);
  if (al.length === 1 || (al.length > 1 && al[0].hits > al[1].hits)) {
    const hit = cands.find((c) => c.code === al[0].item_code) ?? (await rpc("st_find_item", { p_q: al[0].item_code, p_station: station }))[0];
    if (hit) return { item: hit, cands };
  }
  if (!cands.length) return { item: null, cands };
  const nq = norm(q);
  const strong = cands.filter((c) => [nq, "ปลา" + nq, "เนื้อ" + nq, "เนื้อปลา" + nq].includes(norm(short(c.name))));
  if (strong.length === 1) return { item: strong[0], cands };
  if (cands.length === 1) return { item: cands[0], cands };
  if (station) { const inSt = cands.filter((c) => (c.stations ?? []).includes(station)); if (inSt.length === 1 && cands.filter((c) => (c.stations ?? []).length).length === 1) return { item: inSt[0], cands }; }
  return { item: null, cands };
}

// ask for whatever is still missing, or save
async function advance(d: any, token: string, uid: string | null) {
  const it0 = d.item_code ? (d.cands ?? []).find((c: any) => c.code === d.item_code) ?? (await rpc("st_find_item", { p_q: d.item_code, p_station: d.station }))[0] : null;
  let it: any = null;
  if (it0) {
    let cs: any[] = d.cands ?? []; if (cs.length < 2 || !cs.some((c: any) => c.code === it0.code)) cs = await rpc("st_find_item", { p_q: short(it0.name).replace(/^FG\./, ""), p_station: null }).catch(() => [it0]);
    const i = cs.findIndex((c: any) => c.code === it0.code);
    it = { ...it0, name: i >= 0 && cs.length > 1 ? candLabels(cs)[i] : short(it0.name) };
  }
  if (!it) {
    const c = (d.cands ?? []).slice(0, 5);
    const L = candLabels(c);
    return replyQ(token, `"${d.q}" มีหลายตัว เลือกตัวที่เสียครับ`, [...c.map((x: any, i: number) => ({ label: L[i], data: `w|${d.id}|i|${x.code}`, text: short(x.name) + " " + (L[i].split(" ").slice(-1)[0] ?? "") })), { label: "ไม่มีในนี้", data: `w|${d.id}|x|none`, text: "ไม่มีในนี้" }]);
  }
  if (!d.station) {
    const p = await personOf(d.group_id, uid);
    const sts: string[] = it.stations ?? [];
    let st: string | null = null;
    if (p.station) st = p.station; // each person's own station (remembered after first answer); type ร้อน/เย็น to override
    else if (sts.length === 1) st = sts[0];
    else if (!sts.length && it.location === "bar") st = "bar";
    if (st) { d.station = st; await dUpd(d.id, { station: st }); }
    else {
      const opts = sts.length ? sts : ["cold", "hot", "service", "bar", "store"];
      return replyQ(token, `${short(it.name)} — เสียที่แผนกไหนครับ`, opts.map((s) => ({ label: ST_NAME[s], data: `w|${d.id}|s|${s}` })));
    }
  }
  if (d.qty == null) {
    const sc = await scaleFromLastPhoto(d.group_id, uid).catch(() => null);
    if (sc) { d.qty = sc.qty; d.unit_in = "kg"; d.photo = sc.photo; await dUpd(d.id, { qty: d.qty, unit_in: "kg", photo: d.photo }); }
    else { await dUpd(d.id, { status: "need_qty" }); return replyQ(token, `${short(it.name)} (${ST_NAME[d.station]}) — ส่งรูปของบนตาชั่ง หรือพิมพ์จำนวน เช่น 0.8 (หน่วย ${it.unit})`, [{ label: "ยกเลิก", data: `w|${d.id}|x|cancel`, text: "ยกเลิก" }]); }
  }
  const cost = await sb(`st_balance?select=avg_cost,last_price&code=eq.${encodeURIComponent(it.code)}&limit=1`).then((r: any[]) => +(r[0]?.avg_cost ?? r[0]?.last_price ?? 0)).catch(() => 0);
  if (!d.reason) {
    await dUpd(d.id, { status: "open" });
    const est = cost ? ` ≈ ฿${f(Math.round(cost * qtyStock(d, it)))}` : "";
    return replyQ(token, `🗑 ${short(it.name)} ${f(d.qty)} ${d.unit_in ?? it.unit} · ${ST_NAME[d.station]}${est}${d.photo ? "\n(อ่านน้ำหนักจากรูป)" : ""}\nเลือกสาเหตุเพื่อบันทึก`,
      [...REASONS.map((r, i) => ({ label: r, data: `w|${d.id}|r|${i}` })), { label: "ยกเลิก", data: `w|${d.id}|x|cancel`, text: "ยกเลิก" }]);
  }
  // save
  const p = await personOf(d.group_id, uid);
  const q = qtyStock(d, it);
  const res: any = await rpc("st_waste_add", { p_date: today(), p_station: d.station, p_code: it.code, p_qty: +q.toFixed(4), p_qty_input: d.qty, p_unit_input: d.unit_in, p_reason: d.reason, p_line_user: uid, p_by: p.name, p_photo: d.photo, p_group: d.group_id, p_source: "bot" });
  await dUpd(d.id, { status: "saved", waste_id: res.id });
  await setStationMemory(uid, d.station);
  return replyQ(token, `✅ บันทึกของเสีย ${ST_NAME[d.station]}\n${short(it.name)} ${f(d.qty)} ${d.unit_in ?? it.unit}${Math.abs(q - d.qty) > 1e-6 ? ` (= ${f(q)} ${it.unit})` : ""}${res.cost ? ` ≈ ฿${f(Math.round(res.cost))}` : ""}\nสาเหตุ: ${d.reason}${p.name ? " · " + p.name : ""}`,
    [{ label: "ผิด ยกเลิก", data: `w|${d.id}|u|${res.id}`, text: "ยกเลิกรายการนี้" }]);
}
function qtyStock(d: any, it: any) {
  const u = (d.unit_in ?? "").toLowerCase(), iu = (it.unit ?? "").toLowerCase();
  if (!u || u === iu || (["kg", "กก", "กิโล", "โล"].includes(u) && iu === "kg")) return +d.qty;
  const cu = it.count_units?.[d.station], ru = it.req_units?.[d.station];
  if (cu && cu.u === d.unit_in && cu.f) return d.qty * +cu.f;
  if (ru && ru.u === d.unit_in) return d.qty * +ru.f;
  if ((u === "g" || u === "กรัม") && iu === "kg") return d.qty / 1000;
  return +d.qty;
}

// text: "เสีย แซลมอน", "เสีย แซลมอน 0.8 ช้ำ", "ทิ้ง ไข่หวาน 2 ชิ้น ร้อน หมดอายุ"; or a bare number answering "พิมพ์จำนวน"
async function handleWaste(ev: any, gid: string, m: string, token: string): Promise<boolean> {
  const uid: string | null = ev.source.userId ?? null;
  if (/^ยกเลิกเสีย$/.test(m)) {
    const last: any[] = await sb(`st_waste?select=id&group_id=eq.${encodeURIComponent(gid)}${uid ? `&line_user=eq.${encodeURIComponent(uid)}` : ""}&status=eq.saved&created_at=gt.${new Date(Date.now() - 12 * 3600e3).toISOString()}&order=id.desc&limit=1`);
    if (!last.length) { await replyQ(token, "ไม่มีรายการของเสียของคุณให้ยกเลิก (ภายใน 12 ชม.)"); return true; }
    await rpc("st_waste_cancel_svc", { p_id: last[0].id });
    await replyQ(token, "↩️ ยกเลิกของเสียรายการล่าสุดแล้ว สต๊อกคืนให้แล้ว"); return true;
  }
  const num = m.match(/^(\d+(?:\.\d+)?)\s*(\S+)?$/);
  if (num && (!num[2] || UNIT_RE.test(num[2]))) {
    const d = await openDraft(gid, uid, "need_qty");
    if (!d) return false;
    d.qty = +num[1]; d.unit_in = num[2] ?? null; await dUpd(d.id, { qty: d.qty, unit_in: d.unit_in, status: "open" });
    await advance(d, token, uid); return true;
  }
  const a = m.match(/^(เสีย|ของเสีย|ทิ้ง)\s+(.+)$/); if (!a) return false;
  let station: string | null = null, qty: number | null = null, unitIn: string | null = null, reason: string | null = null; const name: string[] = [], extra: string[] = [];
  for (const t of a[2].split(" ")) {
    if (!station && ST_WORD[t]) { station = ST_WORD[t]; continue; }
    if (qty == null && /^\d+(\.\d+)?$/.test(t)) { qty = +t; continue; }
    if (qty != null && !unitIn && UNIT_RE.test(t)) { unitIn = t; continue; }
    const rw = REASON_WORDS.find(([re]) => re.test(t));
    if (!reason && rw && name.length) { reason = rw[1]; if (!rw[1].includes(t)) extra.push(t); continue; }
    if (reason || qty != null) extra.push(t); else name.push(t);
  }
  const q = name.join(" ");
  if (!q) { await replyQ(token, "พิมพ์ เสีย ตามด้วยชื่อของ เช่น เสีย แซลมอน (ส่งรูปตาชั่งก่อน ไม่ต้องใส่น้ำหนัก)"); return true; }
  if (reason && extra.length) reason = `${reason} (${extra.join(" ")})`; else if (!reason && extra.length) reason = extra.join(" ");
  if (station) await setStationMemory(uid, station);
  const p = await personOf(gid, uid);
  const { item, cands } = await resolveItem(q, station ?? p.station);
  if (!cands.length && !item) { await replyQ(token, `ไม่เจอ "${q}" ในระบบ ลองพิมพ์ชื่ออื่น เช่น ชื่อในใบรับของ`); return true; }
  await sb(`st_waste_draft?group_id=eq.${encodeURIComponent(gid)}&user_id=eq.${encodeURIComponent(uid ?? "")}&status=in.(open,need_qty)`, { method: "PATCH", body: JSON.stringify({ status: "replaced" }) }).catch(() => {});
  const [d] = await sb("st_waste_draft", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ group_id: gid, user_id: uid, q, item_code: item?.code ?? null, cands, station, qty, unit_in: unitIn, reason }) });
  await advance(d, token, uid); return true;
}

// button taps
async function handlePostback(ev: any, gid: string) {
  const [k, idS, field, val] = String(ev.postback?.data ?? "").split("|");
  if (k !== "w") return;
  const uid: string | null = ev.source.userId ?? null;
  const rows: any[] = await sb(`st_waste_draft?select=*&id=eq.${+idS}`);
  const d = rows[0]; if (!d || d.group_id !== gid) return;
  if (field === "u") { // undo a saved one
    const w: any[] = await sb(`st_waste?select=id,status&id=eq.${+val}`);
    if (w[0]?.status === "saved") { await rpc("st_waste_cancel_svc", { p_id: +val }); await dUpd(d.id, { status: "undone" }); return replyQ(ev.replyToken, "↩️ ยกเลิกแล้ว สต๊อกคืนให้แล้ว"); }
    return replyQ(ev.replyToken, "รายการนี้ยกเลิกไปแล้ว");
  }
  if (!["open", "need_qty"].includes(d.status)) return replyQ(ev.replyToken, d.status === "saved" ? "รายการนี้บันทึกไปแล้ว" : "รายการนี้ปิดไปแล้ว พิมพ์ เสีย [ชื่อของ] ใหม่ได้เลย");
  if (field === "x") { await dUpd(d.id, { status: "cancel" }); return replyQ(ev.replyToken, val === "none" ? `พิมพ์ชื่อให้ชัดขึ้นอีกนิด เช่น "เสีย ทูน่าแช่แข็ง" หรือ "เสีย อากามิ"` : "ยกเลิกแล้ว ไม่ได้บันทึก"); }
  if (field === "i") {
    d.item_code = val; await dUpd(d.id, { item_code: val });
    if (d.q) await sb("rpc/st_alias_hit", { method: "POST", body: JSON.stringify({ p_alias: norm(d.q), p_code: val }) }).catch(() => {});
  } else if (field === "s") { d.station = val; await dUpd(d.id, { station: val }); await setStationMemory(uid, val); }
  else if (field === "r") { d.reason = REASONS[+val] ?? "อื่นๆ"; await dUpd(d.id, { reason: d.reason }); }
  return advance(d, ev.replyToken, uid);
}

// a scale photo sent while the bot is waiting for a quantity
async function wasteFromImage(ev: any, gid: string) {
  const d = await openDraft(gid, ev.source.userId ?? null, "need_qty"); if (!d) return false;
  const sc = await readScale(ev.message.id).catch(() => null);
  if (!sc) { await replyQ(ev.replyToken, "อ่านตัวเลขบนตาชั่งไม่ได้ ถ่ายใหม่ให้เห็นจอชัดๆ หรือพิมพ์จำนวนแทน"); return true; }
  d.qty = sc.qty; d.unit_in = "kg"; d.photo = sc.photo; await dUpd(d.id, { qty: d.qty, unit_in: "kg", photo: d.photo, status: "open" });
  await advance(d, ev.replyToken, ev.source.userId ?? null); return true;
}

async function handleImage(ev: any) {
  const img = await lineImage(ev.message.id);
  const form = await readForm(img);
  await log({ group_id: ev.source.groupId ?? null, user_id: ev.source.userId ?? null, msg_type: "image", result: form, payload: { message_id: ev.message.id } });
  if (!form.form_id) return null;
  const [kind, key] = form.form_id.toUpperCase().split("-");
  if (kind === "PRP" && ["COLD", "HOT"].includes(key)) return await handlePrep(ev, img, key.toLowerCase());
  if (FORM_MODE !== "bot") { // forms are keyed in on the web; the bot only points there
    const what = kind === "REQ" ? `ใบเบิก ${DEPT[key.toLowerCase()] ?? ""}` : kind === "FRT" ? `ใบนับหน้าบ้าน ${DEPT[key.toLowerCase()] ?? ""}` : "ใบนับ";
    return `📎 เห็น${what}แล้ว กรอกลงระบบที่ 👉 ${APP}`;
  }
  const date = form.date && /^\d{4}-\d{2}-\d{2}$/.test(form.date) ? form.date : today();
  const codes = [...new Set(form.rows.map((r) => r.code).filter(Boolean))] as string[];
  const items: any[] = codes.length ? await sb(`st_balance?select=code,name,unit,qty,open_date&code=in.(${codes.join(",")})`) : [];
  const byCode = new Map(items.map((i) => [i.code, i]));
  const ok = form.rows.filter((r) => r.code && byCode.has(r.code) && r.qty > 0);
  const unknown = form.rows.filter((r) => !r.code || !byCode.has(r.code));

  if (kind === "REQ") {
    const dept = key.toLowerCase();
    if (!DEPT[dept]) return null;
    const [rq] = await sb("st_requests?select=id", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ req_date: date, dept, source: "bot", note: form.by ?? null, requested_by: form.by ?? null }) });
    if (ok.length) await sb("st_request_lines", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(ok.map((r) => ({ request_id: rq.id, item_code: r.code, qty_req: r.qty }))) });
    const lines = ok.map((r) => { const i = byCode.get(r.code!); return `• ${short(i.name)} ${f(r.qty)} ${i.unit}${i.open_date && +i.qty < r.qty ? " ⚠️เหลือ " + f(i.qty) : ""}`; });
    return `📝 ใบเบิก #${rq.id} · ${DEPT[dept]} · ${date}${form.by ? " · " + form.by : ""}\n${lines.join("\n")}` +
      (unknown.length ? `\n\n❓ นอกรายการ/อ่านไม่ได้:\n${unknown.map((u) => `• ${u.name} ${f(u.qty)}`).join("\n")}` : "") +
      `\n\nสโตร์จัดของแล้วกดยืนยันจ่าย 👉 ${APP}`;
  }
  if (kind === "CNT") {
    const loc = key.toLowerCase();
    if (!["store", "bar"].includes(loc)) return null;
    const rows = form.rows.filter((r) => r.code && byCode.has(r.code)).map((r) => ({ count_date: date, location: loc, item_code: r.code, qty: r.qty, source: "bot", by_who: form.by ?? null }));
    if (rows.length) await sb("st_counts", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });
    const diffs = ok.map((r) => ({ r, i: byCode.get(r.code!) })).filter(({ r, i }) => i.open_date && Math.abs(+i.qty - r.qty) > 0.001);
    return `📋 ใบนับ ${LOC[loc]} · ${date} · อ่านได้ ${rows.length} รายการ` +
      (diffs.length ? `\n\nไม่ตรงกับระบบ:\n${diffs.slice(0, 25).map(({ r, i }) => `• ${short(i.name)} นับ ${f(r.qty)} / ระบบ ${f(i.qty)} ${i.unit}`).join("\n")}` : "") +
      (unknown.length ? `\n\n❓ อ่านไม่ได้/นอกรายการ ${unknown.length} บรรทัด` : "");
  }
  if (kind === "FRT") {
    const st = key.toLowerCase();
    if (!["cold", "hot"].includes(st)) return null;
    const fi: any[] = await sb(`st_front_items?select=item_code,count_unit,unit_factor&station=eq.${st}`);
    const fm = new Map(fi.map((x) => [x.item_code, x]));
    const rows = form.rows.filter((r) => r.code && byCode.has(r.code)).map((r) => {
      const u = fm.get(r.code!); let part = r.partial ?? 0;
      if (part && r.partial_is_grams) { const unit = (u?.count_unit ?? byCode.get(r.code!).unit ?? "").toLowerCase(); part = unit === "kg" ? part / 1000 : 0; }
      return { count_date: date, location: "front", station: st, item_code: r.code, qty: r.qty, partial: part || null, source: "bot", by_who: form.by ?? null };
    });
    await sb(`st_counts?location=eq.front&station=eq.${st}&count_date=eq.${date}`, { method: "DELETE" });
    if (rows.length) await sb("st_counts", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });
    const us: any[] = await sb(`st_front_usage?select=name,qty,prev_qty,count_unit,stock_unit,inflow_stock_units,used_stock_units,factor&station=eq.${st}&count_date=eq.${date}`);
    const flags: string[] = [];
    for (const u of us) {
      if (u.prev_qty == null) continue;
      if (u.used_stock_units != null && u.used_stock_units < -0.001) flags.push(`🔺 ${short(u.name)}: เพิ่มขึ้น ${f(-u.used_stock_units)} ${u.stock_unit} ทั้งที่ไม่มีเบิก/รับเข้า`);
      else if (u.factor == null && +u.qty > +u.prev_qty && +u.inflow_stock_units === 0) flags.push(`🔺 ${short(u.name)}: ${f(u.prev_qty)}→${f(u.qty)} ${u.count_unit} ไม่มีเบิกเข้า`);
    }
    return `📋 นับหน้าบ้าน ${DEPT[st]} · ${date} · ${rows.length} รายการ` +
      (flags.length ? `\n\n⚠️ น่าสงสัย:\n${flags.slice(0, 20).join("\n")}` : us.some((u) => u.prev_qty != null) ? "\n\n✅ ไม่พบจุดผิดปกติ" : "\n\n(วันแรก ยังไม่มีเมื่อวานให้เทียบ)") +
      (unknown.length ? `\n\n❓ อ่านไม่ได้/นอกรายการ: ${unknown.map((u) => u.name).slice(0, 10).join(", ")}` : "");
  }
  return null;
}

// ---------- internal text commands
const HELP = `🤖 คำสั่งบอท Shiniji Store
• สต็อก [ชื่อ] หรือ [ชื่อ]เหลือเท่าไหร่ — ยอดสโตร์ + ยอดที่แต่ละครัวนับล่าสุด
• ราคา [ชื่อ] — ราคาซื้อล่าสุด/เฉลี่ย 3 เดือน/ซัพ
• ต้องสั่ง — ของที่ต่ำกว่า Min แยกตามซัพ
• ยอดซื้อ หรือ ยอดซื้อ [ชื่อซัพ] — เดือนนี้เทียบเดือนก่อน
• ส่งไฟล์ PO (PDF) — บอทเก็บไว้เทียบกับใบรับ
• ส่งรูปใบแปรรูป (PRP) — บอทอ่าน yield แล้วพิมพ์ ok ยืนยัน
• ของเสีย: ส่งรูปของบนตาชั่ง แล้วพิมพ์ "เสีย แซลมอน" → แตะสาเหตุ (พิมพ์น้ำหนักเองได้ เช่น เสีย แซลมอน 0.8) · ยกเลิกเสีย
🔗 ${APP}`;

// ---------- STOCK lookup: "สต็อก นม" / "สต็อกนม" / "นมเหลือเท่าไหร่" / 10-digit code; store/bar balance + each kitchen's latest count
const STOCK_RE = /^(?:เช็ค|เช็ก|ดู)?\s*(?:สต๊อก|สต็อก|สต๊อค|สต็อค|สตอก|stock)\s*(.*)$/i;
const ASK_RE = /^(.{1,30}?)\s*(?:เหลือ(?:อยู่)?\s*(?:เท่าไหร่|เท่าไร|เท่าไร่|เท่าไหร|กี่\S*)|เหลือไหม|เหลือมั้ย|หมดยัง|หมดรึยัง|หมดหรือยัง)\s*[?？]*$/;
const dm = (d: string) => { const [, mo, da] = String(d).split("-"); return `${+da}/${+mo}`; };
const stripName = (n: string) => short(n).replace(/^FG\./, "");
type Ans = { text: string; qr?: string[] };
const UTH: Record<string, string> = { kg: "กก.", g: "ก.", bt: "ขวด", pack: "แพ็ค", can: "กระป๋อง", box: "กล่อง", bag: "ถุง", tray: "แผง", pc: "ชิ้น", each: "ชิ้น", gallon: "แกลลอน", keg: "ถัง", sack: "กระสอบ", carton: "ลัง", l: "ลิตร", ml: "มล." };
const uTH = (u: string) => UTH[(u ?? "").toLowerCase()] ?? u ?? "";
// short Thai name; when two names look the same, add the brand/size in brackets so they can be told apart
function labelsOf(its: any[]) {
  const base = its.map((i) => stripName(i.name)); const cnt: Record<string, number> = {}; base.forEach((b) => (cnt[b] = (cnt[b] ?? 0) + 1));
  return its.map((i, k) => { if (cnt[base[k]] < 2) return base[k];
    const ex = [...(i.name ?? "").matchAll(/\(([^)]*)\)/g)].map((m) => m[1]).filter((x) => !/^(kg|g)$/i.test(x));
    return `${base[k]} (${ex.slice(-2).join(" · ") || i.code.slice(-4)})`; });
}
async function stockAnswer(qRaw: string): Promise<Ans> {
  const q = (qRaw ?? "").trim();
  if (!q) return { text: `📦 พิมพ์ สต็อก ตามด้วยชื่อของ เช่น\n• สต็อก นมสด\n• สต็อก แซลมอน\n• โค้กเหลือเท่าไหร่\nหรือพิมพ์ ต้องสั่ง เพื่อดูของที่ต่ำกว่า Min`, qr: ["ต้องสั่ง", "สต็อก แซลมอน", "สต็อก นมสด"] };
  let items: any[] = [];
  if (/^\d{10}$/.test(q)) items = await sb(`st_items?select=code,name,unit,location,auto_to&code=eq.${q}`);
  else for (const s of [...new Set([q, q.replace(/\s+/g, "")])]) {
    items = await sb(`st_items?select=code,name,unit,location,auto_to&active=is.true&name=ilike.*${encodeURIComponent(s)}*&limit=80`);
    if (items.length) break;
  }
  if (!items.length) items = await rpc("st_find_item", { p_q: q, p_station: null }).catch(() => []);
  if (!items.length) return { text: `ไม่เจอ "${q}" ในระบบ ลองพิมพ์ชื่อให้สั้นลง หรือใช้ชื่อตามใบรับของ` };
  const ql = q.toLowerCase().replace(/\s+/g, "");
  const ascii = /^[a-z0-9 ]+$/i.test(q);
  const score = (it: any) => {
    const n = stripName(it.name).toLowerCase().replace(/\s+/g, ""), full = (it.name ?? "").toLowerCase();
    const tier = n.startsWith(ql) || n.replace(/^(เนื้อปลา|ปลา|เนื้อ)/, "").startsWith(ql) ? 0 : ascii && new RegExp(`(^|[^a-z])${ql.replace(/[^a-z0-9]/g, "")}`).test(full) ? 1 : 2;
    return tier * 1000 + (it.location === "none" && !it.auto_to ? 300 : 0) + n.length;
  };
  items.sort((a, b) => score(a) - score(b));
  const total = items.length, top = items.slice(0, 6), codes = top.map((i) => i.code).join(",");
  const [bal, fr]: any[][] = await Promise.all([
    sb(`st_balance?select=code,qty,unit,location,open_date,par_min&code=in.(${codes})`),
    sb(`st_front_stock?select=station,item_code,est_qty,count_date,count_qty,count_unit,factor,inflow&item_code=in.(${codes})`)]);
  const labels = labelsOf(top);
  const lines = top.map((it, k) => {
    const parts: string[] = [];
    const b = bal.find((x) => x.code === it.code);
    if (b && ["store", "bar"].includes(b.location) && !(it.auto_to && !+b.qty))
      parts.push(`${LOC[b.location]}: ${b.open_date ? `${f(b.qty)} ${uTH(b.unit)}` : "ยังไม่ได้ตั้งยอด"}${b.open_date && b.par_min != null && +b.qty <= +b.par_min ? ` ⚠️ต่ำกว่า Min ${f(b.par_min)}` : ""}`);
    for (const x of fr.filter((y) => y.item_code === it.code)) {
      if (!x.count_date) { parts.push(`${DEPT[x.station] ?? x.station}: ยังไม่เคยนับ`); continue; }
      const cnt = x.count_unit && +x.factor !== 1 ? `${f(x.count_qty)} ${x.count_unit}` : `${f(x.count_qty)} ${uTH(it.unit)}`;
      parts.push(`${DEPT[x.station] ?? x.station}: ≈ ${f(x.est_qty ?? 0)} ${uTH(it.unit)} (นับ ${dm(x.count_date)} = ${cnt}${+x.inflow ? ` + เข้ามาหลังนับ ${f(x.inflow)}` : ""})`);
    }
    return `• ${labels[k]}\n  ${parts.length ? parts.join("\n  ") : "ไม่มียอดในระบบ"}`;
  });
  return { text: `📦 ${q}${total > 6 ? ` · เจอ ${total} รายการ แสดง 6 ตัวที่ตรงสุด` : ""}\n${lines.join("\n")}` };
}

async function handleText(t: string): Promise<string | Ans | null> {
  const m = t.trim().replace(/\s+/g, " ");
  if (/^(เมนู|help|\/help|คำสั่ง|บอท)$/i.test(m)) return HELP;
  let a: RegExpMatchArray | null;
  if ((a = m.match(STOCK_RE))) return await stockAnswer(a[1]);
  if ((a = m.match(ASK_RE)) && !/^(ราคา|ยอดซื้อ)/.test(m)) return await stockAnswer(a[1]);
  if ((a = m.match(/^(ราคา|price) (.+)$/i))) {
    const rows: any[] = await rpc("st_bot_price", { q: a[2] });
    if (!rows.length) return "ไม่พบราคา " + a[2];
    return `💰 ราคา ${a[2]} (ไม่รวม VAT)\n` + rows.map((r) => {
      const ch = r.avg90 ? ((r.last_price - r.avg90) / r.avg90) * 100 : 0;
      return `• ${short(r.name)}\n  ล่าสุด ฿${f(r.last_price)}/${r.unit} (${(r.last_date ?? "").slice(5)} ${vshort(r.last_vendor)})` +
        (r.avg90 ? `\n  เฉลี่ย 3 ด. ฿${f(r.avg90)} · ต่ำสุด ${f(r.min90)} · สูงสุด ${f(r.max90)}${Math.abs(ch) >= 3 ? ` · ${ch > 0 ? "🔺" : "🔻"}${Math.abs(ch).toFixed(0)}%` : ""}` : "") +
        (r.vendors && r.vendors.length > 1 ? `\n  ซัพ: ${r.vendors.map(vshort).join(", ")}` : "");
    }).join("\n");
  }
  if (/^(ต้องสั่ง|สั่งอะไร|ของใกล้หมด|ต่ำกว่า ?par|ต่ำกว่า ?min)/i.test(m)) {
    // same source as the daily reminder: store/bar balance, kitchen-held items by their latest count; only what is below Min
    const rows: any[] = (await rpc("st_par_alerts", {})).filter((r: any) => r.red);
    if (!rows.length) return "✅ ไม่มีของต่ำกว่า Min";
    const g: Record<string, any[]> = {}; rows.forEach((r) => (g[r.vendor] ??= []).push(r));
    let n = 0; const out: string[] = [];
    for (const [v, a] of Object.entries(g).sort((x, y) => y[1].length - x[1].length)) {
      if (n >= 25) break; out.push(`\n【${vshort(v)}】`);
      for (const r of a) { if (n++ >= 25) break; out.push(`• ${short(r.name)}${r.location === "front" ? ` [${DEPT[r.station] ?? r.station}]` : r.location === "bar" ? " [บาร์]" : ""} เหลือ ${f(r.qty)} → สั่ง ${f(Math.max(+r.order, 0))} ${uTH(r.unit)}`); }
    }
    return `🛒 ต่ำกว่า Min ${rows.length} รายการ` + out.join("\n") + (rows.length > 25 ? `\n\n…อีก ${rows.length - 25} รายการ ดูในเว็บ ${APP}` : "");
  }
  if ((a = m.match(/^ยอดซื้อ ?(.*)$/))) {
    const q = a[1]?.trim() || null;
    const r: any = await rpc("st_bot_purchase", { q });
    const ch = r.last_month ? ((r.this_month - r.last_month) / r.last_month) * 100 : 0;
    return `🧾 ยอดซื้อ${q ? " " + q : ""} (ไม่รวม VAT)\n• เดือนนี้ ฿${f(Math.round(r.this_month))}\n• เดือนก่อน ฿${f(Math.round(r.last_month))}${r.last_month ? ` (${ch >= 0 ? "+" : ""}${ch.toFixed(0)}%)` : ""}\n(ใบรับล่าสุดในระบบ: ${r.last_gr ?? "-"})` +
      (r.top?.length ? "\n\nรายซัพ 2 เดือนล่าสุด:\n" + r.top.map((t: any) => `• ${vshort(t.vendor)} ฿${f(t.amt)}`).join("\n") : "");
  }
  if (m === "/id") return null; // handled by caller
  return null;
}

async function loadSecrets() {
  const rows: { name: string; value: string }[] = await sb("st_secrets?select=name,value");
  const m = Object.fromEntries(rows.map((r) => [r.name, r.value]));
  LINE_TOKEN = m.LINE_CHANNEL_ACCESS_TOKEN ?? ""; LINE_SECRET = m.LINE_CHANNEL_SECRET ?? ""; GEMINI = m.GEMINI_API_KEY ?? ""; MODEL = m.GEMINI_MODEL || "gemini-3.5-flash"; FORM_MODE = m.FORM_MODE || "manual"; CRON = m.CRON_KEY ?? "";
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  await loadSecrets();
  const body = await req.text();
  // admin test hook (cron key): {"mode":"stock","q":"นม"} → the reply text the bot would send
  const ck = req.headers.get("x-cron-key");
  if (ck && CRON && ck === CRON) {
    const b = JSON.parse(body || "{}");
    if (b.mode === "stock") return new Response(JSON.stringify(await stockAnswer(b.q ?? "")), { headers: { "Content-Type": "application/json" } });
    if (b.mode === "text") return new Response(JSON.stringify(await handleText(b.q ?? "")), { headers: { "Content-Type": "application/json" } });
    return new Response("mode?", { status: 400 });
  }
  if (!(await verify(body, req.headers.get("x-line-signature")))) return new Response("bad signature", { status: 401 });
  const { events = [] } = JSON.parse(body);
  const work = (async () => {
    for (const ev of events) {
      let gid: string | undefined, role = "";
      try {
        gid = ev.source?.groupId ?? ev.source?.roomId;
        if (ev.type === "join" && gid) { await groupInfo(gid); continue; } // stay silent; admin sets role on the web
        if (ev.type === "leave" && gid) { await sb(`st_groups?group_id=eq.${encodeURIComponent(gid)}`, { method: "PATCH", body: JSON.stringify({ left_at: new Date().toISOString() }) }); continue; }
        if (ev.type === "postback" && gid) { const g0 = await groupInfo(gid); if (g0.role === "internal" || g0.role === "summary") await handlePostback(ev, gid); continue; }
        if (ev.type !== "message") continue;
        if (!gid) { if (ev.message.type === "text") await reply(ev.replyToken, "บอทนี้ใช้งานในกลุ่ม LINE ของร้านเท่านั้นครับ"); continue; }
        const g = await groupInfo(gid); role = g.role;
        if (ev.message.type === "text" && ev.message.text.trim() === "/id") { await reply(ev.replyToken, `group: ${gid}\nสถานะ: ${g.role}`); continue; }
        if (g.role === "supplier") {
          await sb("st_line_msgs", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ group_id: gid, user_id: ev.source.userId ?? null, msg_type: ev.message.type, text: ev.message.text ?? ev.message.fileName ?? null, message_id: ev.message.id }) });
          if (isPdf(ev.message)) await handlePO(ev, gid).catch((e) => log({ msg_type: "error", payload: ev, result: { error: String(e) } }));
          continue; // silent capture
        }
        if (g.role !== "internal" && g.role !== "summary") continue; // unset/off: silent
        if (isPdf(ev.message)) {
          const out = await handlePO(ev, gid);
          if (out) await reply(ev.replyToken, out);
        } else if (ev.message.type === "image") {
          await log({ group_id: gid, user_id: ev.source.userId ?? null, msg_type: "image", payload: { message_id: ev.message.id, pre: true } });
          if (await wasteFromImage(ev, gid)) continue;
          const out = await handleImage(ev);
          if (out) await reply(ev.replyToken, out);
        } else if (ev.message.type === "text") {
          const mt = ev.message.text.trim().replace(/\s+/g, " ");
          const pt = await handlePrepText(gid, mt);
          if (pt) { await reply(ev.replyToken, pt); continue; }
          if (await handleWaste(ev, gid, mt, ev.replyToken)) continue;
          const out = await handleText(ev.message.text);
          if (out) {
            const a: Ans = typeof out === "string" ? { text: out } : out;
            await replyM(ev.replyToken, gid, a);
            await log({ group_id: gid, user_id: ev.source.userId ?? null, msg_type: "cmd", payload: { text: mt }, result: { reply: a.text.slice(0, 300) } });
          }
        }
      } catch (e) {
        await log({ group_id: gid ?? null, msg_type: "error", payload: ev, result: { error: String(e) } });
        // internal groups: tell the sender instead of going silent
        if (gid && ev.replyToken && (role === "internal" || role === "summary") && ev.type === "message") {
          const t = ev.message?.type, txt = (ev.message?.text ?? "").trim();
          const isCmd = t === "text" && (STOCK_RE.test(txt) || ASK_RE.test(txt) || /^(ราคา|price|ต้องสั่ง|ยอดซื้อ|เสีย|ของเสีย|ทิ้ง|ok|โอเค)/i.test(txt));
          if (e instanceof AIBusy) await replyOrPush(ev.replyToken, gid, "⏳ ตอนนี้ระบบอ่านรูป/ไฟล์ (AI) คิวเต็ม อ่านไม่ทัน\nถ้าเป็นใบฟอร์ม รูปตาชั่ง หรือไฟล์ PO รบกวนส่งใหม่อีกครั้งใน 1–2 นาทีครับ");
          else if (t === "image" || isPdf(ev.message) || isCmd) await replyOrPush(ev.replyToken, gid, "⚠️ บอทขัดข้องชั่วคราว รบกวนส่งใหม่อีกครั้งครับ");
        }
      }
    }
  })();
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(work);
  return new Response("ok");
});
