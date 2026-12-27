/**
 * Akash Wholesale — WhatsApp OTP login backend.
 *
 * Deploy only after setting the documented Firebase secrets and confirming
 * the approved Meta Authentication template. No secrets belong in this file.
 */
const crypto = require("node:crypto");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, Timestamp, FieldValue } = require("firebase-admin/firestore");

initializeApp();
const db = getFirestore();

const WA_ACCESS_TOKEN = defineSecret("WHATSAPP_ACCESS_TOKEN");
const WA_PHONE_NUMBER_ID = defineSecret("WHATSAPP_PHONE_NUMBER_ID");
const WA_TEMPLATE_NAME = defineSecret("WHATSAPP_TEMPLATE_NAME");
const WA_TEMPLATE_LANGUAGE = defineSecret("WHATSAPP_TEMPLATE_LANGUAGE");
const OTP_HASH_SECRET = defineSecret("OTP_HASH_SECRET");

const REGION = "asia-south1";
const OTP_TTL_MS = 5 * 60 * 1000;
const SEND_COOLDOWN_MS = 60 * 1000;
const SEND_WINDOW_MS = 15 * 60 * 1000;
const MAX_SENDS_PER_WINDOW = 3;
const MAX_VERIFY_ATTEMPTS = 5;

function normalizeIndianMobile(value) {
  const digits = String(value || "").replace(/\D/g, "");
  const ten = digits.length === 12 && digits.startsWith("91") ? digits.slice(2) : digits;
  if (!/^[6-9]\d{9}$/.test(ten)) {
    throw new HttpsError("invalid-argument", "Enter a valid 10-digit Indian mobile number.");
  }
  return ten;
}

function opaqueId(value) {
  // Phone numbers have a small search space; use a keyed HMAC rather than a
  // plain hash so leaked Firestore document IDs cannot be reversed by guessing.
  return crypto.createHmac("sha256", OTP_HASH_SECRET.value()).update(value).digest("hex");
}

function otpDigest(phone, challengeId, code) {
  return crypto.createHmac("sha256", OTP_HASH_SECRET.value())
    .update(phone + ":" + challengeId + ":" + code)
    .digest("hex");
}

async function findExistingCustomer(phone) {
  const snap = await db.collection("customerProfiles").where("mobile", "==", phone).limit(2).get();
  if (snap.empty) return null;
  if (snap.size !== 1) {
    throw new HttpsError("failed-precondition", "This mobile number is linked to more than one customer profile. Please contact support.");
  }
  const profile = snap.docs[0];
  return { uid: profile.id, profile: profile.data() };
}

async function sendMetaOtp(phone, code) {
  const version = "v27.0";
  const url = "https://graph.facebook.com/" + version + "/" + WA_PHONE_NUMBER_ID.value() + "/messages";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + WA_ACCESS_TOKEN.value(),
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "91" + phone,
      type: "template",
      template: {
        name: WA_TEMPLATE_NAME.value(),
        language: { code: WA_TEMPLATE_LANGUAGE.value() },
        components: [
          {
            type: "body",
            parameters: [{ type: "text", text: code }]
          },
          {
            type: "button",
            sub_type: "url",
            index: "0",
            parameters: [{ type: "text", text: code }]
          }
        ]
      }
    })
  });

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    // Do not log access tokens, phone numbers, or OTPs.
    console.error("Meta WhatsApp API rejected OTP send", {
      status: response.status,
      errorCode: result && result.error && result.error.code
    });
    throw new HttpsError("unavailable", "WhatsApp OTP could not be sent. Please try again later.");
  }
  return result;
}

