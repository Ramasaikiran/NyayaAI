// Edge Function: POST /razorpay {request_id}  -> creates order. POST /razorpay?webhook=1 -> verifies webhook.
// Secrets: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET. Test mode first.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.4";
const url = Deno.env.get("SUPABASE_URL")!, anon = Deno.env.get("SUPABASE_ANON_KEY")!, svc = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
Deno.serve(async (req) => {
  const admin = createClient(url, svc);
  if (new URL(req.url).searchParams.get("webhook")) {
    const raw = await req.text();
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(Deno.env.get("RAZORPAY_WEBHOOK_SECRET")!), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const sig = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
    const given = req.headers.get("x-razorpay-signature") ?? "";
    // Constant-time compare: Web Crypto has no built-in for this, so walk every byte
    // regardless of an early mismatch, rather than short-circuiting with !== / ===.
    const timingSafeEqual = (a: string, b: string) => {
      const maxLen = Math.max(a.length, b.length);
      let diff = a.length === b.length ? 0 : 1;
      for (let i = 0; i < maxLen; i++) {
        diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
      }
      return diff === 0;
    };
    if (!timingSafeEqual(sig, given)) return new Response("bad signature", { status: 400 });
    const ev = JSON.parse(raw);
    if (ev.event === "payment.captured") {
      const orderId = ev.payload.payment.entity.order_id;
      const { data: p } = await admin.from("payments").select("request_id").eq("razorpay_order_id", orderId).single();
      if (p) await admin.from("requests").update({ status: "paid" }).eq("id", p.request_id);
    }
    return new Response("ok");
  }
  const user = createClient(url, anon, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
  const { data: u } = await user.auth.getUser();
  if (!u?.user) return new Response("unauthorized", { status: 401 });
  const { request_id } = await req.json();
  const { data: r } = await user.from("requests").select("id,status").eq("id", request_id).single(); // RLS: must be a party
  const { data: q } = await user.from("quotes").select("fee_paise,travel_paise,stay_paise").eq("request_id", request_id).order("created_at", { ascending: false }).limit(1).single();
  if (!r || !q || r.status !== "accepted") return new Response("request not payable", { status: 400 });
  const amount = Number(q.fee_paise) + Number(q.travel_paise) + Number(q.stay_paise); // computed server-side, never from client
  const res = await fetch("https://api.razorpay.com/v1/orders", { method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Basic " + btoa(`${Deno.env.get("RAZORPAY_KEY_ID")}:${Deno.env.get("RAZORPAY_KEY_SECRET")}`) },
    body: JSON.stringify({ amount, currency: "INR", receipt: request_id.slice(0, 40) }) });
  const o = await res.json();
  if (!res.ok) return new Response("order failed", { status: 502 });
  await admin.from("payments").insert({ request_id, razorpay_order_id: o.id, amount_paise: amount });
  return Response.json({ order_id: o.id, amount, key_id: Deno.env.get("RAZORPAY_KEY_ID") });
});
