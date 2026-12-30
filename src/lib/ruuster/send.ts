/**
 * HomeAlerts v1 send loop. Dry-run by default. Live sends stay behind
 * RUUSTER_SEND_ENABLED and the shared send gate.
 */
import { Resend } from "resend";
import { resendEmailKindTags } from "@/lib/email/clickKind";
import { evaluateBuyer, buyerTagRule, sellerTagName } from "@/lib/engine/eligibility";
import { evaluateSendGate, warmupDailyCap, weeklyContactCap, withinWeeklyContactCap } from "@/lib/engine/policy";
import { loadCombinedExclusions, SuppressionList } from "@/lib/engine/suppression";
import { buyerLinkConfigured } from "@/lib/buyer/link";
import { isDue } from "./cadence";
import { resolveCriteria } from "./criteria";
import { findListingsForCriteria, MIN_LISTINGS, type ListingFinder, type PickedListing } from "./listings";
import { buildTemplateLinks } from "./links";
import { renderRuusterEmail } from "./template";
import { resolveSender, type AssignedAgent } from "./sender";
import { ruusterPersistenceBlock, ruusterStore, type RuusterStore } from "./store";
import { resolveAssignedAgent, scanBuyerPeople, type RuusterPerson } from "./fub";
import type { FubReadClient } from "@/lib/engine/fubRead";
import { unsubscribeApiUrl } from "./links";
import { sealBuyerAction } from "@/lib/buyer/link";

export type SendDeps = {
  env?: NodeJS.ProcessEnv;
  now?: Date;
  store?: RuusterStore;
  people?: RuusterPerson[];
  client?: FubReadClient | null;
  getListings?: ListingFinder;
  lookupAgent?: (person: RuusterPerson) => Promise<AssignedAgent | null>;
  sendMail?: (message: {
    from: string;
    to: string;
    replyTo: string;
    subject: string;
    html: string;
    text: string;
    headers: Record<string, string>;
  }) => Promise<{ ok: boolean; reason?: string }>;
};

export type SendReport = {
  ok: boolean;
  dryRun: boolean;
  gate?: string;
  sent: number;
  wouldSend: number;
  skipped: Record<string, number>;
  cap: number;
  pages?: number;
  scanned?: number;
  scanComplete?: boolean;
  scanError?: string;
};

const RUN_BUDGET_MS = 270_000;

function criteriaKey(criteria: { cities: string[]; minPrice: number; maxPrice: number }): string {
  return `${criteria.cities.map((city) => city.trim().toLowerCase()).join("|")}|${criteria.minPrice}|${criteria.maxPrice}`;
}

function logRunSummary(report: SendReport): void {
  const skipped = Object.keys(report.skipped)
    .sort()
    .map((reason) => `${reason}:${report.skipped[reason]}`)
    .join(",");
  const scan = report.scanComplete === false ? "incomplete" : "complete";
  const error = report.scanError ? ` error=${report.scanError}` : "";
  console.log(
    `[home-alerts] pages=${report.pages ?? 0} scanned=${report.scanned ?? 0} sent=${report.sent} cap=${report.cap} scan=${scan}${error} skipped=${skipped || "none"}`,
  );
}

function bump(bag: Record<string, number>, key: string): void {
  bag[key] = (bag[key] ?? 0) + 1;
}

/** Stay under Resend's default 10 requests/second team limit, with headroom for other mail. */
const RESEND_MIN_GAP_MS = 125;
const RESEND_RATE_RETRIES = 3;
let lastResendAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function rateLimited(error: unknown, headers?: Record<string, string> | null): boolean {
  if (!error || typeof error !== "object") return false;
  const status = (error as { statusCode?: unknown }).statusCode;
  const name = String((error as { name?: unknown }).name ?? "");
  if (status === 429 || name === "rate_limit_exceeded") return true;
  const retry = headers?.["retry-after"] ?? headers?.["Retry-After"];
  return Boolean(retry) && status === 429;
}

function retryWaitMs(headers: Record<string, string> | null | undefined, attempt: number): number {
  const raw = headers?.["retry-after"] ?? headers?.["Retry-After"] ?? "";
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 5_000);
  return Math.min(250 * 2 ** attempt, 5_000);
}

async function paceResend(): Promise<void> {
  const wait = RESEND_MIN_GAP_MS - (Date.now() - lastResendAt);
  if (wait > 0) await sleep(wait);
  lastResendAt = Date.now();
}

