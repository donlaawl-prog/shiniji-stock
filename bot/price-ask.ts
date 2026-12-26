// Weekly supplier price check: "ask" pushes item list + last prices to supplier groups; "summary" reads replies with Gemini and posts a comparison to summary groups; "par" daily order reminder; "weekly" purchasing report; "countalert" odd-count alert after a count sheet is saved; "say" one message to one known group
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP = "https://donlaawl-prog.github.io/shiniji-stock/";
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, apikey, authorization, x-cron-key", "Access-Control-Allow-Methods": "POST, OPTIONS" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...cors, "Content-Type": "application/json" } });
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  const t = await r.text(); if (!r.ok) throw new Error(`${r.status} ${t}`); return t ? JSON.parse(t) : null;
}
const rpc = (fn: string, body: unknown) => sb(`rpc/${fn}`, { method: "POST", body: JSON.stringify(body) });
const f = (n: number) => Number(n).toLocaleString("th-TH", { maximumFractionDigits: 2 });
const short = (s: string) => (s ?? "").replace(/^\[\d+\]\s*/, "").replace(/\s*\(.*$/, "");
const vshort = (s: string) => (s ?? "-").replace(/บริษัท|จำกัด|\(มหาชน\)|ห้างหุ้นส่วน/g, "").trim();
let S: Record<string, string> = {};

async function push(to: string, text: string | string[]) {
  const msgs = (Array.isArray(text) ? text : [text]).slice(0, 5).map((t) => ({ type: "text", text: t.slice(0, 4900) }));
  const r = await fetch("https://api.line.me/v2/bot/message/push", { method: "POST", headers: { Authorization: `Bearer ${S.LINE_CHANNEL_ACCESS_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ to, messages: msgs }) });
  if (!r.ok) throw new Error("LINE push " + r.status + " " + (await r.text()));
}

// one message to one known group (st_groups, still joined) — used when Don asks Claude to send an order message
async function say(groupId: string, text: string) {
  if (!groupId || !text?.trim()) throw new Error("say: group_id and text required");
  const gs: any[] = await sb(`st_groups?select=group_id,name,role&group_id=eq.${encodeURIComponent(groupId)}&left_at=is.null`);
  if (!gs.length) throw new Error("say: unknown or left group");
  await push(groupId, text.trim());
  return { sent: true, group: gs[0].name, chars: text.trim().length };
}

async function ask(groupId?: string) {
  const gs: any[] = await sb(`st_groups?select=*&role=eq.supplier&left_at=is.null${groupId ? `&group_id=eq.${encodeURIComponent(groupId)}` : "&ask_prices=eq.true"}`);
  const out: any[] = [];
  for (const g of gs) {
    if (!g.supplier) { out.push({ group: g.name, skipped: "ยังไม่ได้ใส่ชื่อซัพ" }); continue; }
    const all: any[] = await rpc("st_supplier_items", { p_supplier: g.supplier });
    // keep it short: only what we bought in the last 30 days, the 10 biggest by spend
    const d30 = new Date(Date.now() + 7 * 3600e3 - 30 * 864e5).toISOString().slice(0, 10);
    const mv: any[] = await sb(`st_moves?select=item_code,qty,unit_price,amount&kind=eq.gr&doc_date=gte.${d30}&vendor=ilike.*${encodeURIComponent(g.supplier)}*`);
    const spend: Record<string, number> = {};
    for (const m of mv) spend[m.item_code] = (spend[m.item_code] ?? 0) + Math.abs(+(m.amount ?? 0) || (+m.qty || 0) * (+m.unit_price || 0));
    const items = all.filter((i) => spend[i.code] > 0).sort((a, b) => spend[b.code] - spend[a.code]).slice(0, 10);
    if (!items.length) { out.push({ group: g.name, skipped: "ไม่มีของที่ซื้อใน 30 วัน" }); continue; }
    const list = items.map((i, k) => `${k + 1}. ${short(i.name)} ฿${f(i.price)}/${i.unit}`).join("\n");
    const text = `สวัสดีครับ ร้านชินิจิขอเช็คราคาสัปดาห์นี้ครับ 🙏 (ไม่รวม VAT)\n${list}\n\nตัวไหนราคาเปลี่ยน แจ้ง "เลขข้อ + ราคาใหม่" · ถ้าเท่าเดิมทั้งหมด พิมพ์ "เท่าเดิม" ได้เลยครับ`;
    await push(g.group_id, text);
    await sb("st_price_asks", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ group_id: g.group_id, supplier: g.supplier, items }) });
    out.push({ group: g.name, asked: items.length, of: all.length });
  }
  return out;
}

const QPROMPT = (items: any[], msgs: string) => `A restaurant sent its supplier this numbered price list (Thai, prices excl. VAT):
${items.map((i, k) => `${k + 1}. [${i.code}] ${i.name} — ${i.price}/${i.unit}`).join("\n")}
Supplier replies (chat messages, Thai):
${msgs}
Extract price updates. If the supplier says all prices are unchanged ("เท่าเดิม", "ราคาเดิม", "ไม่มีปรับ"), return all_same=true.
Return JSON {"all_same":boolean,"answered":boolean,"quotes":[{"no":int|null,"code":string|null,"name":string,"new_price":number,"unit":string|null,"same":boolean}]}. Match each quote to the numbered list when possible (no/code). answered=false if the replies contain no price information at all.`;

async function gemini(prompt: string, images: { b64: string; mime: string }[] = []) {
  const parts: any[] = [{ text: prompt }, ...images.map((i) => ({ inline_data: { mime_type: i.mime, data: i.b64 } }))];
  let r: Response | null = null;
  for (const m of [...new Set([S.GEMINI_MODEL || "gemini-3.5-flash", "gemini-3.5-flash", "gemini-flash-latest", "gemini-3.5-flash-lite"])]) {
    r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${S.GEMINI_API_KEY}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: "application/json", temperature: 0 } }) });
    if (![404, 429, 500, 503].includes(r.status)) break;
  }
  const j = await r!.json(); const t = j?.candidates?.[0]?.content?.parts?.[0]?.text; if (!t) throw new Error("Gemini " + JSON.stringify(j).slice(0, 200)); return JSON.parse(t);
}
async function lineImage(id: string) {
  const r = await fetch(`https://api-data.line.me/v2/bot/message/${id}/content`, { headers: { Authorization: `Bearer ${S.LINE_CHANNEL_ACCESS_TOKEN}` } });
  if (!r.ok) return null;
  const buf = new Uint8Array(await r.arrayBuffer()); let s = ""; for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { b64: btoa(s), mime: r.headers.get("content-type") ?? "image/jpeg" };
}

async function summary(sendTo?: string) {
  const asks: any[] = await sb(`st_price_asks?select=*&summarized=eq.false&at=gt.${new Date(Date.now() - 6 * 864e5).toISOString()}&order=at`);
  const blocks: string[] = []; const pending: string[] = [];
  for (const a of asks) {
    const msgs: any[] = await sb(`st_line_msgs?select=msg_type,text,message_id,at&group_id=eq.${encodeURIComponent(a.group_id)}&at=gt.${a.at}&order=at`);
    if (!msgs.length) { pending.push(vshort(a.supplier)); continue; }
    const imgs = []; for (const m of msgs.filter((m) => m.msg_type === "image").slice(0, 3)) { const i = await lineImage(m.message_id); if (i) imgs.push(i); }
    const res = await gemini(QPROMPT(a.items, msgs.filter((m) => m.text).map((m) => m.text).join("\n") || "(ส่งเป็นรูป)"), imgs);
    if (!res.answered && !res.all_same) { pending.push(vshort(a.supplier)); continue; }
    const rows: any[] = [];
    for (const q of res.quotes ?? []) {
      const it = (q.no && a.items[q.no - 1]) || a.items.find((i: any) => i.code === q.code) || a.items.find((i: any) => short(i.name).includes(short(q.name)));
      rows.push({ ask_id: a.id, group_id: a.group_id, supplier: a.supplier, item_code: it?.code ?? null, item_name: it?.name ?? q.name, old_price: it?.price ?? null, new_price: q.new_price, unit: q.unit ?? it?.unit ?? null, raw: JSON.stringify(q), same: !!q.same || (it && Math.abs(it.price - q.new_price) < 0.01) });
    }
    if (rows.length) await sb("st_price_quotes", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });
    await sb(`st_price_asks?id=eq.${a.id}`, { method: "PATCH", body: JSON.stringify({ summarized: true, status: res.all_same ? "same" : "answered" }) });
    const ch = rows.filter((r) => !r.same && r.old_price);
    if (res.all_same || !ch.length) blocks.push(`【${vshort(a.supplier)}】 ราคาเท่าเดิม ✅`);
    else blocks.push(`【${vshort(a.supplier)}】\n` + ch.map((r) => { const p = ((r.new_price - r.old_price) / r.old_price) * 100; return `• ${short(r.item_name)} ${f(r.old_price)} → ${f(r.new_price)} (${p > 0 ? "🔺+" : "🔻"}${p.toFixed(1)}%)`; }).join("\n"));
  }
  if (!asks.length) return { note: "ไม่มีรอบถามราคาที่รอสรุป" };
  const text = `📊 สรุปราคาซัพสัปดาห์นี้\n\n${blocks.join("\n\n") || "-"}${pending.length ? `\n\n⏳ ยังไม่ตอบ: ${pending.join(", ")}` : ""}\n\n🔗 ${APP}`;
  const targets: string[] = sendTo ? [sendTo] : (await sb(`st_groups?select=group_id&role=eq.summary&left_at=is.null`)).map((g: any) => g.group_id);
  for (const t of targets) await push(t, text);
  return { sent_to: targets.length, suppliers: asks.length, pending: pending.length };
}

// Daily par alert: items below Min (🔴) or within Min+20% (🟡), grouped by last GR supplier, following each supplier's order days (st_order_sched)
const DOW = ["อา.", "จ.", "อ.", "พ.", "พฤ.", "ศ.", "ส."];
async function par(sendTo?: string, dowOverride?: number) {
  const rows: any[] = await rpc("st_par_alerts", {});
  const sched: any[] = await sb("st_order_sched?select=*");
  const def = sched.find((x) => x.keyword === "*") ?? { mode: "daily", dows: [] };
  const named = sched.filter((x) => x.keyword !== "*").sort((a, b) => b.keyword.length - a.keyword.length);
  const schedOf = (v: string) => named.find((x) => (v ?? "").includes(x.keyword)) ?? def;
  const targets: string[] = sendTo === "none" ? [] : sendTo ? [sendTo] : (await sb(`st_groups?select=group_id&par_alert=eq.true&role=in.(internal,summary)&left_at=is.null`)).map((g: any) => g.group_id);
  const d = new Date(Date.now() + 7 * 3600e3); const dow = dowOverride ?? d.getUTCDay();
  const today: Record<string, any[]> = {}, urgent: Record<string, any[]> = {};
  for (const r of rows) {
    const sc = schedOf(r.vendor);
    const urg = r.red && r.qty < r.min * 0.5;
    if (sc.mode === "daily" || (sc.mode === "days" && sc.dows.includes(dow)) || (sc.mode === "when_low" && r.red)) (today[r.vendor] ??= []).push(r);
    else if (sc.mode === "days" && urg) (urgent[r.vendor] ??= []).push(r);
  }
  // "when_low" suppliers (e.g. โครงการหลวง): once any item is below Min, order the whole set together → add their other par items up to Max
  for (const v of Object.keys(today).filter((v) => schedOf(v).mode === "when_low")) {
    const all: any[] = await sb(`st_balance?select=code,name,unit,location,qty,par_min,par_max&last_vendor=eq.${encodeURIComponent(v)}&par_min=gt.0&location=in.(store,bar)`);
    for (const b of all) {
      if (today[v].some((r) => r.code === b.code)) continue;
      const q = Number(b.qty ?? 0), mx = Number(b.par_max ?? b.par_min);
      if (q >= mx) continue;
      today[v].push({ code: b.code, name: b.name, unit: b.unit, location: b.location, vendor: v, qty: q, min: Number(b.par_min), max: mx, order: Math.round((mx - q) * 10) / 10, red: false, extra: true });
    }
  }
  const nToday = Object.values(today).flat().length, nUrg = Object.values(urgent).flat().length;
  const bo: any[] = await rpc("st_backorders", {}).catch(() => []);
  const ex: any[] = await rpc("st_expiry_alerts", { p_days: 2 }).catch(() => []);
  const must = (r: any) => r.red || r.extra;
  const redToday = Object.values(today).flat().filter(must).length, redUrg = Object.values(urgent).flat().filter((r) => r.red).length;
  if (!redToday && !redUrg && !bo.length && !ex.length) return { note: "วันนี้ไม่มีของต้องสั่ง (มีแค่ใกล้ Min)", sent_to: 0, yellow: nToday };
  const ST: Record<string, string> = { service: "บริการ", hot: "ครัวร้อน", cold: "ครัวเย็น", bar: "บาร์" };
  const loc = (l: string, st?: string) => (l === "bar" ? " [บาร์]" : l === "front" ? ` [${ST[st ?? ""] ?? st ?? ""}]` : "");
  const qty = (r: any) => f(/^(kg|g|l|ml|กก|กรัม|ลิตร)/i.test(r.unit ?? "") ? r.order : Math.ceil(r.order));
  const UTH: Record<string, string> = { kg: "กก.", bt: "ขวด", pack: "แพ็ค", can: "กระป๋อง", box: "กล่อง", bag: "ถุง", tray: "แผง", pc: "ชิ้น", each: "ชิ้น", gallon: "แกลลอน", keg: "ถัง", sack: "กระสอบ", carton: "ลัง", pail: "ถัง" };
  const uTH = (u: string) => UTH[(u ?? "").toLowerCase()] ?? u ?? "";
  const line = (r: any) => `${r.red ? "🔴" : r.extra ? "⚪" : "🟡"} ${short(r.name)}${loc(r.location, r.station)} · เหลือ ${f(r.qty)} (Min ${f(r.min)}) → สั่ง ${qty(r)} ${uTH(r.unit)}`;
  // only lines that must be ordered (🔴 below Min, ⚪ rest of a "order together" set), capped; 🟡 near-Min only as a count
  const blocksOf = (by: Record<string, any[]>, cap: number) => {
    let left = cap, hidden = 0, yelOnly = 0; const out: string[] = [];
    for (const v of Object.keys(by).sort((a, b) => by[b].filter(must).length - by[a].filter(must).length)) {
      const together = schedOf(v).mode === "when_low";
      const ms = by[v].filter(must).sort((a, b) => (+a.ratio || 0) - (+b.ratio || 0)), yel = by[v].filter((r) => !must(r)).length;
      if (!ms.length) { yelOnly += yel; continue; }
      const show = ms.slice(0, Math.max(left, 0)); left -= show.length; hidden += ms.length - show.length;
      if (!show.length) continue;
      out.push(`【${vshort(v)}】 สั่ง ${ms.length} รายการ${together ? " (สั่งพร้อมกันทั้งชุด)" : ""}${yel ? ` · 🟡ใกล้ Min อีก ${yel}` : ""}\n${show.map(line).join("\n")}`);
    }
    if (hidden) out.push(`…ยังมีของต้องสั่งอีก ${hidden} รายการ ดูในเว็บ (สต๊อก → ต่ำกว่า Par)`);
    if (yelOnly) out.push(`🟡 ใกล้ถึง Min แต่ยังไม่ต้องสั่ง ${yelOnly} รายการ`);
    return out;
  };
  const parts: string[] = [`🛒 ของต้องสั่งวันนี้ (${DOW[dow]} ${d.getUTCDate()}/${d.getUTCMonth() + 1})\n🔴 ต่ำกว่า Min ${redToday} รายการ${redUrg ? ` · ⚠️ ด่วน ${redUrg}` : ""}`];
  if (redToday) parts.push(...blocksOf(today, 15)); else if (nToday) parts.push(`🟡 ใกล้ถึง Min ${nToday} รายการ (ยังไม่ต้องสั่ง)`);
  if (redUrg) { parts.push("━━━━━━━━━━\n⚠️ ด่วน — ยังไม่ถึงวันสั่งปกติ แต่เหลือน้อยมาก/หมด"); parts.push(...blocksOf(urgent, 10)); }
  if (ex.length) parts.push(`━━━━━━━━━━\n⏰ ใกล้หมดอายุ / เลยแล้ว (FIFO) ${ex.length} รายการ\n` + ex.slice(0, 10).map((x) => `• ${short(x.name)} เหลือ ${f(x.qty)} ${x.unit} · ${x.days_left < 0 ? `เลยมา ${-x.days_left} วัน` : x.days_left === 0 ? "หมดวันนี้" : `อีก ${x.days_left} วัน`} (รับ ${String(x.lot).slice(5)})`).join("\n"));
  if (bo.length) { const D: Record<string, string> = { service: "บริการ", hot: "ครัวร้อน", cold: "ครัวเย็น", bar: "บาร์" }; parts.push(`━━━━━━━━━━\n⏳ ค้างจ่ายให้แผนก ${bo.length} รายการ\n` + bo.slice(0, 10).map((x) => `• ${D[x.dept] ?? x.dept}: ${short(x.name)} ${f(x.qty)} ${x.unit} (ตั้งแต่ ${String(x.since).slice(5)})`).join("\n")); }
  const msgs: string[] = []; let cur = "";
  for (const b of parts) { if (cur && (cur + "\n\n" + b).length > 4500) { msgs.push(cur); cur = b; } else cur = cur ? cur + "\n\n" + b : b; }
  cur += `\n\n🔗 ${APP}`; msgs.push(cur);
  if (msgs.length > 5) { msgs.length = 4; msgs.push(`…ยังมีอีก ดูทั้งหมดในเว็บ\n🔗 ${APP}`); }
  for (const t of targets) await push(t, msgs);
  return { sent_to: targets.length, items: nToday + nUrg, today: nToday, urgent: nUrg, red: rows.filter((r) => r.red).length, messages: msgs.length, preview: sendTo === "none" ? msgs : undefined };
}

// Weekly purchasing report: GR totals, PO vs GR, suspicious issues/usage → summary groups (Mon 09:30)
async function weekly(sendTo?: string, from?: string, to?: string) {
  const r: any = await rpc("st_weekly_report", { p_from: from ?? null, p_to: to ?? null });
  const dd = (s: string) => { const [y, m, d] = s.split("-"); return `${+d}/${+m}`; };
  const pct = (a: number, b: number) => (b ? `${a >= b ? "🔺+" : "🔻"}${(((a - b) / b) * 100).toFixed(0)}%` : "");
  const L: Record<string, string> = { store: "สโตร์", bar: "บาร์", front: "หน้าบ้าน" };
  const D: Record<string, string> = { service: "บริการ", hot: "ครัวร้อน", cold: "ครัวเย็น", bar: "บาร์" };
  const out: string[] = [];
  out.push(`📦 สรุปจัดซื้อ ${dd(r.from)}–${dd(r.to)}\nยอดรับจริง ฿${f(r.total ?? 0)} ${pct(r.total ?? 0, r.prev_total ?? 0)} (สัปดาห์ก่อน ฿${f(r.prev_total ?? 0)})\n` +
    Object.entries(r.by_loc ?? {}).map(([k, v]) => `${L[k] ?? k} ฿${f(v as number)}`).join(" · "));
  if (r.top_vendors?.length) out.push("🏪 ซัพยอดสูงสุด\n" + r.top_vendors.map((x: any, i: number) => `${i + 1}. ${vshort(x.vendor)} ฿${f(x.amt)}`).join("\n"));
  if (r.top_items?.length) out.push("🥩 รายการจ่ายเยอะสุด\n" + r.top_items.map((x: any, i: number) => `${i + 1}. ${short(x.name)} ${f(x.qty)} ${x.unit} ฿${f(x.amt)}`).join("\n"));
  const po: string[] = [];
  if (!r.po_files) po.push("(ยังไม่มีไฟล์ PO ในระบบสัปดาห์นี้ — ส่ง PDF PO เข้ากลุ่มนี้ บอทจะเก็บให้)");
  for (const x of r.short ?? []) po.push(`• ${x.po_no} ${vshort(x.vendor)}: ${short(x.name)} สั่ง ${f(x.po_qty)} รับ ${f(x.gr_qty)} ${x.unit ?? ""} (${x.gr_qty < x.po_qty ? "ขาด" : "เกิน"} ${f(Math.abs(x.gr_qty - x.po_qty))})`);
  for (const x of r.price_diff ?? []) po.push(`• ${x.po_no} ${short(x.name)}: ราคา PO ${f(x.po_price)} → รับจริง ${f(x.gr_price)} (${pct(x.gr_price, x.po_price)})`);
  for (const x of r.item_missing ?? []) po.push(`• ${x.po_no} ${short(x.name)}: อยู่ใน PO ${f(x.po_qty)} แต่ไม่มีในใบรับ`);
  if (r.gr_no_po?.length) po.push(`• มีใบรับแต่ไม่พบไฟล์ PO: ${r.gr_no_po.map((x: any) => `${x.po_no} (${vshort(x.vendor)})`).join(", ")}`);
  if (r.po_not_received?.length) po.push(`• PO ยังไม่มีใบรับ: ${r.po_not_received.map((x: any) => `${x.po_no} (${vshort(x.vendor)} ${dd(x.po_date)})`).join(", ")}`);
  if (r.po_files && po.length === 0) po.push("✅ PO กับใบรับตรงกัน");
  out.push("🔍 PO เทียบใบรับ\n" + po.join("\n"));
  const sus: string[] = [];
  for (const x of r.usage_spike ?? []) sus.push(`• ${D[x.dept] ?? x.dept} เบิก ${short(x.name)} ${f(x.wk)} ${x.unit} (ปกติ ~${f(x.avg4)}/สัปดาห์ · ${x.x} เท่า)`);
  for (const x of r.odd_dept ?? []) sus.push(`• ${D[x.dept] ?? x.dept} เบิก ${short(x.name)} ${f(x.wk)} ${x.unit} — ไม่อยู่ในรายการที่แผนกนี้ใช้`);
  for (const x of r.front_spike ?? []) sus.push(`• หน้าบ้านใช้ ${short(x.name)} ${f(x.wk)} ${x.unit} (ปกติ ~${f(x.avg4)}/สัปดาห์)`);
  for (const x of r.front_negative ?? []) sus.push(`• หน้าบ้าน ${short(x.name)} ${dd(x.count_date)}: ยอดนับเพิ่มขึ้น ${f(-x.used)} ${x.unit} ทั้งที่ไม่มีของเข้า`);
  if (r.prep?.length) out.push("🔪 Yield แปรรูป\n" + r.prep.map((x: any) => `• ${short(x.name)} ${f(x.kg_in)} kg · yield ${x.yield ?? "-"}%${x.yield_prev ? ` (ก่อนหน้า ${x.yield_prev}%${x.yield != null && x.yield < x.yield_prev - 2 ? " 🔻" : ""})` : ""}${+x.missing > 0.1 ? ` · หาย ${f(x.missing)} kg ⚠️` : ""}`).join("\n"));
  if (r.waste_total) out.push(`🗑 ของเสีย ฿${f(r.waste_total)}\n` + Object.entries(r.waste_by_station ?? {}).map(([k, v]) => `${({ cold: "ครัวเย็น", hot: "ครัวร้อน", bar: "บาร์", service: "บริการ", store: "สโตร์" } as any)[k] ?? k} ฿${f(v as number)}`).join(" · ") +
    (r.waste_top?.length ? "\n" + r.waste_top.map((x: any) => `• ${short(x.name)} ${f(x.qty)} ${x.unit} ฿${f(x.cost)}${x.reasons ? ` (${x.reasons})` : ""}`).join("\n") : ""));
  out.push("⚠️ เบิก/ใช้ น่าสงสัย\n" + (sus.length ? sus.join("\n") : "✅ ไม่พบจุดผิดปกติ (ข้อมูลเบิก/นับยังน้อย จะแม่นขึ้นเมื่อใช้ระบบครบ 4 สัปดาห์)"));
  const msgs: string[] = []; let cur = "";
  for (const b of out) { if (cur && (cur + "\n\n" + b).length > 4500) { msgs.push(cur); cur = b; } else cur = cur ? cur + "\n\n" + b : b; }
  cur += `\n\n🔗 ${APP}`; msgs.push(cur);
  const targets: string[] = sendTo === "none" ? [] : sendTo ? [sendTo] : (await sb(`st_groups?select=group_id&role=eq.summary&left_at=is.null`)).map((g: any) => g.group_id);
  for (const t of targets) await push(t, msgs.slice(0, 5));
  return { sent_to: targets.length, messages: msgs.length, preview: sendTo === "none" ? msgs : undefined };
}

// Count anomaly alert: fired by st_save_count right after a count sheet is saved; silent when nothing looks wrong
async function countalert(b: any) {
  const loc = b.loc, date = b.date, st = b.station ?? null;
  const a: any = await rpc("st_count_anomalies", { p_loc: loc, p_date: date, p_station: st });
  const items: any[] = a?.items ?? [];
  if (!items.length) return { sent: 0, reason: "ok" };
  const ST: Record<string, string> = { hot: "ครัวร้อน", cold: "ครัวเย็น", service: "บริการ", bar: "บาร์" };
  const where = loc === "bar" ? "สโตร์บาร์" : loc === "store" ? "สโตร์หลังบ้าน" : `หน้าบ้าน · ${ST[st] ?? st}`;
  const d = new Date(date + "T00:00:00");
  const typo = items.filter((x) => x.kind === "typo"), up = items.filter((x) => x.kind === "up");
  const L: string[] = [`⚠️ ใบนับ${where} ${d.getDate()}/${d.getMonth() + 1} · ${b.who ?? ""}`];
  let i = 0;
  if (typo.length) {
    L.push("", "ตัวเลขน่าจะผิด (ลืมจุด/ผิดหน่วย):");
    for (const x of typo.slice(0, 8)) L.push(`${++i}. ${short(x.name)} กรอก ${f(x.cnt)} ${x.unit ?? ""} (ระบบ ${f(x.sys)})`);
  }
  if (up.length) {
    L.push("", "ยอดเพิ่มทั้งที่ไม่มีของเข้า:");
    for (const x of up.slice(0, 10 - Math.min(typo.length, 8))) L.push(`${++i}. ${short(x.name)} ${f(x.sys)} → ${f(x.cnt)} ${x.unit ?? ""} (+฿${f(x.baht)})`);
  }
  if (items.length > i) L.push(`…และอีก ${items.length - i} รายการ`);
  if (loc !== "front" && a.value_change != null) L.push("", `มูลค่าสโตร์เปลี่ยน ${a.value_change >= 0 ? "+" : ""}฿${f(a.value_change)} · ตอนนี้ ฿${f(a.value_now)}`);
  L.push("", `แก้ในใบนับเดิมได้เลย (ช่องสีเขียว = บันทึกแล้ว) ${APP}`);
  const msg = L.join("\n");
  if (b.send_to === "none") return { sent: 0, preview: msg };
  const targets: string[] = b.send_to ? [b.send_to] : (await sb(`st_groups?select=group_id&count_alert=eq.true&role=in.(internal,summary)&left_at=is.null`)).map((g: any) => g.group_id);
  for (const t of targets) await push(t, msg);
  return { sent: targets.length, items: items.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  try {
    S = Object.fromEntries(((await sb("st_secrets?select=name,value")) as any[]).map((r) => [r.name, r.value]));
    const body = await req.json().catch(() => ({}));
    let ok = !!S.CRON_KEY && req.headers.get("x-cron-key") === S.CRON_KEY;
    if (!ok && body.token) { const u = await rpc("st_login", { p_pin: body.token }); ok = !!u?.is_admin; }
    if (!ok) return json({ error: "unauthorized" }, 401);
    if (body.mode === "ask") return json({ ok: true, result: await ask(body.group_id) });
    if (body.mode === "say") return json({ ok: true, result: await say(body.group_id, body.text) });
    if (body.mode === "summary") return json({ ok: true, result: await summary(body.send_to) });
    if (body.mode === "weekly") return json({ ok: true, result: await weekly(body.send_to, body.from, body.to) });
    if (body.mode === "par") return json({ ok: true, result: await par(body.send_to, body.dow) });
    if (body.mode === "countalert") return json({ ok: true, result: await countalert(body) });
    return json({ error: "mode" }, 400);
  } catch (e) { return json({ error: String(e) }, 500); }
});
