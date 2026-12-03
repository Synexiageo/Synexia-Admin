// კონსოლი → CRM. 5 წუთში ერთხელ console.joinshift.com-ის v2 feed-ებს კითხულობს
// და ბაზაში წერს (SQL 63), რომ ფაილის ხელით ატვირთვა აღარ იყოს საჭირო.
//
//   • users    — „როგორ გამოიყურება ახლა": საათში ერთხელ თავიდან ბოლომდე იკითხება
//                (მთელი სია ~14 წამია — ყოველ გაშვებაზე სესიებს დროს აღარ უტოვებდა)
//                → console_users (registered_at, status, phone…);
//   • sessions — „რა მოხდა cursor-ის შემდეგ": მხოლოდ ახალი სესიები
//                → console_sessions (duration_seconds, accepted_seconds). cursor console_feed_state-შია,
//                ამიტომ პირველი გაშვებები ისტორიას ნაწილ-ნაწილ ავსებს.
//
// სტრიქონი მთლიანად `data` (jsonb) სვეტში ინახება: კონსოლი ველებს წინასწარი
// გაფრთხილების გარეშე ამატებს და არცერთი არ უნდა დაიკარგოს.
//
// ბმებს (ოპერატორი ↔ ანკეტა ↔ ლიდი) ცალკე ფუნქცია ითვლის — console-match.mjs.
//
// ENV: SHIFT_CONSOLE_TOKEN — console.joinshift.com/api-tokens (shift_…; mops_ არ ვარგა)
//      SB_SERVICE_KEY
// ⚠️ ტოკენი მხოლოდ კონსოლს ეგზავნება. კონსოლი ნებისმიერ ზედმეტ query პარამეტრზე
//    400 invalid_environment-ს აბრუნებს — cursor-ის გარდა არაფერი დაამატო.

import { sbTable } from "../lib/bot.mjs";
import { createHash } from "node:crypto";

export const config = { schedule: "*/5 * * * *" };

const BASE = "https://console.joinshift.com/api/v2/exports";
const BUDGET_MS = 20_000;    // დაგეგმილ ფუნქციას 30 წამი აქვს — მარაგით ვჩერდებით
const USERS_EVERY_MS = 55 * 60_000;   // users feed — საათში ერთხელ
const MAX_CALLS = 24;        // კონსოლის ლიმიტი 30 გამოძახებაა წუთში ერთ ტოკენზე
const CHUNK = 500;

class Stop extends Error {}  // დრო ან ლიმიტი ამოიწურა — შემდეგი გაშვება გააგრძელებს

const hash = (o) => createHash("sha1").update(JSON.stringify(o)).digest("hex");
const pick = (o, keys) => { for (const k of keys) if (o?.[k] != null && o[k] !== "") return String(o[k]); return null; };

// feed-ის სტრიქონი → ბაზის სტრიქონი. რაც CRM-ს ეკრანზე სჭირდება, ცალკე სვეტებშია
// (ძიება და ჯამები jsonb-ზე ნელია); დანარჩენი ველები data-შია ხელუხლებლად.
const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
const str = (v) => (v == null || v === "" ? null : String(v));

const FEEDS = {
  users: {
    table: "console_users", incremental: false,
    // სრული სია საათში ერთხელ საკმარისია; დანარჩენ გაშვებებზე დრო სესიებს რჩება
    due: async () => {
      const st = (await sbTable("console_feed_state?feed=eq.users&select=last_run"))?.[0];
      return !st?.last_run || Date.now() - new Date(st.last_run).getTime() > USERS_EVERY_MS;
    },
    row: (r) => ({
      id: pick(r, ["user_id", "id"]) || hash(r), data: r,
      first_name: str(r.first_name), last_name: str(r.last_name), phone: str(r.phone),
      gm_code: str(r.current_gm_code), status: str(r.status), lifecycle_stage: str(r.lifecycle_stage),
      registered_at: str(r.registered_at), first_login_at: str(r.first_login_at), last_seen_at: str(r.last_seen_at),
    }),
  },
  sessions: {
    table: "console_sessions", incremental: true,
    row: (r) => ({
      id: pick(r, ["session_id", "id"]) || hash(r), user_id: str(r.user_id), data: r,
      recorded_at: str(r.recorded_at), status: str(r.status),
      duration_seconds: num(r.duration_seconds), accepted_seconds: num(r.accepted_seconds),
    }),
  },
};