async function defaultSendMail(
  message: {
    from: string;
    to: string;
    replyTo: string;
    subject: string;
    html: string;
    text: string;
    headers: Record<string, string>;
  },
  env: NodeJS.ProcessEnv,
  now: Date,
): Promise<{ ok: boolean; reason?: string }> {
  const key = (env.RESEND_API_KEY ?? "").trim();
  if (!key) return { ok: false, reason: "resend_not_configured" };
  const resend = new Resend(key);
  const day = now.toISOString().slice(0, 10);
  const idempotencyKey = `home-alerts/${day}/${message.to.trim().toLowerCase()}`;
  for (let attempt = 0; attempt <= RESEND_RATE_RETRIES; attempt++) {
    await paceResend();
    const { error, headers } = await resend.emails.send(
      {
        from: message.from,
        to: message.to,
        replyTo: message.replyTo,
        subject: message.subject,
        html: message.html,
        text: message.text,
        headers: message.headers,
        tags: resendEmailKindTags("home-alerts"),
      },
      { idempotencyKey },
    );
    if (!error) return { ok: true };
    if (rateLimited(error, headers) && attempt < RESEND_RATE_RETRIES) {
      await sleep(retryWaitMs(headers, attempt));
      continue;
    }
    return { ok: false, reason: "send_failed" };
  }
  return { ok: false, reason: "send_failed" };
}

function reachedLimit(dryRun: boolean, sent: number, wouldSend: number, limit: number): boolean {
  return (dryRun ? wouldSend : sent) >= limit;
}

