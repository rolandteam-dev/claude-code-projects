#!/usr/bin/env node
/**
 * Register, list, or delete the peopleCreated webhook that points at
 * https://app.therolandteam.com/api/fub-webhook.
 *
 * Does nothing unless you pass one flag. Not run by the app.
 *
 *   node --experimental-strip-types --no-warnings --import ./scripts/agent-lead/register.mjs scripts/fub-source-fix/register-webhook.mjs --list
 *   node --experimental-strip-types --no-warnings --import ./scripts/agent-lead/register.mjs scripts/fub-source-fix/register-webhook.mjs --register
 *   node --experimental-strip-types --no-warnings --import ./scripts/agent-lead/register.mjs scripts/fub-source-fix/register-webhook.mjs --delete 1234
 *
 * Needs FUB_API_KEY plus FUB_X_SYSTEM and FUB_X_SYSTEM_KEY (FUB rejects
 * webhook registration without the system key). The URL carries no secret;
 * the receiver checks FUB-Signature.
 */
import { FUB_BASE, fubHeaders } from "../../src/lib/homeowners/fubMap.ts";

const TARGET = "https://app.therolandteam.com/api/fub-webhook";
const EVENT = "peopleCreated";

function usage() {
  console.error(
    [
      "Usage:",
      "  register-webhook.mjs --list",
      "  register-webhook.mjs --register",
      "  register-webhook.mjs --delete <id>",
    ].join("\n"),
  );
}

const list = process.argv.includes("--list");
const register = process.argv.includes("--register");
const deleteAt = process.argv.indexOf("--delete");
const deleting = deleteAt >= 0;
const chosen = [list, register, deleting].filter(Boolean).length;
if (chosen !== 1) {
  usage();
  process.exit(1);
}

const apiKey = process.env.FUB_API_KEY?.trim();
if (!apiKey) {
  console.error("fub-source-fix: FUB_API_KEY is not set");
  process.exit(1);
}
if (!process.env.FUB_X_SYSTEM_KEY?.trim()) {
  console.error("fub-source-fix: FUB_X_SYSTEM_KEY is required for webhook registration");
  process.exit(1);
}

const headers = fubHeaders(apiKey, { "Content-Type": "application/json" });

function maskUrl(url) {
  return String(url ?? "").replace(/([?&](?:secret|key|token|api_key)=)[^&]+/gi, "$1***");
}

async function listHooks() {
  const res = await fetch(`${FUB_BASE}/v1/webhooks`, { headers });
  if (!res.ok) {
    await res.text().catch(() => "");
    console.error(`fub-source-fix: list failed status=${res.status}`);
    process.exit(1);
  }
  const data = await res.json();
  const hooks = Array.isArray(data?.webhooks) ? data.webhooks : [];
  for (const hook of hooks) {
    console.log(`${hook.id}\t${hook.event}\t${hook.status}\t${maskUrl(hook.url)}`);
  }
  return hooks;
}

if (list) {
  await listHooks();
} else if (deleting) {
  const id = process.argv[deleteAt + 1];
  if (!id || !/^\d+$/.test(id)) {
    console.error("fub-source-fix: --delete needs a numeric webhook id");
    process.exit(1);
  }
  const res = await fetch(`${FUB_BASE}/v1/webhooks/${id}`, { method: "DELETE", headers });
  await res.text().catch(() => "");
  if (!res.ok) {
    console.error(`fub-source-fix: delete failed status=${res.status}`);
    process.exit(1);
  }
  console.log(`fub-source-fix: deleted webhook ${id}`);
} else {
  const existing = await listHooks();
  const already = existing.find((hook) => hook?.event === EVENT && hook?.url === TARGET);
  if (already) {
    console.log(`fub-source-fix: already registered id=${already.id} event=${EVENT}`);
    process.exit(0);
  }
  const res = await fetch(`${FUB_BASE}/v1/webhooks`, {
    method: "POST",
    headers,
    body: JSON.stringify({ event: EVENT, url: TARGET }),
  });
  if (!res.ok) {
    await res.text().catch(() => "");
    const hint =
      res.status === 403
        ? " Confirm FUB_X_SYSTEM and FUB_X_SYSTEM_KEY are the registered system."
        : "";
    console.error(`fub-source-fix: register failed status=${res.status}.${hint}`);
    process.exit(1);
  }
  const created = await res.json();
  console.log(`fub-source-fix: registered id=${created?.id} event=${EVENT} url=${TARGET}`);
}
