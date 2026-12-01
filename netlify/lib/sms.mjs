// CityNet SMS — საერთო ნაწილი: ხელით გაგზავნა (functions/sms.mjs) და
// ავტომატური (functions/sms-auto.mjs) ერთსა და იმავე გზით აგზავნის.
// ENV: CITYNET_SMS_USER, CITYNET_SMS_PASS (Netlify, secret).

const API = "https://sms.citynet.ge/api/v1/send";

export const CODES = {
  "0000": "გაიგზავნა",
  "0001": "IP არ არის დაშვებული",
  "0003": "არასწორი მოთხოვნა",
  "0005": "ცარიელი ტექსტი",
  "0007": "არასწორი ნომერი",
  "0008": "ბალანსი არ კმარა",
  "0009": "დღის ლიმიტი ამოიწურა",
  "0011": "ნომერს SMS-ები აკრძალული აქვს",
};
// ამ პასუხების შემდეგ დანარჩენის გაგზავნას აზრი აღარ აქვს
export const FATAL = new Set(["0001", "0003", "0008", "0009", "net"]);

export const smsConfigured = () => !!(process.env.CITYNET_SMS_USER && process.env.CITYNET_SMS_PASS);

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

// „+995 599 33 00 83" → „995599330083"; მხოლოდ ქართული მობილური
export function msisdn(phone) {
  let d = String(phone || "").replace(/\D/g, "");
  if (d.length === 9) d = "995" + d;
  return /^9955\d{8}$/.test(d) ? d : null;
}

// საქართველოს დრო CRM-ის ჟურნალისთვის (activity_log.timestamp ტექსტია)
export const nowStr = () => new Date(Date.now() + 4 * 3600e3).toISOString().replace("T", " ").slice(0, 16);

const firstName = (n) => String(n || "").trim().split(/\s+/)[0] || "";
// {სახელი} → ლიდის სახელი; სახელი თუ არ აქვს, „მოგესალმებით !" → „მოგესალმებით!"
export const fill = (msg, lead) =>
  msg.replace(/\{სახელი\}/g, firstName(lead.name))
     .replace(/^[\s,]+/, "").replace(/ +([!,.?])/g, "$1").replace(/ {2,}/g, " ").trim();