async function page(feed, cursor, token) {
  const url = `${BASE}/${feed}` + (cursor ? `?cursor=${encodeURIComponent(cursor)}` : "");
  const r = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { /* JSON არ არის */ }
  if (r.status === 429) throw new Stop(`rate_limited (Retry-After ${r.headers.get("retry-after") || "?"} წმ)`);
  if (!r.ok) {
    const e = new Error(`${feed} → ${r.status} ${j?.error || text.slice(0, 200)}`);
    e.code = j?.error;
    throw e;
  }
  return j || {};
}

async function upsert(table, rows, syncedAt) {
  const uniq = [...new Map(rows.map(x => [x.id, { ...x, synced_at: syncedAt }])).values()];
  for (let i = 0; i < uniq.length; i += CHUNK) {
    await sbTable(`${table}?on_conflict=id`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify(uniq.slice(i, i + CHUNK)),
    });
  }
  return uniq.length;
}

const saveState = (feed, body) =>
  sbTable("console_feed_state?on_conflict=feed", {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ feed, ...body, last_run: new Date().toISOString() }),
  });

async function syncFeed(feed, token, ctx) {
  const def = FEEDS[feed];
  const st = (await sbTable(`console_feed_state?feed=eq.${feed}&select=cursor,rows_total`))?.[0] || {};
  // სიას (users) ყოველთვის თავიდან ვკითხულობთ; მოვლენებს — შენახული cursor-იდან
  let cursor = def.incremental ? (st.cursor || null) : null;
  let total = Number(st.rows_total) || 0, got = 0, more = true, asOf = null;
  const startedAt = new Date().toISOString();

  try {
    while (more) {
      if (Date.now() - ctx.t0 > BUDGET_MS || ctx.calls >= MAX_CALLS) throw new Stop("დრო ამოიწურა");
      ctx.calls++;
      const j = await page(feed, cursor, token);
      const rows = Array.isArray(j.data) ? j.data : [];
      if (rows.length) got += await upsert(def.table, rows.map(def.row), startedAt);
      asOf = j.as_of || asOf;
      more = !!j.has_more && !!j.next_cursor;
      if (j.next_cursor) cursor = j.next_cursor;
      // cursor ყოველი გვერდის შემდეგ ინახება — გაწყვეტილი გაშვება იქიდან გრძელდება
      if (def.incremental) await saveState(feed, { cursor, as_of: asOf, rows_total: total + got, last_error: null });
    }
    if (!def.incremental) {
      await saveState(feed, { cursor: null, as_of: asOf, rows_total: got, last_error: null });
    }
    return `${feed}=${got}`;
  } catch (e) {
    // შეცვლილი ან სხვა feed-ის cursor: კონსოლი თავიდან დაწყებას ითხოვს. ჩაწერა upsert-ია, დუბლი არ გაჩნდება.
    const reset = e.code === "invalid_cursor" && def.incremental;
    // შეწყვეტილი სრული სია „წაკითხულად" არ ითვლება — last_run არ იცვლება და შემდეგი გაშვება თავიდან ცდის
    if (def.incremental || !(e instanceof Stop)) await saveState(feed, {
      ...(def.incremental ? { rows_total: total + got } : {}),
      ...(reset ? { cursor: null, rows_total: 0 } : {}),
      last_error: e instanceof Stop ? null : String(e.message).slice(0, 400),
    }).catch(() => {});
    if (e instanceof Stop) { ctx.stopped = e.message; return `${feed}=${got}+`; }
    throw e;
  }
}

export async function runConsoleSync({ forceUsers = false } = {}) {
  const token = process.env.SHIFT_CONSOLE_TOKEN;
  if (!token || !process.env.SB_SERVICE_KEY) return "console-sync: ENV ჯერ არ არის — არაფერს ვკითხულობ";

  const ctx = { t0: Date.now(), calls: 0, stopped: null };
  const out = [];
  for (const feed of Object.keys(FEEDS)) {
    if (ctx.stopped) break;
    try {
      if (FEEDS[feed].due && !forceUsers && !(await FEEDS[feed].due())) { out.push(`${feed}=skip`); continue; }
      out.push(await syncFeed(feed, token, ctx));
    }
    catch (e) { out.push(`${feed}: ⚠ ${e.message}`); console.error("console-sync:", e.message); }
  }
  return `console-sync: ${out.join(" ")}${ctx.stopped ? ` (${ctx.stopped})` : ""}`;
}

export default async () => {
  let msg;
  try { msg = await runConsoleSync(); }
  catch (e) { msg = "console-sync: " + e.message; }
  console.log(msg);
  return new Response("ok");
};
