/**
 * Handle a signed HomeAlerts click.
 *
 * Listing and search clicks step cadence to weekly and may log a FUB event.
 * Seller clicks redirect to the home-value page and can alert the agent.
 * Pause and unsubscribe suppress the contact immediately.
 *
 * A real browser GET records the click and redirects. Known scanners and
 * instant prefetch hits still redirect, but they are not stored as engagement.
 */
import { openBuyerAction, type OpenedBuyerAction } from "@/lib/buyer/link";
import { notifyAssignedAgent } from "@/lib/homeowners/agentAlert";
import { getListing } from "@/lib/idx/provider";
import { resolveDestination } from "./links";
import { nextCadenceAfterClick } from "./cadence";
import { shouldIgnoreEngagementClick } from "./bots";
import { logFubEvent } from "./fub";
import { ruusterStore, type RuusterContact, type RuusterStore } from "./store";

export type ClickResult =
  | { ok: false; status: number; message: string }
  | {
      ok: true;
      action: OpenedBuyerAction["action"];
      destination: string;
      recorded: boolean;
      ignored: boolean;
      landing: boolean;
    };

export type ClickDeps = {
  store?: RuusterStore;
  now?: Date;
  env?: NodeJS.ProcessEnv;
  getListing?: typeof getListing;
  logEvent?: typeof logFubEvent;
  alert?: typeof notifyAssignedAgent;
  resolveListingUrl?: (mlsNumber: string) => Promise<string>;
};

const DUPLICATE_CLICK_MS = 120_000;

function suppressReason(action: OpenedBuyerAction["action"]): "unsubscribe" | "pause" | null {
  if (action === "unsubscribe") return "unsubscribe";
  if (action === "pause") return "pause";
  return null;
}

function recentDuplicate(
  contact: RuusterContact | null,
  click: { action: string; listingId?: string },
  now: Date,
): boolean {
  const clicks = contact?.clicks ?? [];
  for (let i = clicks.length - 1; i >= 0; i--) {
    const prev = clicks[i];
    if (prev.action !== click.action) continue;
    if ((prev.listingId ?? "") !== (click.listingId ?? "")) continue;
    const age = now.getTime() - Date.parse(prev.at);
    return Number.isFinite(age) && age >= 0 && age < DUPLICATE_CLICK_MS;
  }
  return false;
}

export async function handleRuusterClick(args: {
  token: string | null;
  userAgent?: string | null;
  headers: { get(name: string): string | null };
  confirm?: boolean;
  deps?: ClickDeps;
}): Promise<ClickResult> {
  const deps = args.deps ?? {};
  const now = deps.now ?? new Date();
  const env = deps.env ?? process.env;
  const opened = openBuyerAction(args.token, { now });
  if (!opened) return { ok: false, status: 400, message: "This link is invalid or has expired." };

  const store = deps.store ?? ruusterStore();
  const destination = await resolveDestination(opened, deps.resolveListingUrl);
  const contact = await store.get(opened.email);
  const lastSentAt = contact?.lastSentAt ? new Date(contact.lastSentAt) : null;
  const optOut = suppressReason(opened.action);

  if (optOut) {
    await store.suppress(opened.email, optOut);
    await store.recordClick(opened.email, { at: now.toISOString(), action: opened.action });
    return { ok: true, action: opened.action, destination, recorded: true, ignored: false, landing: false };
  }

  const ignore = shouldIgnoreEngagementClick({
    userAgent: args.userAgent,
    headers: args.headers,
    lastSentAt,
    now,
    confirmed: args.confirm === true,
  });

  if (ignore) {
    return { ok: true, action: opened.action, destination, recorded: false, ignored: true, landing: false };
  }

  const click = {
    at: now.toISOString(),
    action: opened.action,
    listingId: opened.listingId,
    city: opened.city,
    price: opened.price,
  };
  if (recentDuplicate(contact, click, now)) {
    return { ok: true, action: opened.action, destination, recorded: true, ignored: false, landing: false };
  }

  await store.recordClick(opened.email, click);

  if (nextCadenceAfterClick(opened.action)) {
    const listing =
      opened.action === "listing" && opened.listingId
        ? await (deps.getListing ?? getListing)(opened.listingId).catch(() => null)
        : null;
    await (deps.logEvent ?? logFubEvent)({
      email: opened.email,
      type: opened.action === "listing" ? "Viewed Property" : "Visited Website",
      message: opened.action === "listing" ? "HomeAlerts listing click" : "HomeAlerts search click",
      listing: listing ?? undefined,
      listingUrl: destination,
      env,
    });
  }

  if (opened.action === "seller") {
    await (deps.logEvent ?? logFubEvent)({
      email: opened.email,
      type: "Seller Inquiry",
      message: "HomeAlerts seller hand-raise",
      env,
    });
    await (deps.alert ?? notifyAssignedAgent)(
      {
        email: opened.email,
        tags: ["HomeAlerts Seller"],
        type: "Seller Inquiry",
        message: "Clicked “Thinking about selling?” in a HomeAlerts email.",
      },
      { force: true, signal: "HomeAlerts seller hand-raise" },
    );
  }

  return { ok: true, action: opened.action, destination, recorded: true, ignored: false, landing: false };
}

export function landingHtml(destination: string, token: string): string {
  const safeDest = destination.replace(/"/g, "");
  const safeToken = token.replace(/"/g, "");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="robots" content="noindex"/>
    <title>Opening your homes · The Roland Team</title></head>
    <body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#eef1f6;margin:0;">
      <div style="max-width:480px;margin:14vh auto;background:#fff;border-radius:14px;padding:28px;text-align:center;">
        <div style="font-weight:700;font-size:20px;">The Roland Team</div>
        <p>Opening the homes you asked to see…</p>
        <p><a href="${safeDest}">Continue</a></p>
      </div>
      <script>
        fetch("/api/home-alerts/go", {method:"POST", headers:{"content-type":"application/json"}, body: JSON.stringify({ t: ${JSON.stringify(safeToken)} }), keepalive:true}).catch(function(){});
        setTimeout(function(){ location.replace(${JSON.stringify(safeDest)}); }, 250);
      </script>
    </body></html>`;
}

export function confirmationHtml(message: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="robots" content="noindex"/>
    <title>${message} · The Roland Team</title></head>
    <body style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;background:#eef1f6;margin:0;">
      <div style="max-width:480px;margin:14vh auto;background:#fff;border-radius:14px;padding:28px;text-align:center;">
        <div style="font-weight:700;font-size:20px;">The Roland Team</div>
        <p>${message}</p>
      </div>
    </body></html>`;
}
