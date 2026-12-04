#!/usr/bin/env node
/**
 * Self-test for the Follow Up Boss webhook signature check + auth decision.
 * No network, CRM key, or real payload needed.
 *
 *   npm run fub:test
 *
 * The signing key and body below are MADE UP. This repo is public: never paste a
 * real X-System-Key or a real FUB delivery here.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  hmacHex,
  checkFubSignature,
  decideFubAuth,
} from "../../src/lib/fub/webhookAuth.ts";

let passed = 0;
const ok = (name, cond) => {
  assert.ok(cond, name);
  passed++;
  console.log("  ✓", name);
};

const KEY = "test-system-key-ABC123";
const BODY = JSON.stringify({ event: "peopleCreated", resourceIds: [42] });
const base64 = Buffer.from(BODY, "utf8").toString("base64");
const hex = (msg) => createHmac("sha256", KEY).update(msg, "utf8").digest("hex");

// ---- checkFubSignature ------------------------------------------------------------
console.log("checkFubSignature — accepts either construction, keyed by X-System-Key:");
const sigB64 = checkFubSignature(BODY, hex(base64), KEY);
ok("valid signature over base64(body) → valid, construction 'base64'", sigB64.valid && sigB64.construction === "base64");
const sigRaw = checkFubSignature(BODY, hex(BODY), KEY);
ok("valid signature over raw body → valid, construction 'raw'", sigRaw.valid && sigRaw.construction === "raw");
ok("hmacHex matches node crypto", hmacHex(KEY, BODY) === hex(BODY));
ok("sha256= prefix is stripped", checkFubSignature(BODY, `sha256=${hex(base64)}`, KEY).valid);
ok("UPPERCASE hex still matches (normalized)", checkFubSignature(BODY, hex(base64).toUpperCase(), KEY).valid);
ok("wrong key → present but invalid", (() => { const s = checkFubSignature(BODY, hex(base64), "other-key"); return s.present && !s.valid; })());
ok("tampered body → invalid", !checkFubSignature(BODY + " ", hex(base64), KEY).valid);
ok("missing header → not present, invalid", (() => { const s = checkFubSignature(BODY, null, KEY); return !s.present && !s.valid; })());
ok("empty header → not present", !checkFubSignature(BODY, "   ", KEY).present);
ok("no key configured → present but unverifiable", (() => { const s = checkFubSignature(BODY, hex(base64), undefined); return s.present && !s.valid; })());

// ---- decideFubAuth: strict (enforce) mode -----------------------------------------
console.log("decideFubAuth — strict mode (FUB_WEBHOOK_REQUIRE_SIGNATURE=true) fails closed:");
const valid = { present: true, valid: true, construction: "base64" };
const invalid = { present: true, valid: false };
const absent = { present: false, valid: false };
ok("strict + valid sig → ok via signature", (() => { const d = decideFubAuth({ requireSignature: true, sharedSecretOk: false, signature: valid }); return d.ok && d.via === "signature"; })());
ok("strict + invalid sig → rejected ('invalid signature')", (() => { const d = decideFubAuth({ requireSignature: true, sharedSecretOk: true, signature: invalid }); return !d.ok && d.reason === "invalid signature"; })());
ok("strict + missing sig → rejected ('signature required')", (() => { const d = decideFubAuth({ requireSignature: true, sharedSecretOk: true, signature: absent }); return !d.ok && d.reason === "signature required"; })());
ok("strict: shared secret alone is NOT enough", !decideFubAuth({ requireSignature: true, sharedSecretOk: true, signature: absent }).ok);

// ---- decideFubAuth: default (observe) mode ----------------------------------------
console.log("decideFubAuth — default mode keeps deliveries flowing (safe rollout):");
ok("default + shared secret, no sig → ok via shared-secret", (() => { const d = decideFubAuth({ requireSignature: false, sharedSecretOk: true, signature: absent }); return d.ok && d.via === "shared-secret"; })());
ok("default + shared secret + PRESENT-INVALID sig → still ok (not blocked)", (() => { const d = decideFubAuth({ requireSignature: false, sharedSecretOk: true, signature: invalid }); return d.ok && d.via === "shared-secret"; })());
ok("default + valid sig, no shared secret → ok via signature", (() => { const d = decideFubAuth({ requireSignature: false, sharedSecretOk: false, signature: valid }); return d.ok && d.via === "signature"; })());
ok("default + nothing → rejected ('unauthorized')", (() => { const d = decideFubAuth({ requireSignature: false, sharedSecretOk: false, signature: absent }); return !d.ok && d.reason === "unauthorized"; })());

console.log(`\nfub selftest: ${passed} checks passed`);