export async function runRuusterSend(opts: { dryRun: boolean; limit?: number; deps?: SendDeps }): Promise<SendReport> {
  const deps = opts.deps ?? {};
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();
  const store = deps.store ?? ruusterStore();
  const skipped: Record<string, number> = {};
  const stats = await store.stats(now);
  const exclusions = await loadCombinedExclusions({
    env,
    listStoreEmails: () => store.listExclusionEmails(),
  });
  const gate = evaluateSendGate({
    env,
    stats: {
      sent: stats.sent,
      bounces: stats.bounces,
      complaints: stats.complaints,
      complaintsToday: stats.complaintsToday,
      trailingSends: stats.trailingSends,
      trailingComplaints: stats.trailingComplaints,
    },
    exclusionsPopulated: exclusions.populated,
  });

  if (!opts.dryRun) {
    if (!gate.ok) {
      const report = { ok: false, dryRun: false, gate: gate.code, sent: 0, wouldSend: 0, skipped, cap: 0 };
      logRunSummary(report);
      return report;
    }
    if (!buyerLinkConfigured()) {
      const report = { ok: false, dryRun: false, gate: "no-buyer-link-secret", sent: 0, wouldSend: 0, skipped, cap: 0 };
      logRunSummary(report);
      return report;
    }
    const persist = ruusterPersistenceBlock();
    if (persist) {
      const report = { ok: false, dryRun: false, gate: "no-database", sent: 0, wouldSend: 0, skipped, cap: 0 };
      logRunSummary(report);
      return report;
    }
  }

  const capInfo = warmupDailyCap(now, env);
  const remaining = Math.max(0, capInfo.cap - stats.sentToday);
  const limit = Math.min(opts.limit ?? remaining, remaining);
  const suppression = new SuppressionList();
  for (const row of await store.listSuppressed()) {
    if (row.reason === "pause") suppression.add(row.email, "unsubscribe");
    else suppression.add(row.email, row.reason);
  }

  let sent = 0;
  let wouldSend = 0;
  let pages = 0;
  let scanned = 0;
  let scanComplete = true;
  let scanError: string | undefined;
  const weeklyCap = weeklyContactCap(env);
  const rule = buyerTagRule(env);
  const sellerTag = sellerTagName(env);
  const started = Date.now();
  const listingCache = new Map<string, PickedListing[]>();
  const agentCache = new Map<string, AssignedAgent | null>();

  const processPerson = async (person: RuusterPerson): Promise<boolean> => {
    if (reachedLimit(opts.dryRun, sent, wouldSend, limit)) return false;
    if (Date.now() - started >= RUN_BUDGET_MS) {
      scanComplete = false;
      scanError = "time-budget";
      return false;
    }
    const decision = evaluateBuyer(
      { email: person.email, tags: person.tags, stage: person.stage },
      {
        rule,
        sellerTag,
        suppression,
        excluded: exclusions.emails,
        exclusionsUnavailable: Boolean(exclusions.error) || !exclusions.configured || !exclusions.populated,
        env,
      },
    );
    if (!decision.eligible) {
      bump(skipped, decision.reason);
      return true;
    }
    const contact = await store.get(person.email);
    if (contact?.paused) {
      bump(skipped, "paused");
      return true;
    }
    const lastSent = contact?.lastSentAt ? new Date(contact.lastSentAt) : null;
    if (!isDue(lastSent, Boolean(contact?.clickedListing), now)) {
      bump(skipped, "not-due");
      return true;
    }
    if (lastSent && !withinWeeklyContactCap([lastSent], now, weeklyCap)) {
      bump(skipped, "weekly-cap");
      return true;
    }

    const criteria = resolveCriteria({
      clicks: contact?.clicks,
      person: { price: person.price, cities: person.cities, custom: person.custom },
      env,
    });
    const cacheKey = criteriaKey(criteria);
    let listings = listingCache.get(cacheKey);
    if (!listings) {
      listings = await findListingsForCriteria(criteria, { getListings: deps.getListings, now });
      listingCache.set(cacheKey, listings);
    }
    if (listings.length < MIN_LISTINGS) {
      bump(skipped, "too-few-listings");
      return true;
    }
    const links = buildTemplateLinks({ email: person.email, listings, criteria, now, env });
    if (!links) {
      bump(skipped, "no-buyer-link-secret");
      return true;
    }
    const agentKey = `${person.assignedPondId ?? 0}:${person.assignedUserId ?? 0}`;
    let agent = agentCache.get(agentKey);
    if (agent === undefined) {
      agent = deps.lookupAgent ? await deps.lookupAgent(person) : await resolveAssignedAgent(person, env);
      agentCache.set(agentKey, agent);
    }
    const sender = resolveSender(agent, env);
    const rendered = renderRuusterEmail({
      firstName: person.firstName,
      listings,
      criteria,
      sender,
      links,
      env,
    });
    wouldSend += 1;
    if (opts.dryRun) return !reachedLimit(true, sent, wouldSend, limit);

    const unsubToken = sealBuyerAction(person.email, { action: "unsubscribe" }, { now });
    const headers: Record<string, string> = {
      "List-Unsubscribe": `<mailto:mike@therolandteam.com?subject=unsubscribe>${unsubToken ? `, <${unsubscribeApiUrl(unsubToken, env)}>` : ""}`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };
    const mailer = deps.sendMail ?? ((message) => defaultSendMail(message, env, now));
    const result = await mailer({
      from: sender.from,
      to: person.email,
      replyTo: sender.replyTo,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      headers,
    });
    if (!result.ok) {
      bump(skipped, "send-failed");
      return !reachedLimit(false, sent, wouldSend, limit);
    }
    await store.upsert({ email: person.email, firstName: person.firstName, fubPersonId: person.id });
    await store.recordSend(person.email, now);
    sent += 1;
    return !reachedLimit(false, sent, wouldSend, limit);
  };

  if (deps.people) {
    scanned = deps.people.length;
    for (const person of deps.people) {
      const keepGoing = await processPerson(person);
      if (!keepGoing) break;
    }
  } else if (!deps.client) {
    const report = { ok: true, dryRun: opts.dryRun, sent: 0, wouldSend: 0, skipped: { "no-fub": 1 }, cap: capInfo.cap };
    logRunSummary(report);
    return report;
  } else {
    const scan = await scanBuyerPeople(deps.client, {
      env,
      onPage: async (batch) => {
        for (const person of batch) {
          const keepGoing = await processPerson(person);
          if (!keepGoing) return false;
        }
        return !reachedLimit(opts.dryRun, sent, wouldSend, limit) && scanComplete;
      },
    });
    pages = scan.pages;
    scanned = scan.scanned;
    if (!scan.complete) {
      scanComplete = false;
      scanError = scan.error ?? scanError ?? "incomplete";
    }
  }

  const report: SendReport = {
    ok: scanComplete,
    dryRun: opts.dryRun,
    sent,
    wouldSend,
    skipped,
    cap: capInfo.cap,
    pages,
    scanned,
    scanComplete,
    scanError,
  };
  logRunSummary(report);
  return report;
}
