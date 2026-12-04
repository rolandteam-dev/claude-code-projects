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
 * 3. In production, no database means the store FAILS LOUDLY instead of quietly
 *    serving memory. The thing the silent fallback lost was an unsubscribe: the
 *    opt-out lands in a per-instance Map, the instance recycles, and we mail
 *    that person again.
 */
import assert from "node:assert/strict";
import {
  postalAddress,
  postalAddressBlock,
  footerAddress,
  POSTAL_ADDRESS_MISSING,
} from "../../src/lib/homeowners/brand.ts";
import { sendBlock } from "../../src/lib/homeowners/email.ts";
import {
  homeownerStore,
  storeDriver,
  persistenceBlock,
  StoreUnconfiguredError,
  STORE_UNCONFIGURED,
} from "../../src/lib/homeowners/store.ts";
import { site } from "../../src/lib/site.ts";

let passed = 0;
/**
 * Tests are collected and then run one at a time, and both the runner and
 * withEnv await an async body. They have to: withEnv mutates process.env, so
 * two tests in flight at once would read each other's environment, and a
 * try/finally around a function that merely RETURNS a promise restores the env
 * before the body has run. Either mistake makes an async test pass without
 * asserting anything.
 */
const cases = [];
function test(name, fn) {
  cases.push([name, fn]);
}

async function run() {
  for (const [name, fn] of cases) {
    try {
      await fn();
      passed++;
    } catch (e) {
      console.error(`FAIL ${name}\n`, e);
      process.exitCode = 1;
    }
  }
  console.log(`${passed}/${cases.length} passed${process.exitCode ? ", some FAILED" : ""}`);
}

