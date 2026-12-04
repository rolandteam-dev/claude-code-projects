# Follow Up Boss webhook hardening

The real-time FUB webhook (`/api/webhooks/fub`) keeps the homeowner store and the
seller auto-tag path in sync the moment a contact changes. This note covers how it
authenticates FUB's calls and how to turn on signature enforcement safely.

## Two auth layers

1. **Shared secret** — the registered URL carries `?secret=` (or an
   `Authorization: Bearer` header), matched against `FUB_WEBHOOK_SECRET` (or
   `CRON_SECRET`). Without a configured secret the check can't pass, so the
   endpoint is **never anonymous**. Weakness: the secret rides in the URL, so it
   can land in access logs.
2. **FUB-Signature** — FUB signs every delivery with the registered system's
   **X-System-Key** (`FUB_X_SYSTEM_KEY`) and sends the digest in the
   `FUB-Signature` header. The key never rides in the URL, and the signature proves
   FUB produced *this exact body*. Verified in `src/lib/fub/webhookAuth.ts`
   (HMAC-SHA256, hex).

## Why it ships in "observe" mode first

FUB's exact signature construction isn't in any doc reachable from CI, and
third-party implementations disagree on whether the HMAC is taken over the **raw
body** or its **base64 encoding**. `checkFubSignature` accepts **either** and
reports which matched (`signatureConstruction`) — so one real delivery confirms the
format. Accepting both weakens nothing: both are keyed by the secret system key.

- **Default (observe):** the shared secret stays the gate. The signature is
  computed and surfaced (`auth.signatureValid` / `signatureConstruction` in the
  JSON response; a `console.warn` on a present-but-invalid signature) but is **not
  enforced** — so enabling this can't break live deliveries.
- **Strict (enforce):** set `FUB_WEBHOOK_REQUIRE_SIGNATURE=true`. A valid
  `FUB-Signature` is then **required**; missing or invalid → `401` (fail closed).
  The shared secret alone is no longer sufficient.

## Rollout steps

1. Deploy (observe mode is the default — no env change needed).
2. Make sure `FUB_X_SYSTEM` + `FUB_X_SYSTEM_KEY` are set (required to verify, and
   already required to register webhooks).
3. Trigger or wait for a real FUB delivery. In the response / logs for that call,
   confirm `signatureValid: true` and note `signatureConstruction` (`base64` or
   `raw`). If it's consistently `false`, FUB is using a construction we don't yet
   match — do **not** enforce; capture the raw body + header and compare before
   changing `webhookAuth.ts`.
4. Once real deliveries show `signatureValid: true`, set
   `FUB_WEBHOOK_REQUIRE_SIGNATURE=true` and redeploy to fail closed.
5. Keep `FUB_WEBHOOK_SECRET` set even after enforcing — FUB's registration
   **GET** handshake has no signed body and stays on the shared-secret check.

## Confirm the registered events

`/api/admin/fub-webhook-setup?key=ADMIN_TOKEN` lists what's registered and now
reports `requiredEvents` + `missingEvents`. The seller auto-tag path needs
**`peopleTagsCreated`**; if it's listed as missing, run
`...&action=install`. (Installing requires `FUB_X_SYSTEM` + `FUB_X_SYSTEM_KEY` or
FUB returns `403 X-System-Key header missing`.)

## Test

`npm run fub:test` — unit-tests the signature check (valid/invalid/tampered/missing,
both constructions) and the auth decision in both modes. No network or real key.
