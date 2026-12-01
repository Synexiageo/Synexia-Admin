// SMS CityNet-ით (sms.citynet.ge) — CRM-იდან ლიდებისთვის.
//
// ENV (Netlify, secret, Production): CITYNET_SMS_USER, CITYNET_SMS_PASS, SB_SERVICE_KEY
// პაროლი რეპოში და ბრაუზერში არასდროს ხვდება — მხოლოდ ეს ფუნქცია იცნობს.
// ბაზა: 53-ე SQL (sms_log, sms_templates).
//
// POST /api/sms  { token, action, ... }   token = CRM-ის სესია (crm_whoami)
//   send            { ids:[lead_id…], msg }   ოპერატორი — მხოლოდ ერთი, თავისი ლიდი;
//                                             ადმინი — 25-მდე ერთ მოთხოვნაზე (CRM ნაწილებად აგზავნის)
//   template_save   { id?, title, body }      მხოლოდ ადმინი
//   template_delete { id }                    მხოლოდ ადმინი
// GET  /api/sms?check=1   CityNet-ს არარსებულ ნომერს უგზავნის: 0007 = ყველაფერი რიგზეა.
//
// ტექსტში {სახელი} ლიდის სახელით იცვლება.

import { sbTable } from "../lib/bot.mjs";

export const config = { path: "/api/sms" };

const API = "https://sms.citynet.ge/api/v1/send";
const MAX_PER_CALL = 25;       // Netlify-ის ფუნქციას 10 წამი აქვს
const AGENT_DAILY = 40;        // ოპერატორის დღის ლიმიტი — ხარჯის დაზღვევა
const MAX_LEN = 480;           // ~7 ქართული SMS

const CODES = {
  "0000": "გაიგზავნა",
  "0001": "IP არ არის დაშვებული",
  "0003": "არასწორი მოთხოვნა",
  "0005": "ცარიელი ტექსტი",
  "0007": "არასწორი ნომერი",
  "0008": "ბალანსი არ კმარა",
  "0009": "დღის ლიმიტი ამოიწურა",
  "0011": "ნომერს SMS-ები აკრძალული აქვს",
};

export async function citynet(num, msg) {
  const body = new URLSearchParams({
    username: process.env.CITYNET_SMS_USER || "",
    password: process.env.CITYNET_SMS_PASS || "",
    num, msg, utf: "1",
  });
  try {
    const r = await fetch(API, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    const text = (await r.text()).trim();
    const code = text.slice(0, 4);
    return { code, id: text.slice(5) || null, text: CODES[code] || text.slice(0, 200) };
  } catch (e) {
    return { code: "net", id: null, text: "CityNet არ პასუხობს" };
  }
}

const json = (o, status = 200) =>
  new Response(JSON.stringify(o, null, 1), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

// „+995 599 33 00 83" → „995599330083"; მხოლოდ ქართული მობილური
function msisdn(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length === 9) d = "995" + d;
  return /^9955\d{8}$/.test(d) ? d : null;
}

// საქართველოს დრო CRM-ის ჟურნალისთვის (activity_log.timestamp ტექსტია)
const nowStr = () => new Date(Date.now() + 4 * 3600e3).toISOString().replace("T", " ").slice(0, 16);
const todayTbilisi = () => new Date(new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10) + "T00:00:00+04:00").toISOString();

const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";
const fill = (msg, lead) =>
  msg.replace(/\{სახელი\}/g, firstName(lead.name)).replace(/ +([!,.?])/g, "$1").replace(/ {2,}/g, " ").trim();

async function whoami(token) {
  if (!token) return null;
  try {
    const u = await sbTable("rpc/crm_whoami", { method: "POST", body: JSON.stringify({ p_token: token }) });
    return u && u.username && !u.disabled ? u : null;
  } catch { return null; }
}

async function send(u, ids, msg) {
  const admin = u.role === "admin";
  ids = [...new Set((ids || []).map(String))].filter(Boolean);
  msg = String(msg || "").trim();
  if (!ids.length) return json({ ok: false, error: "ლიდი არ არის არჩეული" }, 400);
  if (!msg) return json({ ok: false, error: "ტექსტი ცარიელია" }, 400);
  if (msg.length > MAX_LEN) return json({ ok: false, error: `ტექსტი ძალიან გრძელია (${MAX_LEN}-მდე)` }, 400);
  if (!admin && ids.length > 1) return json({ ok: false, error: "მასობრივი გაგზავნა მხოლოდ ადმინს შეუძლია" }, 403);
  if (ids.length > MAX_PER_CALL) return json({ ok: false, error: `ერთ ჯერზე ${MAX_PER_CALL}-მდე` }, 400);

  if (!admin) {
    const today = await sbTable(`sms_log?select=id&sent_by=eq.${encodeURIComponent(u.username)}&created_at=gte.${todayTbilisi()}&limit=${AGENT_DAILY}`);
    if ((today || []).length >= AGENT_DAILY)
      return json({ ok: false, error: `დღის ლიმიტი (${AGENT_DAILY} SMS) ამოიწურა` }, 429);
  }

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
    if (sentRecently.has(`${id}\n${text}`)) { results.push({ id, ok: false, reason: "ეს ტექსტი ახლახან გაეგზავნა" }); continue; }
    queue.push({ l, num, text });
  }

  // 5 ერთდროულად — CityNet-ს არ ვტვირთავთ და 10 წამშიც ვეტევით
  const logRows = [], actRows = [];
  for (let i = 0; i < queue.length; i += 5) {
    await Promise.all(queue.slice(i, i + 5).map(async ({ l, num, text }) => {
      const r = await citynet(num, text);
      const ok = r.code === "0000";
      results.push({ id: l.id, ok, reason: ok ? null : r.text });
      logRows.push({ lead_id: l.id, phone: num, msg: text, sent_by: u.username, code: r.code, message_id: r.id, ok });
      if (ok) actRows.push({ timestamp: nowStr(), username: u.username, display_name: u.display_name,
                             action: "SMS", lead_id: l.id, detail: text });
    }));
    // ბალანსი/ლიმიტი ამოიწურა — დანარჩენს აზრი აღარ აქვს
    if (results.some(r => r.reason === CODES["0008"] || r.reason === CODES["0009"] || r.reason === CODES["0001"])) {
      for (const q of queue.slice(i + 5)) results.push({ id: q.l.id, ok: false, reason: "შეჩერდა" });
      break;
    }
  }

  if (logRows.length) await sbTable("sms_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(logRows) });
  if (actRows.length) await sbTable("activity_log", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify(actRows) }).catch(() => {});

  const sent = results.filter(r => r.ok).length;
  return json({ ok: true, sent, failed: results.length - sent, results });
}

async function templateSave(u, b) {
  const title = String(b.title || "").trim().slice(0, 80);
  const body = String(b.body || "").trim().slice(0, MAX_LEN);
  if (!title || !body) return json({ ok: false, error: "სათაური და ტექსტი ორივე საჭიროა" }, 400);
  const row = { title, body, updated_by: u.username, updated_at: new Date().toISOString() };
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
  if (!process.env.CITYNET_SMS_USER || !process.env.CITYNET_SMS_PASS)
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
    if (b.action === "send") return await send(u, b.ids, b.msg);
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
