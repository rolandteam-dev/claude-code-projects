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
import { findListingsForCriteria, MIN_LISTINGS, type ListingFinder } from "./listings";
import { buildTemplateLinks } from "./links";
import { renderRuusterEmail } from "./template";
import { resolveSender, type AssignedAgent } from "./sender";
import { ruusterPersistenceBlock, ruusterStore, type RuusterStore } from "./store";
import { readBuyerPeople, resolveAssignedAgent, type RuusterPerson } from "./fub";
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
};

function bump(bag: Record<string, number>, key: string): void {
  bag[key] = (bag[key] ?? 0) + 1;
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
): Promise<{ ok: boolean; reason?: string }> {
  const key = (env.RESEND_API_KEY ?? "").trim();
  if (!key) return { ok: false, reason: "resend_not_configured" };
  const resend = new Resend(key);
  const { error } = await resend.emails.send({
    from: message.from,
    to: message.to,
    replyTo: message.replyTo,
    subject: message.subject,
    html: message.html,
    text: message.text,
    headers: message.headers,
    tags: resendEmailKindTags("home-alerts"),
  });
  return error ? { ok: false, reason: "send_failed" } : { ok: true };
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
    if (!gate.ok) return { ok: false, dryRun: false, gate: gate.code, sent: 0, wouldSend: 0, skipped, cap: 0 };
    if (!buyerLinkConfigured()) {
      return { ok: false, dryRun: false, gate: "no-buyer-link-secret", sent: 0, wouldSend: 0, skipped, cap: 0 };
    }
    const persist = ruusterPersistenceBlock();
    if (persist) return { ok: false, dryRun: false, gate: "no-database", sent: 0, wouldSend: 0, skipped, cap: 0 };
  }

  const capInfo = warmupDailyCap(now, env);
  const remaining = Math.max(0, capInfo.cap - stats.sentToday);
  const limit = Math.min(opts.limit ?? remaining, remaining || (opts.dryRun ? 25 : 0));
  const suppression = new SuppressionList();
  for (const row of await store.listSuppressed()) {
    if (row.reason === "pause") suppression.add(row.email, "unsubscribe");
    else suppression.add(row.email, row.reason);
  }

  let people = deps.people;
  if (!people) {
    if (!deps.client) return { ok: true, dryRun: opts.dryRun, sent: 0, wouldSend: 0, skipped: { "no-fub": 1 }, cap: capInfo.cap };
    people = await readBuyerPeople(deps.client, { env });
  }

  let sent = 0;
  let wouldSend = 0;
  const weeklyCap = weeklyContactCap(env);
  const rule = buyerTagRule(env);
  const sellerTag = sellerTagName(env);

  for (const person of people) {
    if (sent + wouldSend >= limit) break;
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
      continue;
    }
    const contact = await store.get(person.email);
    if (contact?.paused) {
      bump(skipped, "paused");
      continue;
    }
    const lastSent = contact?.lastSentAt ? new Date(contact.lastSentAt) : null;
    if (!isDue(lastSent, Boolean(contact?.clickedListing), now)) {
      bump(skipped, "not-due");
      continue;
    }
    if (lastSent && !withinWeeklyContactCap([lastSent], now, weeklyCap)) {
      bump(skipped, "weekly-cap");
      continue;
    }

    const criteria = resolveCriteria({
      clicks: contact?.clicks,
      person: { price: person.price, cities: person.cities, custom: person.custom },
      env,
    });
    const listings = await findListingsForCriteria(criteria, { getListings: deps.getListings, now });
    if (listings.length < MIN_LISTINGS) {
      bump(skipped, "too-few-listings");
      continue;
    }
    const links = buildTemplateLinks({ email: person.email, listings, criteria, now, env });
    if (!links) {
      bump(skipped, "no-buyer-link-secret");
      continue;
    }
    const agent = deps.lookupAgent ? await deps.lookupAgent(person) : await resolveAssignedAgent(person, env);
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
    if (opts.dryRun) continue;

    const unsubToken = sealBuyerAction(person.email, { action: "unsubscribe" }, { now });
    const headers: Record<string, string> = {
      "List-Unsubscribe": `<mailto:mike@therolandteam.com?subject=unsubscribe>${unsubToken ? `, <${unsubscribeApiUrl(unsubToken, env)}>` : ""}`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    };
    const mailer = deps.sendMail ?? ((message) => defaultSendMail(message, env));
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
      continue;
    }
    await store.upsert({ email: person.email, firstName: person.firstName, fubPersonId: person.id });
    await store.recordSend(person.email, now);
    sent += 1;
  }

  return { ok: true, dryRun: opts.dryRun, sent, wouldSend, skipped, cap: capInfo.cap };
}
