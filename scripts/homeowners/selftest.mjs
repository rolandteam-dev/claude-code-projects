#!/usr/bin/env node
/**
 * Self-test for the Homeowner Engine's send gate. No database, no Follow Up
 * Boss key, no Resend key, and no network: every assertion below is reached
 * before any sender would touch the wire.
 *
 *   npm run homeowners:test
 *
 * What it pins down, and why:
 *
 * 1. The CAN-SPAM postal address has NO fallback. It used to default to the
 *    office street address, which fails in the one direction that matters: the
 *    lease ends, the env var is still unset, and every email keeps printing an
 *    address the team no longer occupies. The regression guard here asserts the
 *    old street address can never reappear from code.
 * 2. A missing postal address BLOCKS the send rather than dropping a footer
 *    line, because a commercial email without a physical address is not a send
 *    we are allowed to make.
 */
import assert from "node:assert/strict";
import {
  postalAddress,
  postalAddressBlock,
  footerAddress,
  POSTAL_ADDRESS_MISSING,
} from "../../src/lib/homeowners/brand.ts";
import { sendBlock } from "../../src/lib/homeowners/email.ts";
import { site } from "../../src/lib/site.ts";

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
  } catch (e) {
    console.error(`FAIL ${name}\n`, e);
    process.exitCode = 1;
  }
}

/** Run fn with exactly the given homeowner env, restoring whatever was there. */
function withEnv(env, fn) {
  const keys = ["HOMEOWNER_POSTAL_ADDRESS", "POSTAL_ADDRESS", "HOMEOWNER_EMAIL_ENABLED"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const ADDRESS = "PO Box 12345, Las Vegas, NV 89199";

/* ------------------------------------------------------- postal address */
test("reads HOMEOWNER_POSTAL_ADDRESS", () => {
  withEnv({ HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () => {
    assert.equal(postalAddress(), ADDRESS);
    assert.equal(postalAddressBlock(), null);
    assert.equal(footerAddress(), ADDRESS);
  });
});

test("falls back to the shared POSTAL_ADDRESS, and the homeowner var wins", () => {
  withEnv({ POSTAL_ADDRESS: ADDRESS }, () => assert.equal(postalAddress(), ADDRESS));
  withEnv({ POSTAL_ADDRESS: "shared", HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () =>
    assert.equal(postalAddress(), ADDRESS)
  );
});

test("trims, and whitespace alone is not an address", () => {
  withEnv({ HOMEOWNER_POSTAL_ADDRESS: `  ${ADDRESS}  ` }, () => assert.equal(postalAddress(), ADDRESS));
  withEnv({ HOMEOWNER_POSTAL_ADDRESS: "   " }, () => {
    assert.equal(postalAddress(), "");
    assert.equal(postalAddressBlock(), POSTAL_ADDRESS_MISSING);
  });
});

test("REGRESSION: unset means empty — never the office street address", () => {
  withEnv({}, () => {
    assert.equal(postalAddress(), "", "an unset postal address must not fall back to anything");
    assert.equal(postalAddressBlock(), POSTAL_ADDRESS_MISSING);
    // The specific failure this guards: the old code interpolated site.ts's
    // street address, so a stale lease would have been mailed out silently.
    assert.ok(
      !postalAddress().includes(site.address.streetAddress),
      "the office street address must never be the postal-address fallback"
    );
    assert.ok(!footerAddress().includes(site.address.streetAddress));
  });
});

test("a preview with no address renders a loud placeholder, not a missing line", () => {
  withEnv({}, () => assert.equal(footerAddress(), "[POSTAL ADDRESS NOT SET]"));
});

/* ------------------------------------------------------------ send gate */
test("the master switch still blocks everything", () => {
  withEnv({ HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () => {
    const blocked = sendBlock();
    assert.ok(blocked, "sending must be off unless HOMEOWNER_EMAIL_ENABLED is exactly \"true\"");
    assert.match(blocked.reason, /HOMEOWNER_EMAIL_ENABLED/);
  });
  withEnv({ HOMEOWNER_POSTAL_ADDRESS: ADDRESS, HOMEOWNER_EMAIL_ENABLED: "TRUE" }, () =>
    assert.ok(sendBlock(), "only the exact string \"true\" enables sending")
  );
});

test("sending enabled but no postal address is BLOCKED, with the reason", () => {
  withEnv({ HOMEOWNER_EMAIL_ENABLED: "true" }, () => {
    const blocked = sendBlock();
    assert.ok(blocked, "a commercial send with no physical postal address must not go out");
    assert.equal(blocked.sent, false);
    assert.equal(blocked.reason, POSTAL_ADDRESS_MISSING);
  });
});

test("switch on and address set: the gate opens", () => {
  withEnv({ HOMEOWNER_EMAIL_ENABLED: "true", HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () =>
    assert.equal(sendBlock(), null)
  );
});

console.log(`${passed} passed${process.exitCode ? ", some FAILED" : ""}`);
