// Shiniji Store LINE bot — group roles, internal commands, form reading (Gemini), silent capture in supplier groups, PO PDF capture, prep/yield sheets, waste
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

let LINE_TOKEN = "", LINE_SECRET = "", GEMINI = "", MODEL = "gemini-3.5-flash", FORM_MODE = "manual";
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
async function lineImage(id: string): Promise<{ b64: string; mime: string }> {
  const r = await fetch(`https://api-data.line.me/v2/bot/message/${id}/content`, { headers: { Authorization: `Bearer ${LINE_TOKEN}` } });
  const buf = new Uint8Array(await r.arrayBuffer());
  let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { b64: btoa(s), mime: r.headers.get("content-type") ?? "image/jpeg" };
}

// Gemini with model fallback (models get retired / overloaded)
async function gfetch(init: RequestInit) {
  let r: Response | null = null;
  for (const m of [...new Set([MODEL, "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"])]) {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${GEMINI}`, init);
    if (![404, 429, 500, 503].includes(r.status)) return r;
  }
  return r!;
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
async function handlePO(ev: any, gid: string) {
  const file = await lineImage(ev.message.id);
  const r = await gfetch({
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: PO_PROMPT }, { inline_data: { mime_type: "application/pdf", data: file.b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }),
  });
  const j = await r.json(); const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!t) throw new Error("Gemini PO: " + JSON.stringify(j).slice(0, 300));
  const res = JSON.parse(t);
  await log({ group_id: gid, user_id: ev.source.userId ?? null, msg_type: "po", result: res });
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
async function scaleFromLastPhoto(gid: string, uid: string | null) {
  const rows: any[] = await sb(`st_bot_log?select=payload,at&msg_type=eq.image&group_id=eq.${encodeURIComponent(gid)}${uid ? `&user_id=eq.${encodeURIComponent(uid)}` : ""}&at=gt.${new Date(Date.now() - 15 * 60e3).toISOString()}&order=at.desc&limit=1`);
  const mid = rows[0]?.payload?.message_id; if (!mid) return null;
  const img = await lineImage(mid);
  const r = await gfetch({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts: [{ text: SCALE_PROMPT }, { inline_data: { mime_type: img.mime, data: img.b64 } }] }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }) });
  const j = await r.json(); const t = j?.candidates?.[0]?.content?.parts?.[0]?.text; if (!t) return null;
  let x = JSON.parse(t); if (Array.isArray(x)) x = x[0];
  if (!x?.weight) return null;
  return { qty: x.unit === "g" ? x.weight / 1000 : x.weight, unit: "kg", photo: mid };
}
async function handleWaste(ev: any, gid: string, m: string): Promise<string | null> {
  if (/^ยกเลิกเสีย$/.test(m)) {
    const last: any[] = await sb(`st_waste?select=id,item_code,qty&group_id=eq.${encodeURIComponent(gid)}&status=eq.saved&created_at=gt.${new Date(Date.now() - 12 * 3600e3).toISOString()}&order=id.desc&limit=1`);
    if (!last.length) return "ไม่มีรายการของเสียให้ยกเลิก";
    await rpc("st_waste_cancel_svc", { p_id: last[0].id });
    return "↩️ ยกเลิกของเสียรายการล่าสุดแล้ว สต๊อกคืนให้แล้ว";
  }
  const a = m.match(/^(เสีย|ของเสีย|ทิ้ง)\s+(.+)$/); if (!a) return null;
  let toks = a[2].split(" "); let station: string | null = null;
  toks = toks.filter((t) => { if (!station && ST_WORD[t]) { station = ST_WORD[t]; return false; } return true; });
  const ni = toks.findIndex((t) => /^\d+(\.\d+)?$/.test(t));
  const nameQ = (ni >= 0 ? toks.slice(0, ni) : toks.slice(0, 1)).join(" ");
  let qty: number | null = ni >= 0 ? +toks[ni] : null; let unitIn: string | null = null; let rest = ni >= 0 ? toks.slice(ni + 1) : toks.slice(1);
  if (rest.length && /^(kg|กก|กิโล|โล|g|กรัม|ลูก|ชิ้น|แพ็ค|แพค|pack|ขวด|bt|ตัว|ที่|ถุง|กล่อง|แผ่น|ขา|หัว)$/i.test(rest[0])) { unitIn = rest[0]; rest = rest.slice(1); }
  const reason = rest.join(" ");
  if (!nameQ) return "พิมพ์แบบนี้: เสีย แซลมอน 0.8 ช้ำ";
  const cands: any[] = await rpc("st_find_item", { p_q: nameQ, p_station: station });
  if (!cands.length) return `ไม่เจอ "${nameQ}" ในระบบ ลองพิมพ์ชื่อให้ยาวขึ้น`;
  const it = cands[0];
  let photo: string | null = null;
  if (qty == null) { const sc = await scaleFromLastPhoto(gid, ev.source.userId ?? null).catch(() => null); if (sc) { qty = sc.qty; unitIn = "kg"; photo = sc.photo; } }
  if (qty == null || qty <= 0) return `ใส่จำนวนด้วยครับ เช่น "เสีย ${short(it.name)} 0.8 ช้ำ" หรือส่งรูปตาชั่งก่อนแล้วพิมพ์ "เสีย ${short(it.name)} ช้ำ"`;
  if (!station) station = it.stations.length ? (["cold", "hot", "bar"].find((s) => it.stations.includes(s)) ?? it.stations[0]) : "store";
  // convert input unit → stock unit
  let factor = 1; const iu = (it.unit ?? "").toLowerCase(); const u = (unitIn ?? "").toLowerCase();
  if (u && !["kg", "กก", "กิโล", "โล"].includes(u) || iu !== "kg") {
    const cu = it.count_units?.[station!]; const ru = it.req_units?.[station!];
    if (u && cu && cu.u === unitIn && cu.f) factor = +cu.f;
    else if (u && ru && ru.u === unitIn) factor = +ru.f;
    else if ((u === "g" || u === "กรัม") && iu === "kg") factor = 0.001;
  }
  const res: any = await rpc("st_waste_add", { p_date: today(), p_station: station, p_code: it.code, p_qty: +(qty * factor).toFixed(4), p_qty_input: qty, p_unit_input: unitIn, p_reason: reason, p_line_user: ev.source.userId ?? null, p_by: null, p_photo: photo, p_group: gid, p_source: "bot" });
  return `🗑 บันทึกของเสีย ${ST_NAME[station!]}: ${short(it.name)} ${f(qty)} ${unitIn ?? it.unit}${factor !== 1 ? ` (= ${f(qty * factor)} ${it.unit})` : ""}${res.cost ? ` ≈ ฿${f(Math.round(res.cost))}` : ""}${reason ? `\nสาเหตุ: ${reason}` : ""}${photo ? "\n(อ่านน้ำหนักจากรูปตาชั่ง)" : ""}\nผิด พิมพ์ "ยกเลิกเสีย"`;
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
• สต๊อก [ชื่อ] — ยอดคงเหลือ
• ราคา [ชื่อ] — ราคาซื้อล่าสุด/เฉลี่ย 3 เดือน/ซัพ
• ต้องสั่ง — ของที่ต่ำกว่า Min แยกตามซัพ
• ยอดซื้อ หรือ ยอดซื้อ [ชื่อซัพ] — เดือนนี้เทียบเดือนก่อน
• ส่งไฟล์ PO (PDF) — บอทเก็บไว้เทียบกับใบรับ
• ส่งรูปใบแปรรูป (PRP) — บอทอ่าน yield แล้วพิมพ์ ok ยืนยัน
• เสีย [ของ] [จำนวน] [สาเหตุ] — บันทึกของเสีย เช่น เสีย แซลมอน 0.8 ช้ำ (ส่งรูปตาชั่งก่อนได้) · ยกเลิกเสีย
🔗 ${APP}`;

async function handleText(t: string): Promise<string | null> {
  const m = t.trim().replace(/\s+/g, " ");
  if (/^(เมนู|help|\/help|คำสั่ง|บอท)$/i.test(m)) return HELP;
  let a: RegExpMatchArray | null;
  if ((a = m.match(/^(สต๊อก|สต็อก|สต๊อค|stock) (.+)$/i))) {
    const rows: any[] = await sb(`st_balance?select=name,unit,qty,location,open_date,par_min&name=ilike.*${encodeURIComponent(a[2])}*&limit=8`);
    return rows.length ? `📦 ${a[2]}\n` + rows.map((r) => `• ${short(r.name)}\n  ${r.location === "front" ? "รับตรงหน้าบ้าน" : r.open_date ? f(r.qty) + " " + r.unit : "?"} (${LOC[r.location]})${r.par_min != null && +r.qty <= +r.par_min ? " ⚠️ต่ำกว่า Min " + f(r.par_min) : ""}`).join("\n") : "ไม่พบ " + a[2];
  }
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
    const rows: any[] = await rpc("st_bot_order", {});
    if (!rows.length) return "✅ ไม่มีของต่ำกว่า Min";
    const g: Record<string, any[]> = {}; rows.forEach((r) => (g[r.vendor] ??= []).push(r));
    let n = 0; const out: string[] = [];
    for (const [v, a] of Object.entries(g)) { if (n >= 45) break; out.push(`\n【${vshort(v)}】`); for (const r of a) { if (n++ >= 45) break; out.push(`• ${short(r.name)} เหลือ ${f(r.qty)} → สั่ง ${f(Math.max(r.order, 0))} ${r.unit}`); } }
    return `🛒 ต่ำกว่า Min ${rows.length} รายการ` + out.join("\n") + (rows.length > 45 ? `\n\n…ดูทั้งหมดในเว็บ (สต๊อก → เฉพาะต่ำกว่า Par)\n${APP}` : "");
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
  LINE_TOKEN = m.LINE_CHANNEL_ACCESS_TOKEN ?? ""; LINE_SECRET = m.LINE_CHANNEL_SECRET ?? ""; GEMINI = m.GEMINI_API_KEY ?? ""; MODEL = m.GEMINI_MODEL || "gemini-3.5-flash"; FORM_MODE = m.FORM_MODE || "manual";
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("ok");
  await loadSecrets();
  const body = await req.text();
  if (!(await verify(body, req.headers.get("x-line-signature")))) return new Response("bad signature", { status: 401 });
  const { events = [] } = JSON.parse(body);
  const work = (async () => {
    for (const ev of events) {
      try {
        const gid: string | undefined = ev.source?.groupId ?? ev.source?.roomId;
        if (ev.type === "join" && gid) { await groupInfo(gid); continue; } // stay silent; admin sets role on the web
        if (ev.type === "leave" && gid) { await sb(`st_groups?group_id=eq.${encodeURIComponent(gid)}`, { method: "PATCH", body: JSON.stringify({ left_at: new Date().toISOString() }) }); continue; }
        if (ev.type !== "message") continue;
        if (!gid) { if (ev.message.type === "text") await reply(ev.replyToken, "บอทนี้ใช้งานในกลุ่ม LINE ของร้านเท่านั้นครับ"); continue; }
        const g = await groupInfo(gid);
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
          const out = await handleImage(ev);
          if (out) await reply(ev.replyToken, out);
        } else if (ev.message.type === "text") {
          const mt = ev.message.text.trim().replace(/\s+/g, " ");
          const out = (await handlePrepText(gid, mt)) ?? (await handleWaste(ev, gid, mt)) ?? (await handleText(ev.message.text));
          if (out) await reply(ev.replyToken, out);
        }
      } catch (e) {
        await log({ msg_type: "error", payload: ev, result: { error: String(e) } });
      }
    }
  })();
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(work);
  return new Response("ok");
});
