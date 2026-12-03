// ავტომატური SMS — 5 წუთში ერთხელ sms_queue-ს (SQL 54) აგზავნის.
//
// რიგს ბაზის ტრიგერები ავსებს (SQL 62) — მხოლოდ ახალზე:
//   • ლიდი ჩაიწერა (New Lead / Phone Model Issue) — სტატუსის შეცვლაზე არაფერი მიდის;
//   • სამაგრის შეკვეთა ჩაიწერა (mount_orders) — რიგში order_id-ით, სტატუსი „შეკვეთა".
// გაგზავნისას ვამოწმებთ, ლიდი ისევ იმ სტატუსზეა თუ არა — თუ ავტო-ფილტრმა
// ახალი ლიდი უკვე Unqualified-ად მონიშნა, მისალმება აღარ მიდის.
// ტექსტი sms_templates-იდან: auto_status + auto_segment ('home' = დიასახლისი და minute).
// ღამით (21:00–10:00 თბილისით) არაფერს ვაგზავნით — რიგი დილამდე ელოდება.

import { sbTable } from "../lib/bot.mjs";
import { citynet, msisdn, fill, nowStr, FATAL, smsConfigured } from "../lib/sms.mjs";

export const config = { schedule: "*/5 * * * *" };

const BATCH = 60;          // 5 ერთდროულად ≈ 15 წამი — ფუნქციის დროში ვეტევით
const DAY_FROM = 10, DAY_TO = 21;

const tbilisiHour = () => new Date(Date.now() + 4 * 3600e3).getUTCHours();
const ids = (a) => a.map(i => `"${encodeURIComponent(i)}"`).join(",");

const mark = (id, body) =>
  sbTable(`sms_queue?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(body) });

export async function runAutoSms({ force = false } = {}) {
  if (!smsConfigured()) return "SMS ENV არ არის";
  const h = tbilisiHour();
  if (!force && (h < DAY_FROM || h >= DAY_TO)) return `ღამეა (${h}:00) — ველოდებით`;

  const queue = await sbTable(`sms_queue?select=id,lead_id,order_id,status&sent_at=is.null&skipped=is.null` +
                              `&due_at=lte.${new Date().toISOString()}&order=id&limit=${BATCH}`);
  if (!queue?.length) return "რიგი ცარიელია";

  const leadIds = [...new Set(queue.filter(q => q.lead_id).map(q => q.lead_id))];
  const orderIds = [...new Set(queue.filter(q => q.order_id).map(q => q.order_id))];
  const [leads, orders, tpls] = await Promise.all([
    leadIds.length ? sbTable(`leads?select=id,name,phone,status,segment,program&id=in.(${ids(leadIds)})`) : [],
    orderIds.length ? sbTable(`mount_orders?select=id,name,phone,status,lead_id&id=in.(${orderIds.join(",")})`) : [],
    sbTable(`sms_templates?select=body,auto_status,auto_segment,auto_on&auto_status=not.is.null`),
  ]);
  const byId = new Map((leads || []).map(l => [l.id, l]));
  const orderById = new Map((orders || []).map(o => [String(o.id), o]));
  const tplFor = (status, seg) =>
    (tpls || []).find(t => t.auto_status === status && t.auto_segment === seg)
    || (tpls || []).find(t => t.auto_status === status && !t.auto_segment);

  const jobs = [];
  for (const q of queue) {
    if (q.order_id) {
      // შეკვეთა: ტექსტი „შეკვეთა"-ზე; გაუქმებულს აღარ ვუგზავნით
      const o = orderById.get(String(q.order_id));
      let why = null, t = null, num = null;
      if (!o) why = "შეკვეთა აღარ არის";
      else if (o.status === "cancelled") why = "შეკვეთა გაუქმდა";
      else if (!(t = tplFor("შეკვეთა", null))) why = "ტექსტი არ არის";
      else if (!t.auto_on) why = "ტექსტი გამორთულია";
      else if (!(num = msisdn(o.phone))) why = "მობილური ნომერი არ არის";
      if (why) { await mark(q.id, { skipped: why }); continue; }
      // ჟურნალში ლიდის id-ით (საიტის შეკვეთას WEB-… აქვს), რომ ლიდის ბარათშიც გამოჩნდეს
      jobs.push({ q, l: { id: o.lead_id || null }, num, text: fill(t.body, o) });
      continue;
    }
    const l = byId.get(q.lead_id);
    let why = null, t = null, num = null;
    if (!l) why = "ლიდი აღარ არის";
    else if (l.status !== q.status) why = `სტატუსი შეიცვალა (${l.status})`;
    else if (!(t = tplFor(q.status, l.program === "minute" || l.segment === "home" ? "home" : null))) why = "ტექსტი არ არის";
    else if (!t.auto_on) why = "ტექსტი გამორთულია";
    else if (!(num = msisdn(l.phone))) why = "მობილური ნომერი არ არის";
    if (why) { await mark(q.id, { skipped: why }); continue; }
    jobs.push({ q, l, num, text: fill(t.body, l) });
  }

  let sent = 0, failed = 0, stop = null;
  for (let i = 0; i < jobs.length && !stop; i += 5) {
    await Promise.all(jobs.slice(i, i + 5).map(async ({ q, l, num, text }) => {
      const r = await citynet(num, text);
      const ok = r.code === "0000";
      if (FATAL.has(r.code)) { stop = r.text; return; }   // რიგში რჩება, შემდეგ ჯერზე ისევ ვცდით
      await sbTable("sms_log", { method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ lead_id: l.id, phone: num, msg: text, sent_by: "auto", code: r.code, message_id: r.id, ok }) });
      await mark(q.id, ok ? { sent_at: new Date().toISOString() } : { skipped: r.text });
      if (ok && l.id) {
        sent++;
        await sbTable("activity_log", { method: "POST", headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ timestamp: nowStr(), username: "auto", display_name: "ავტომატური SMS",
                                 action: "SMS", lead_id: l.id, detail: text }) }).catch(() => {});
      } else if (ok) sent++;
      else failed++;
    }));
  }
  const msg = `sms-auto: sent=${sent} failed=${failed} skipped=${queue.length - jobs.length}${stop ? ` STOP: ${stop}` : ""}`;
  console.log(msg);
  return msg;
}

export default async () => {
  try { await runAutoSms(); }
  catch (e) { console.log("sms-auto error:", e.message); }
  return new Response("ok");
};
