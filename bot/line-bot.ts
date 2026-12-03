// Shiniji Store LINE bot — reads system-printed requisition/count forms with Gemini
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

let LINE_TOKEN = "", LINE_SECRET = "", GEMINI = "";
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP = "https://donlaawl-prog.github.io/shiniji-stock/";
const DEPT: Record<string, string> = { service: "บริการ", hot: "ครัวร้อน", cold: "ครัวเย็น", bar: "บาร์" };
const LOC: Record<string, string> = { store: "สโตร์หลังบ้าน", bar: "สโตร์บาร์" };

const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  const t = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${t}`);
  return t ? JSON.parse(t) : null;
}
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

const PROMPT = `This is a photo of a printed stock form from a Japanese restaurant (Thai language).
Top-right corner has a form ID box: one of REQ-SERVICE, REQ-HOT, REQ-COLD, REQ-BAR, CNT-STORE, CNT-BAR, FRT-COLD, FRT-HOT. If none is visible, form_id = null.
Each table row has: row number (#), item name with a 10-digit item code printed small after the name, unit, and handwritten number box(es) on the right. FRT forms have two boxes: whole units, and leftover grams/partial (put leftover in "partial", as a number in the SAME unit if it is a fraction like 0.5, otherwise grams).
Read ONLY rows whose number box has a handwritten number. Ignore empty boxes, crossed-out values use the corrected value.
For handwritten extra rows without a printed code, set code=null and copy the handwritten item name.
Also read the handwritten date (convert to YYYY-MM-DD, Thai Buddhist years minus 543) and the person's name if written.
Return JSON: {"form_id":string|null,"date":string|null,"by":string|null,"rows":[{"no":int,"code":string|null,"name":string,"qty":number,"partial":number|null,"partial_is_grams":boolean}]}`;

async function readForm(img: { b64: string; mime: string }) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{ parts: [{ text: PROMPT }, { inline_data: { mime_type: img.mime, data: img.b64 } }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0 },
    }),
  });
  const j = await r.json();
  const t = j?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!t) throw new Error("Gemini: " + JSON.stringify(j).slice(0, 300));
  return JSON.parse(t) as { form_id: string | null; date: string | null; by: string | null; rows: { no: number; code: string | null; name: string; qty: number; partial?: number | null; partial_is_grams?: boolean }[] };
}

const today = () => new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
const f = (n: number) => Number(n).toLocaleString("th-TH", { maximumFractionDigits: 2 });

async function handleImage(ev: any) {
  const img = await lineImage(ev.message.id);
  const form = await readForm(img);
  await log({ group_id: ev.source.groupId ?? null, user_id: ev.source.userId ?? null, msg_type: "image", result: form });
  if (!form.form_id) return null; // not our form — stay silent
  const [kind, key] = form.form_id.toUpperCase().split("-");
  const date = form.date && /^\d{4}-\d{2}-\d{2}$/.test(form.date) ? form.date : today();
  const codes = [...new Set(form.rows.map((r) => r.code).filter(Boolean))] as string[];
  const items: any[] = codes.length ? await sb(`st_balance?select=code,name,unit,qty,open_date&code=in.(${codes.join(",")})`) : [];
  const byCode = new Map(items.map((i) => [i.code, i]));
  const ok = form.rows.filter((r) => r.code && byCode.has(r.code) && r.qty > 0);
  const unknown = form.rows.filter((r) => !r.code || !byCode.has(r.code));

  if (kind === "REQ") {
    const dept = key.toLowerCase();
    if (!DEPT[dept]) return null;
    const [rq] = await sb("st_requests?select=id", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ req_date: date, dept, source: "bot", note: form.by ?? null }) });
    if (ok.length) await sb("st_request_lines", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(ok.map((r) => ({ request_id: rq.id, item_code: r.code, qty_req: r.qty }))) });
    const lines = ok.map((r) => { const i = byCode.get(r.code!); return `• ${i.name.replace(/\s*\(.*$/, "")} ${f(r.qty)} ${i.unit}${i.open_date && +i.qty < r.qty ? " ⚠️เหลือ " + f(i.qty) : ""}`; });
    return `📝 ใบเบิก #${rq.id} · ${DEPT[dept]} · ${date}${form.by ? " · " + form.by : ""}\n${lines.join("\n")}` +
      (unknown.length ? `\n\n❓ นอกรายการ/อ่านไม่ได้:\n${unknown.map((u) => `• ${u.name} ${f(u.qty)}`).join("\n")}` : "") +
      `\n\nสโตร์จัดของแล้วกดยืนยันจ่าย 👉 ${APP}`;
  }
  if (kind === "CNT") {
    const loc = key.toLowerCase();
    if (!LOC[loc]) return null;
    if (ok.length || form.rows.some((r) => r.qty === 0)) {
      const rows = form.rows.filter((r) => r.code && byCode.has(r.code)).map((r) => ({ count_date: date, location: loc, item_code: r.code, qty: r.qty, source: "bot", by_who: form.by ?? null }));
      await sb("st_counts", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(rows) });
    }
    const diffs = ok.map((r) => ({ r, i: byCode.get(r.code!) })).filter(({ r, i }) => i.open_date && Math.abs(+i.qty - r.qty) > 0.001);
    if (loc === "bar") {
      const prev: any[] = await sb(`st_counts?select=item_code,qty,count_date&location=eq.bar&count_date=lt.${date}&order=count_date.desc&limit=2000`);
      const pm = new Map<string, any>(); for (const p of prev) if (!pm.has(p.item_code)) pm.set(p.item_code, p);
      const up: string[] = [];
      for (const r of form.rows.filter((r) => r.code && byCode.has(r.code))) {
        const p = pm.get(r.code!); if (!p) continue;
        const gr: any[] = await sb(`st_moves?select=qty&kind=eq.gr&location=eq.bar&item_code=eq.${r.code}&doc_date=gt.${p.count_date}&doc_date=lte.${date}`);
        const inflow = gr.reduce((a, g) => a + +g.qty, 0);
        if (r.qty > +p.qty + inflow + 0.001) up.push(`🔺 ${byCode.get(r.code!).name.replace(/\s*\(.*$/, "")}: ${f(p.qty)}→${f(r.qty)} ไม่มีของรับเข้า`);
      }
      if (up.length) return `📋 ใบนับสโตร์บาร์ · ${date} · ${ok.length} รายการ\n\n⚠️ น่าสงสัย:\n${up.slice(0, 20).join("\n")}`;
    }
    return `📋 ใบนับ ${LOC[loc]} · ${date} · อ่านได้ ${ok.length} รายการ` +
      (diffs.length ? `\n\nไม่ตรงกับระบบ:\n${diffs.slice(0, 25).map(({ r, i }) => `• ${i.name.replace(/\s*\(.*$/, "")} นับ ${f(r.qty)} / ระบบ ${f(i.qty)} ${i.unit}`).join("\n")}` : "") +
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
    const us: any[] = await sb(`st_front_usage?select=name,item_code,qty,prev_qty,prev_date,count_unit,stock_unit,inflow_stock_units,used_stock_units,factor&station=eq.${st}&count_date=eq.${date}`);
    const flags: string[] = [];
    for (const u of us) {
      const nm = u.name.replace(/\s*\(.*$/, "");
      if (u.prev_qty == null) continue;
      if (u.used_stock_units != null && u.used_stock_units < -0.001) flags.push(`🔺 ${nm}: เพิ่มขึ้น ${f(-u.used_stock_units)} ${u.stock_unit} ทั้งที่ไม่มีเบิก/รับเข้า`);
      else if (u.factor == null && +u.qty > +u.prev_qty && +u.inflow_stock_units === 0) flags.push(`🔺 ${nm}: ${f(u.prev_qty)}→${f(u.qty)} ${u.count_unit} ไม่มีเบิกเข้า`);
    }
    const missing = fi.length - rows.length;
    return `📋 นับหน้าบ้าน ${st === "cold" ? "ครัวเย็น" : "ครัวร้อน"} · ${date} · ${rows.length} รายการ` +
      (flags.length ? `\n\n⚠️ น่าสงสัย:\n${flags.slice(0, 20).join("\n")}` : us.some((u) => u.prev_qty != null) ? "\n\n✅ ไม่พบจุดผิดปกติ" : "\n\n(วันแรก ยังไม่มีเมื่อวานให้เทียบ)") +
      (unknown.length ? `\n\n❓ อ่านไม่ได้/นอกรายการ: ${unknown.map((u) => u.name).slice(0, 10).join(", ")}` : "");
  }
  return null;
}

async function loadSecrets() {
  const rows: { name: string; value: string }[] = await sb("st_secrets?select=name,value");
  const m = Object.fromEntries(rows.map((r) => [r.name, r.value]));
  LINE_TOKEN = m.LINE_CHANNEL_ACCESS_TOKEN ?? Deno.env.get("LINE_CHANNEL_ACCESS_TOKEN") ?? "";
  LINE_SECRET = m.LINE_CHANNEL_SECRET ?? Deno.env.get("LINE_CHANNEL_SECRET") ?? "";
  GEMINI = m.GEMINI_API_KEY ?? Deno.env.get("GEMINI_API_KEY") ?? "";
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
        if (ev.type === "join") { await reply(ev.replyToken, "สวัสดีครับ บอท Shiniji Store 🤖\nส่งรูปใบเบิก/ใบนับที่พิมพ์จากระบบ แล้วผมจะอ่านให้"); continue; }
        if (ev.type !== "message") continue;
        if (ev.message.type === "image") {
          const out = await handleImage(ev);
          if (out) await reply(ev.replyToken, out);
        } else if (ev.message.type === "text") {
          const t = ev.message.text.trim();
          if (t === "/id") await reply(ev.replyToken, `group: ${ev.source.groupId ?? "-"}\nuser: ${ev.source.userId ?? "-"}`);
          else if (t.startsWith("สต๊อก ") || t.startsWith("สต็อก ")) {
            const q = t.slice(6).trim();
            const rows: any[] = await sb(`st_balance?select=name,unit,qty,location,open_date&name=ilike.*${encodeURIComponent(q)}*&limit=8`);
            await reply(ev.replyToken, rows.length ? rows.map((r) => `• ${r.name}\n  ${r.open_date ? f(r.qty) : "?"} ${r.unit} (${LOC[r.location] ?? "หน้าบ้าน"})`).join("\n") : "ไม่พบ " + q);
          }
        }
      } catch (e) {
        await log({ msg_type: "error", payload: ev, result: { error: String(e) } });
        if (ev.replyToken && ev.message?.type === "image") await reply(ev.replyToken, "⚠️ อ่านรูปไม่สำเร็จ ลองถ่ายใหม่ให้เห็นทั้งใบและชัดขึ้นครับ");
      }
    }
  })();
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(work);
  return new Response("ok");
});