exports.sendWhatsAppLoginOtp = onCall({
  region: REGION,
  secrets: [WA_ACCESS_TOKEN, WA_PHONE_NUMBER_ID, WA_TEMPLATE_NAME, WA_TEMPLATE_LANGUAGE, OTP_HASH_SECRET],
  enforceAppCheck: false,
  maxInstances: 5
}, async (request) => {
  const phone = normalizeIndianMobile(request.data && request.data.mobile);
  const customer = await findExistingCustomer(phone);

  // Avoid revealing whether a phone number has an account. Return an opaque
  // challenge ID either way; for unknown numbers no challenge document is created.
  if (!customer) return { ok: true, challengeId: crypto.randomUUID(), expiresInSeconds: OTP_TTL_MS / 1000 };

  const phoneKey = opaqueId(phone);
  const rateRef = db.collection("waOtpRateLimits").doc(phoneKey);
  const now = Date.now();

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(rateRef);
    const data = snap.exists ? snap.data() : {};
    const lastSentAt = data.lastSentAt && data.lastSentAt.toMillis ? data.lastSentAt.toMillis() : 0;
    const windowStart = data.windowStart && data.windowStart.toMillis ? data.windowStart.toMillis() : 0;
    const sends = windowStart && now - windowStart < SEND_WINDOW_MS ? Number(data.sends || 0) : 0;
    if (lastSentAt && now - lastSentAt < SEND_COOLDOWN_MS) {
      throw new HttpsError("resource-exhausted", "Please wait one minute before requesting another OTP.");
    }
    if (sends >= MAX_SENDS_PER_WINDOW) {
      throw new HttpsError("resource-exhausted", "Too many OTP requests. Please try again after 15 minutes.");
    }
    tx.set(rateRef, {
      lastSentAt: Timestamp.fromMillis(now),
      windowStart: Timestamp.fromMillis(sends ? windowStart : now),
      sends: sends + 1,
      updatedAt: FieldValue.serverTimestamp()
    }, { merge: true });
  });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const challengeId = crypto.randomUUID();
  const challengeRef = db.collection("waOtpChallenges").doc(challengeId);
  await challengeRef.set({
    uid: customer.uid,
    phoneHash: phoneKey,
    codeHash: otpDigest(phone, challengeId, code),
    attempts: 0,
    createdAt: FieldValue.serverTimestamp(),
    expiresAt: Timestamp.fromMillis(now + OTP_TTL_MS),
    consumed: false
  });

  try {
    await sendMetaOtp(phone, code);
  } catch (error) {
    await challengeRef.delete().catch(() => {});
    throw error;
  }

  return { ok: true, challengeId, expiresInSeconds: OTP_TTL_MS / 1000 };
});

exports.verifyWhatsAppLoginOtp = onCall({
  region: REGION,
  secrets: [OTP_HASH_SECRET],
  enforceAppCheck: false,
  maxInstances: 5
}, async (request) => {
  const phone = normalizeIndianMobile(request.data && request.data.mobile);
  const challengeId = String(request.data && request.data.challengeId || "");
  const code = String(request.data && request.data.otp || "").replace(/\s/g, "");
  if (!/^[0-9a-f-]{36}$/i.test(challengeId) || !/^\d{6}$/.test(code)) {
    throw new HttpsError("invalid-argument", "Enter the six-digit OTP.");
  }

  const challengeRef = db.collection("waOtpChallenges").doc(challengeId);
  const expectedPhoneHash = opaqueId(phone);
  let verifiedUid = null;

  const outcome = await db.runTransaction(async (tx) => {
    const snap = await tx.get(challengeRef);
    if (!snap.exists) return { error: "expired" };
    const data = snap.data();
    if (data.consumed || !data.expiresAt || data.expiresAt.toMillis() <= Date.now()) {
      tx.delete(challengeRef);
      return { error: "expired" };
    }
    if (data.phoneHash !== expectedPhoneHash) return { error: "phone" };
    if (Number(data.attempts || 0) >= MAX_VERIFY_ATTEMPTS) {
      tx.delete(challengeRef);
      return { error: "locked" };
    }

    const supplied = otpDigest(phone, challengeId, code);
    const expected = Buffer.from(String(data.codeHash || ""), "hex");
    const actual = Buffer.from(supplied, "hex");
    const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    if (!matches) {
      tx.update(challengeRef, { attempts: FieldValue.increment(1) });
      return { error: "incorrect" };
    }
    tx.delete(challengeRef);
    return { uid: data.uid };
  });

  if (outcome.error === "expired") throw new HttpsError("deadline-exceeded", "OTP expired. Request a new code.");
  if (outcome.error === "phone") throw new HttpsError("permission-denied", "This OTP does not match the mobile number.");
  if (outcome.error === "locked") throw new HttpsError("resource-exhausted", "Too many incorrect attempts. Request a new OTP.");
  if (outcome.error === "incorrect") throw new HttpsError("permission-denied", "Incorrect OTP. Please check and try again.");
  verifiedUid = outcome.uid;

  if (!verifiedUid) throw new HttpsError("internal", "Could not verify this login.");
  const token = await getAuth().createCustomToken(verifiedUid);
  return { ok: true, customToken: token };
});
