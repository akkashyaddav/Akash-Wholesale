# WhatsApp OTP backend (staging branch)

This is a staging-only WhatsApp OTP login integration for existing Akash Wholesale customer accounts. The OTP UI is wired on the `feature/meta-whatsapp-otp` branch only; the live GitHub Pages website and its default branch are unchanged.

## What it does

- Sends an approved Meta WhatsApp Authentication template with a Copy Code OTP button.
- Only sends to a mobile number already present in exactly one `customerProfiles` document.
- Stores only an HMAC of the OTP, with a five-minute expiry and five verification attempts.
- Applies a one-minute resend cooldown and a maximum of three sends per 15-minute window per phone.
- On successful verification, returns a Firebase custom token for the existing customer UID. The frontend must exchange it with Firebase `signInWithCustomToken`.

## Required Firebase secrets

Set these in the Firebase project before deployment. Never put their values in GitHub or chat:

- `WHATSAPP_ACCESS_TOKEN` — Meta permanent/system-user access token with WhatsApp messaging permission.
- `WHATSAPP_PHONE_NUMBER_ID` — Meta Cloud API sender Phone Number ID (not the visible phone number and not the WABA ID).
- `WHATSAPP_TEMPLATE_NAME` — exact approved Authentication template name.
- `WHATSAPP_TEMPLATE_LANGUAGE` — exact approved locale, for example `en_US`.
- `OTP_HASH_SECRET` — a long random secret used only to hash OTPs.

## Deploy checklist

1. Confirm the Meta template is **APPROVED**, category **AUTHENTICATION**, with an **OTP / COPY_CODE** button.
2. Confirm the Cloud API sender number is active and can send messages.
3. Configure the five secrets using Firebase Secret Manager.
4. Review Firestore security rules and ensure clients cannot read or write `waOtpChallenges` or `waOtpRateLimits`.
5. Deploy Functions to a staging/test Firebase project first and run tests using an existing test customer number.
6. The staging website UI is already wired to call these functions and exchange the returned token with `signInWithCustomToken`; test it only after the backend is deployed to the matching test project.

## Callable functions

- `sendWhatsAppLoginOtp({ mobile: "10-digit-number" })` returns `challengeId` and expiry when an existing customer is found.
- `verifyWhatsAppLoginOtp({ mobile, challengeId, otp })` returns `customToken` on success.

The website integration exists on the staging branch only. Do not merge to the default branch or deploy this backend to production until the template and sender credentials are verified. The project may incur Cloud Functions, Firestore, Secret Manager, and network charges.
