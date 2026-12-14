
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json"
    }
  });
}

async function hmacSHA256(secret, message) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(message)
  );

  return [...new Uint8Array(signature)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return response({ error: "Method not allowed" }, 405);
    }

    if (!env.RAZORPAY_KEY_ID || !env.RAZORPAY_KEY_SECRET) {
      return response({ error: "Payment backend is not configured" }, 500);
    }

    const url = new URL(request.url);

    try {
      const body = await request.json();

      if (url.pathname === "/create-order") {
        const amount = Number(body.amount);

        if (!Number.isSafeInteger(amount) || amount < 100) {
          return response({ error: "Invalid amount" }, 400);
        }

        const auth = btoa(
          `${env.RAZORPAY_KEY_ID}:${env.RAZORPAY_KEY_SECRET}`
        );

        const result = await fetch(
          "https://api.razorpay.com/v1/orders",
          {
            method: "POST",
            headers: {
              "Authorization": `Basic ${auth}`,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              amount,
              currency: "INR",
              receipt: `aw_${Date.now()}`
            })
          }
        );

        const data = await result.json();

        if (!result.ok) {
          return response({ error: "Razorpay order creation failed" }, 400);
        }

        return response({
          id: data.id,
          amount: data.amount,
          currency: data.currency,
          key_id: env.RAZORPAY_KEY_ID
        });
      }

      if (url.pathname === "/verify-payment") {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;

        if (
          !razorpay_order_id ||
          !razorpay_payment_id ||
          !razorpay_signature
        ) {
          return response({ error: "Missing payment details" }, 400);
        }

        const expected = await hmacSHA256(
          env.RAZORPAY_KEY_SECRET,
          `${razorpay_order_id}|${razorpay_payment_id}`
        );

        if (expected !== razorpay_signature) {
          return response({ verified: false, error: "Invalid signature" }, 400);
        }

        return response({ verified: true });
      }

      return response({ error: "Route not found" }, 404);
    } catch {
      return response({ error: "Invalid request" }, 400);
    }
  }
};