/** Run fn with exactly the given homeowner env, restoring whatever was there. */
async function withEnv(env, fn) {
  const keys = [
    "HOMEOWNER_POSTAL_ADDRESS",
    "POSTAL_ADDRESS",
    "HOMEOWNER_EMAIL_ENABLED",
    "NODE_ENV",
    "HOMEOWNER_STORE",
    "DATABASE_URL",
    "POSTGRES_URL",
    "POSTGRES_DATABASE_URL",
  ];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    for (const [k, v] of Object.entries(env)) process.env[k] = v;
    return await fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const ADDRESS = "PO Box 12345, Las Vegas, NV 89199";

/* ------------------------------------------------------- postal address */
test("reads HOMEOWNER_POSTAL_ADDRESS", async () => {
  await withEnv({ HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () => {
    assert.equal(postalAddress(), ADDRESS);
    assert.equal(postalAddressBlock(), null);
    assert.equal(footerAddress(), ADDRESS);
  });
});

test("falls back to the shared POSTAL_ADDRESS, and the homeowner var wins", async () => {
  await withEnv({ POSTAL_ADDRESS: ADDRESS }, () => assert.equal(postalAddress(), ADDRESS));
  await withEnv({ POSTAL_ADDRESS: "shared", HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () =>
    assert.equal(postalAddress(), ADDRESS)
  );
});

test("trims, and whitespace alone is not an address", async () => {
  await withEnv({ HOMEOWNER_POSTAL_ADDRESS: `  ${ADDRESS}  ` }, () => assert.equal(postalAddress(), ADDRESS));
  await withEnv({ HOMEOWNER_POSTAL_ADDRESS: "   " }, () => {
    assert.equal(postalAddress(), "");
    assert.equal(postalAddressBlock(), POSTAL_ADDRESS_MISSING);
  });
});

test("REGRESSION: unset means empty — never the office street address", async () => {
  await withEnv({}, () => {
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

test("a preview with no address renders a loud placeholder, not a missing line", async () => {
  await withEnv({}, () => assert.equal(footerAddress(), "[POSTAL ADDRESS NOT SET]"));
});

/* ------------------------------------------------------------ send gate */
test("the master switch still blocks everything", async () => {
  await withEnv({ HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () => {
    const blocked = sendBlock();
    assert.ok(blocked, "sending must be off unless HOMEOWNER_EMAIL_ENABLED is exactly \"true\"");
    assert.match(blocked.reason, /HOMEOWNER_EMAIL_ENABLED/);
  });
  await withEnv({ HOMEOWNER_POSTAL_ADDRESS: ADDRESS, HOMEOWNER_EMAIL_ENABLED: "TRUE" }, () =>
    assert.ok(sendBlock(), "only the exact string \"true\" enables sending")
  );
});

test("sending enabled but no postal address is BLOCKED, with the reason", async () => {
  await withEnv({ HOMEOWNER_EMAIL_ENABLED: "true" }, () => {
    const blocked = sendBlock();
    assert.ok(blocked, "a commercial send with no physical postal address must not go out");
    assert.equal(blocked.sent, false);
    assert.equal(blocked.reason, POSTAL_ADDRESS_MISSING);
  });
});

test("switch on and address set: the gate opens", async () => {
  await withEnv({ HOMEOWNER_EMAIL_ENABLED: "true", HOMEOWNER_POSTAL_ADDRESS: ADDRESS }, () =>
    assert.equal(sendBlock(), null)
  );
});

/* ------------------------------------------------------------ persistence */
/** The unconfigured driver logs once on creation; keep test output clean. */
function quiet(fn) {
  const real = console.error;
  console.error = () => {};
  try {
    return fn();
  } finally {
    console.error = real;
  }
}

test("driver selection: memory in dev, unconfigured in production", async () => {
  await withEnv({}, () => assert.equal(storeDriver(), "memory"));
  await withEnv({ NODE_ENV: "development" }, () => assert.equal(storeDriver(), "memory"));
  await withEnv({ NODE_ENV: "production" }, () =>
    assert.equal(storeDriver(), "unconfigured", "production must not silently pick memory")
  );
});

test("memory is still available in production, but only by name", async () => {
  await withEnv({ NODE_ENV: "production", HOMEOWNER_STORE: "memory" }, () =>
    assert.equal(storeDriver(), "memory")
  );
});

test("REGRESSION: production with no database throws instead of returning memory", async () => {
  await withEnv({ NODE_ENV: "production" }, async () => {
    const store = quiet(() => homeownerStore());
    await assert.rejects(
      () => store.getByToken("whatever"),
      (e) => {
        assert.ok(e instanceof StoreUnconfiguredError);
        assert.match(e.message, /getByToken/);
        assert.match(e.message, /no database configured/);
        return true;
      },
      "a read with no database must throw, not quietly return nothing"
    );
    // The write that the silent fallback used to lose.
    await assert.rejects(() => store.unsubscribe("tok"), StoreUnconfiguredError);
    await assert.rejects(() => store.suppressByEmail("x@example.com"), StoreUnconfiguredError);
  });
});

test("the unconfigured driver is not thenable (awaiting it must not swallow the failure)", async () => {
  await withEnv({ NODE_ENV: "production" }, () => {
    const store = quiet(() => homeownerStore());
    assert.equal(store.then, undefined);
    assert.equal(store.catch, undefined);
  });
});

test("production sends are blocked without a database, even when otherwise ready", async () => {
  await withEnv(
    { NODE_ENV: "production", HOMEOWNER_EMAIL_ENABLED: "true", HOMEOWNER_POSTAL_ADDRESS: ADDRESS },
    () => {
      assert.equal(persistenceBlock(), STORE_UNCONFIGURED);
      const blocked = sendBlock();
      assert.ok(blocked, "no database in production must block the send");
      assert.equal(blocked.reason, STORE_UNCONFIGURED);
    }
  );
});

test("production + memory-by-name still blocks sends: suppressions would not survive", async () => {
  await withEnv(
    {
      NODE_ENV: "production",
      HOMEOWNER_STORE: "memory",
      HOMEOWNER_EMAIL_ENABLED: "true",
      HOMEOWNER_POSTAL_ADDRESS: ADDRESS,
    },
    () => assert.ok(sendBlock(), "only Postgres may send in production")
  );
});

test("dev is unaffected: the memory driver works and does not block the gate", async () => {
  await withEnv({ NODE_ENV: "development" }, async () => {
    assert.equal(persistenceBlock(), null);
    const store = homeownerStore();
    assert.equal(await store.getByToken("nope"), null);
  });
});

await run();
