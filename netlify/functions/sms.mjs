// SMS CityNet-ით (sms.citynet.ge) — CRM-იდან ლიდებისთვის.
//
// ENV (Netlify, secret, Production): CITYNET_SMS_USER, CITYNET_SMS_PASS, SB_SERVICE_KEY
// პაროლი რეპოში და ბრაუზერში არასდროს ხვდება — მხოლოდ ეს ფუნქცია იცნობს.
// ბაზა: 53-ე SQL (sms_log, sms_templates).
//
// POST /api/sms  { token, action, ... }   token = CRM-ის სესია (crm_whoami)
//   send            { ids:[lead_id…], msg }   ოპერატორი — მხოლოდ ერთი, თავისი ლიდი;
//   send_phone      { phone, name?, msg }     ნებისმიერ ქართულ მობილურზე, ლიდის გარეშე (12-04);
//                                             ნომერი ბაზაში თუ არის, ლიდის ისტორიაშიც ჩაიწერება
//                                             ადმინი — 25-მდე ერთ მოთხოვნაზე (CRM ნაწილებად აგზავნის)
//   template_save   { id?, title, body, auto_on? }  მხოლოდ ადმინი
//   template_delete { id }                    მხოლოდ ადმინი
// GET  /api/sms?check=1   CityNet-ს არარსებულ ნომერს უგზავნის: 0007 = ყველაფერი რიგზეა.
//
// ტექსტში {სახელი} ლიდის სახელით იცვლება.

import { sbTable } from "../lib/bot.mjs";
import { citynet, msisdn, fill, nowStr, FATAL, smsConfigured } from "../lib/sms.mjs";

export const config = { path: "/api/sms" };

const MAX_PER_CALL = 25;       // Netlify-ის ფუნქციას 10 წამი აქვს
const MAX_LEN = 480;           // ~7 ქართული SMS
// CRM ამ ტექსტს ცნობს და შეცდომად არ აჩვენებს — შეცვლისას იქაც შეცვალე (SMS_DUP)
const SMS_DUP = "ეს ტექსტი ამ ლიდს ცოტა ხნის წინ უკვე გაეგზავნა — მეორედ არ გავაგზავნე";

