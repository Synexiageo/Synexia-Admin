// SMS CityNet-ით (sms.citynet.ge) — CRM-იდან ლიდებისთვის.
//
// ENV (Netlify, secret, მხოლოდ Production): CITYNET_SMS_USER, CITYNET_SMS_PASS
// პაროლი რეპოში და ბრაუზერში არასდროს ხვდება — მხოლოდ ეს ფუნქცია იცნობს.
//
// ჯერ მხოლოდ შემოწმებაა: GET /api/sms?check=1 CityNet-ს არარსებულ ნომერს
// უგზავნის. 0007 = პაროლი და IP მიიღო (SMS არ წასულა), 0001 = IP არ უშვებს.

export const config = { path: "/api/sms" };

const API = "https://sms.citynet.ge/api/v1/send";

const CODES = {
  "0000": "გაიგზავნა",
  "0001": "IP არ არის დაშვებული",
  "0003": "არასწორი მოთხოვნა (მომხმარებელი/პაროლი?)",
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
  const r = await fetch(API, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const text = (await r.text()).trim();
  const code = text.slice(0, 4);
  return { code, id: text.slice(5) || null, text: CODES[code] || text.slice(0, 200) };
}

const json = (o, status = 200) =>
  new Response(JSON.stringify(o, null, 1), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

export default async (req) => {
  const url = new URL(req.url);
  if (!process.env.CITYNET_SMS_USER || !process.env.CITYNET_SMS_PASS)
    return json({ ok: false, error: "CITYNET_SMS_USER / CITYNET_SMS_PASS არ არის Netlify-ში" }, 500);

  if (url.searchParams.get("check")) {
    const ip = await fetch("https://api.ipify.org").then(r => r.text()).catch(() => null);
    const res = await citynet("995000", "check");
    return json({ ok: res.code === "0007", ip, citynet: res });
  }
  return json({ ok: false, error: "ჯერ მხოლოდ ?check=1" }, 400);
};
