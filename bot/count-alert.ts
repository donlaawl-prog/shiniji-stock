// Count anomaly alert: called by st_count_alert_fire() right after a count sheet is saved (store / bar / front station).
// Silent when nothing looks wrong; otherwise posts the odd lines to groups with count_alert=true and asks staff to re-check.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const APP = "https://donlaawl-prog.github.io/shiniji-stock/";
const sbH = { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}`, "Content-Type": "application/json" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "Content-Type": "application/json" } });
async function sb(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...sbH, ...(init.headers ?? {}) } });
  const t = await r.text(); if (!r.ok) throw new Error(`${r.status} ${t}`); return t ? JSON.parse(t) : null;
}
const rpc = (fn: string, body: unknown) => sb(`rpc/${fn}`, { method: "POST", body: JSON.stringify(body) });
const f = (n: number) => Number(n).toLocaleString("th-TH", { maximumFractionDigits: 2 });
const short = (s: string) => (s ?? "").replace(/^\[\d+\]\s*/, "").replace(/\s*\(.*$/, "");

Deno.serve(async (req) => {
  try {
    const S: Record<string, string> = Object.fromEntries(((await sb("st_secrets?select=name,value")) as any[]).map((r) => [r.name, r.value]));
    if (!S.CRON_KEY || req.headers.get("x-cron-key") !== S.CRON_KEY) return json({ error: "unauthorized" }, 401);
    const b = await req.json().catch(() => ({}));
    const loc = b.loc, date = b.date, st = b.station ?? null;
    const a: any = await rpc("st_count_anomalies", { p_loc: loc, p_date: date, p_station: st });
    const items: any[] = a?.items ?? [];
    if (!items.length) return json({ sent: 0, reason: "ok" });

    const ST: Record<string, string> = { hot: "ครัวร้อน", cold: "ครัวเย็น", service: "บริการ", bar: "บาร์" };
    const where = loc === "bar" ? "สโตร์บาร์" : loc === "store" ? "สโตร์หลังบ้าน" : `หน้าบ้าน · ${ST[st] ?? st}`;
    const d = new Date(date + "T00:00:00");
    const typo = items.filter((x) => x.kind === "typo"), up = items.filter((x) => x.kind === "up");
    const L: string[] = [`⚠️ ใบนับ${where} ${d.getDate()}/${d.getMonth() + 1} · ${b.who ?? ""}`];
    let i = 0;
    if (typo.length) {
      L.push("", "🔴 ตัวเลขน่าจะผิด (ลืมจุด/ผิดหน่วย):");
      for (const x of typo.slice(0, 8)) L.push(`${++i}. ${short(x.name)} กรอก ${f(x.cnt)} ${x.unit ?? ""} (ระบบ ${f(x.sys)})`);
    }
    if (up.length) {
      L.push("", "🟡 ยอดเพิ่มทั้งที่ไม่มีของเข้า:");
      for (const x of up.slice(0, 12 - Math.min(typo.length, 8))) L.push(`${++i}. ${short(x.name)} ${f(x.sys)} → ${f(x.cnt)} ${x.unit ?? ""} (+฿${f(x.baht)})`);
    }
    if (items.length > i) L.push(`…และอีก ${items.length - i} รายการ`);
    if (loc !== "front" && a.value_change != null) L.push("", `มูลค่าสโตร์เปลี่ยน ${a.value_change >= 0 ? "+" : ""}฿${f(a.value_change)} · ตอนนี้ ฿${f(a.value_now)}`);
    L.push("", "❓ รบกวนเช็คของจริงอีกรอบนะครับ", "• นับผิด → แก้ในใบนับเดิม (ช่องสีเขียว = บันทึกแล้ว แก้เฉพาะช่องได้)", "• ถูกแล้ว/มีของเข้า → ตอบในกลุ่มนี้ว่าข้อไหน รับมาจากไหน", APP);
    const msg = L.join("\n");
    if (b.send_to === "none") return json({ sent: 0, preview: msg });

    const targets: string[] = b.send_to ? [b.send_to] : (await sb(`st_groups?select=group_id&count_alert=eq.true&role=in.(internal,summary)&left_at=is.null&or=(count_locs.is.null,count_locs.cs.${encodeURIComponent(`{"${loc === "front" ? `front:${st}` : loc}"}`)})`)).map((g: any) => g.group_id);
    for (const t of targets) {
      const r = await fetch("https://api.line.me/v2/bot/message/push", { method: "POST", headers: { Authorization: `Bearer ${S.LINE_CHANNEL_ACCESS_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify({ to: t, messages: [{ type: "text", text: msg.slice(0, 4900) }] }) });
      if (!r.ok) throw new Error("LINE push " + r.status + " " + (await r.text()));
    }
    return json({ sent: targets.length, items: items.length });
  } catch (e) { return json({ error: String(e) }, 500); }
});