const json = (o, status = 200) =>
  new Response(JSON.stringify(o, null, 1), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

async function whoami(token) {
  if (!token) return null;
  try {
    const u = await sbTable("rpc/crm_whoami", { method: "POST", body: JSON.stringify({ p_token: token }) });
    return u && u.username && !u.disabled ? u : null;
  } catch { return null; }
}

async function send(u, ids, msg, label) {
  const admin = u.role === "admin";
  ids = [...new Set((ids || []).map(String))].filter(Boolean);
  msg = String(msg || "").trim();
  if (!ids.length) return json({ ok: false, error: "ლიდი არ არის არჩეული" }, 400);
  if (!msg) return json({ ok: false, error: "ტექსტი ცარიელია" }, 400);
  if (msg.length > MAX_LEN) return json({ ok: false, error: `ტექსტი ძალიან გრძელია (${MAX_LEN}-მდე)` }, 400);
  if (!admin && ids.length > 1) return json({ ok: false, error: "მასობრივი გაგზავნა მხოლოდ ადმინს შეუძლია" }, 403);
  if (ids.length > MAX_PER_CALL) return json({ ok: false, error: `ერთ ჯერზე ${MAX_PER_CALL}-მდე` }, 400);

  // ოპერატორის დღის ლიმიტი 12-02-ს მოიხსნა (SMS 1 თეთრია) — ხარჯს ადმინი
  // „გუნდის სტატისტიკაში" ხედავს

  const leads = await sbTable(`leads?select=id,name,phone,assigned_to&id=in.(${ids.map(i => `"${encodeURIComponent(i)}"`).join(",")})`);
  const byId = new Map((leads || []).map(l => [l.id, l]));

  // ბოლო 10 წუთში იგივე ტექსტი იმავე ლიდს — ორმაგი დაჭერა ან განმეორებული ცდა
  const since = new Date(Date.now() - 10 * 60e3).toISOString();
  const recent = await sbTable(`sms_log?select=lead_id,msg&ok=is.true&created_at=gte.${since}&lead_id=in.(${ids.map(i => `"${encodeURIComponent(i)}"`).join(",")})`);
  const sentRecently = new Set((recent || []).map(r => `${r.lead_id}\n${r.msg}`));

  const results = [];
  const queue = [];
  const seenPhones = new Set();
  for (const id of ids) {
    const l = byId.get(id);
    if (!l) { results.push({ id, ok: false, reason: "ლიდი ვერ მოიძებნა" }); continue; }
    if (!admin && l.assigned_to !== u.display_name && l.assigned_to !== u.username) {
      results.push({ id, ok: false, reason: "სხვისი ლიდია" }); continue;
    }
    const num = msisdn(l.phone);
    if (!num) { results.push({ id, ok: false, reason: "მობილური ნომერი არ არის" }); continue; }
    if (seenPhones.has(num)) { results.push({ id, ok: false, reason: "იგივე ნომერი უკვე გაიგზავნა" }); continue; }
    seenPhones.add(num);
    const text = fill(msg, l);
    if (sentRecently.has(`${id}\n${text}`)) { results.push({ id, ok: false, reason: SMS_DUP }); continue; }
    queue.push({ l, num, text });
  }

  // 5 ერთდროულად — CityNet-ს არ ვტვირთავთ და 10 წამშიც ვეტევით
  const logRows = [], actRows = [];
  let stop = false;
  for (let i = 0; i < queue.length; i += 5) {
    await Promise.all(queue.slice(i, i + 5).map(async ({ l, num, text }) => {
      const r = await citynet(num, text);
      const ok = r.code === "0000";
      if (FATAL.has(r.code)) stop = true;
      results.push({ id: l.id, ok, reason: ok ? null : r.text });
      logRows.push({ lead_id: l.id, phone: num, msg: text, sent_by: u.username, code: r.code, message_id: r.id, ok });
      // SMS ოპერატორის კომენტარად ითვლება და ლიდის ისტორიაში ჩანს (12-05)
      if (ok) actRows.push({ timestamp: nowStr(), username: u.username, display_name: u.display_name,
                             action: "კომენტარი", lead_id: l.id, detail: smsNote(label, text) });
    }));
    // ბალანსი/ლიმიტი ამოიწურა — დანარჩენს აზრი აღარ აქვს
    if (stop) {
      for (const q of queue.slice(i + 5)) results.push({ id: q.l.id, ok: false, reason: "შეჩერდა" });
      break;
    }
  }

  if (logRows.length) await sbTable("sms_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(logRows) });
  if (actRows.length) await sbTable("activity_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(actRows) }).catch(() => {});

  const sent = results.filter(r => r.ok).length;
  return json({ ok: true, sent, failed: results.length - sent, results });
}

// ლიდის გარეშე, ცალკე ნომერზე. ყველა ოპერატორს შეუძლია (1 თეთრი; ხარჯი sms_log-ში ჩანს).
// „💬 SMS: …" ან, სტატუსის ცვლილებისას, „📵 არ უპასუხა — SMS: …"
const smsNote = (label, text) => `${label ? String(label).slice(0, 60) + " — " : "💬 "}SMS: ${text}`;

async function sendPhone(u, b) {
  const msg = String(b.msg || "").trim();
  const num = msisdn(b.phone);
  if (!num) return json({ ok: false, error: "ქართული მობილურის ნომერი ჩაწერე (5XX XX XX XX)" }, 400);
  if (!msg) return json({ ok: false, error: "ტექსტი ცარიელია" }, 400);
  if (msg.length > MAX_LEN) return json({ ok: false, error: `ტექსტი ძალიან გრძელია (${MAX_LEN}-მდე)` }, 400);

  // ნომერი CRM-ში თუ არის — SMS მის ისტორიაშიც ჩანდეს
  const p9 = num.slice(-9);
  const found = await sbTable(`leads?select=id,name&phone=like.*${p9}&order=created_at.desc&limit=1`).catch(() => []);
  const lead = (found || [])[0] || null;
  const text = fill(msg, { name: String(b.name || "").trim() || lead?.name || "" });

  const since = new Date(Date.now() - 10 * 60e3).toISOString();
  const recent = await sbTable(`sms_log?select=id&ok=is.true&phone=eq.${num}&created_at=gte.${since}&msg=eq.${encodeURIComponent(text)}&limit=1`).catch(() => []);
  if ((recent || []).length) return json({ ok: true, sent: 0, failed: 1, results: [{ ok: false, reason: SMS_DUP }] });

  const r = await citynet(num, text);
  const ok = r.code === "0000";
  await sbTable("sms_log", { method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ lead_id: lead?.id || null, phone: num, msg: text, sent_by: u.username, code: r.code, message_id: r.id, ok }) })
    .catch(e => console.log("sms_log:", e.message));
  if (ok) await sbTable("activity_log", { method: "POST", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ timestamp: nowStr(), username: u.username, display_name: u.display_name,
                           action: lead ? "კომენტარი" : "SMS", lead_id: lead?.id || null,
                           detail: lead ? smsNote(b.label, text) : `+${num}: ${text}` }) }).catch(() => {});
  return json({ ok: true, sent: ok ? 1 : 0, failed: ok ? 0 : 1, lead_id: lead?.id || null,
                results: [{ ok, reason: ok ? null : r.text }] });
}

