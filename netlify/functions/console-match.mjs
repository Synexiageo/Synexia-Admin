// კონსოლის ბმების დათვლა — 15 წუთში ერთხელ console_rebuild()-ს იძახებს (SQL 64, 66).
//
// ოპერატორი ↔ ანკეტა ↔ ლიდი ბაზაში ითვლება და console_cache-ში ინახება; CRM-ის
// „კონსოლი" ჩანართი მზა შედეგს კითხულობს, რადგან თვითონ დათვლას 6-8 წამი სჭირდება,
// CRM-ის გასაღებს კი მოთხოვნაზე 3 წამი აქვს.
// console-sync.mjs-ისგან ცალკეა, რომ ერთმანეთს 30-წამიან ლიმიტში დრო არ წაართვან.
//
// ENV: SB_SERVICE_KEY

import { sbTable } from "../lib/bot.mjs";

// სინქრონიზაცია :00, :05, :10…-ზე ეშვება — ეს მათ შორის, რომ ერთდროულად არ დაემთხვნენ
export const config = { schedule: "3,18,33,48 * * * *" };

export async function runConsoleMatch() {
  if (!process.env.SB_SERVICE_KEY) return "console-match: ENV ჯერ არ არის";
  try {
    const r = await sbTable("rpc/console_rebuild", { method: "POST", body: "{}" });
    return `console-match: ${r?.busy ? "busy" : (r?.ms ?? "?") + "ms"}`;
  } catch (e) {
    // SQL 66 ჯერ არ გაშვებულა — ფუნქცია არ არსებობს
    if (/PGRST202|Could not find the function/.test(e.message)) return "console-match: SQL 66 ჯერ არ არის";
    throw e;
  }
}

export default async () => {
  let msg;
  try { msg = await runConsoleMatch(); }
  catch (e) { msg = "console-match: ⚠ " + e.message; console.error(msg); }
  console.log(msg);
  return new Response("ok");
};