async function templateSave(u, b) {
  const title = String(b.title || "").trim().slice(0, 80);
  const body = String(b.body || "").trim().slice(0, MAX_LEN);
  if (!title || !body) return json({ ok: false, error: "სათაური და ტექსტი ორივე საჭიროა" }, 400);
  const row = { title, body, updated_by: u.username, updated_at: new Date().toISOString() };
  if (typeof b.auto_on === "boolean") row.auto_on = b.auto_on;   // ავტომატური ტექსტის ჩამრთველი (SQL 54)
  const id = Number(b.id) || 0;
  const out = id
    ? await sbTable(`sms_templates?id=eq.${id}`, { method: "PATCH", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) })
    : await sbTable("sms_templates", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify(row) });
  return json({ ok: true, template: (out || [])[0] || null });
}

async function templateDelete(u, b) {
  const id = Number(b.id) || 0;
  if (!id) return json({ ok: false, error: "id" }, 400);
  await sbTable(`sms_templates?id=eq.${id}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
  return json({ ok: true });
}

export default async (req) => {
  const url = new URL(req.url);
  if (!smsConfigured())
    return json({ ok: false, error: "CITYNET_SMS_USER / CITYNET_SMS_PASS არ არის Netlify-ში" }, 500);

  if (req.method === "GET" && url.searchParams.get("check")) {
    const res = await citynet("995000", "check");
    return json({ ok: res.code === "0007", citynet: res });
  }
  if (req.method !== "POST") return json({ ok: false, error: "POST" }, 405);

  let b;
  try { b = await req.json(); } catch { return json({ ok: false, error: "JSON" }, 400); }
  const u = await whoami(b.token);
  if (!u) return json({ ok: false, error: "სესია ამოიწურა — გამოდით და ხელახლა შედით" }, 401);
  if (u.role === "influencer") return json({ ok: false, error: "უფლება არ გაქვთ" }, 403);

  try {
    if (b.action === "send") return await send(u, b.ids, b.msg, b.label);
    if (b.action === "send_phone") return await sendPhone(u, b);
    if (b.action === "template_save" || b.action === "template_delete") {
      if (u.role !== "admin") return json({ ok: false, error: "შაბლონებს მხოლოდ ადმინი ცვლის" }, 403);
      return b.action === "template_save" ? await templateSave(u, b) : await templateDelete(u, b);
    }
    return json({ ok: false, error: "უცნობი მოქმედება" }, 400);
  } catch (e) {
    console.log("sms error:", e.message);
    return json({ ok: false, error: "შეცდომა: " + e.message.slice(0, 200) }, 500);
  }
};
