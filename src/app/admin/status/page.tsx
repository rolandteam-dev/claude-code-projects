import type { Metadata } from "next";
import { homeownerStore, storeDriver } from "@/lib/homeowners/store";
import { backlogDailyBudget, backlogPauseReason, readBacklogConfig } from "@/lib/homeowners/sellerBacklog";
import { AdminLogin } from "@/components/AdminLogin";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Engine Status — The Roland Team",
  robots: { index: false, follow: false },
};

const num = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : d;
};
const on = (v: string | undefined) => v === "true";

function Pill({ live }: { live: boolean }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 font-sans text-[0.68rem] font-semibold uppercase tracking-[0.08em]"
      style={{
        background: live ? "rgba(34,139,84,0.12)" : "rgba(180,67,58,0.1)",
        color: live ? "#1f7a4d" : "#b4433a",
      }}
    >
      <span
        className="inline-block h-1.5 w-1.5 rounded-full"
        style={{ background: live ? "#1f7a4d" : "#b4433a" }}
      />
      {live ? "On" : "Off"}
    </span>
  );
}

function Stat({ label, value, sub }: { label: string; value: string | number; sub?: string }) {
  return (
    <div className="rounded-[12px] border border-[var(--color-line)] bg-white p-4">
      <div className="font-sans text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-[var(--color-muted)]">
        {label}
      </div>
      <div className="mt-1 font-serif text-[1.9rem] leading-none text-[var(--color-ink)]">{value}</div>
      {sub && <div className="mt-1 font-sans text-[0.72rem] text-[var(--color-ink-soft)]">{sub}</div>}
    </div>
  );
}

export default async function EngineStatusPage({
  searchParams,
}: {
  searchParams: Promise<{ key?: string }>;
}) {
  const { key } = await searchParams;
  const expected = process.env.ADMIN_TOKEN;

  if (!expected) {
    return (
      <div className="mx-auto max-w-[560px] px-6 py-20 text-center">
        <h1 className="font-serif text-[1.6rem] text-[var(--color-ink)]">Engine Status is locked</h1>
        <p className="mt-3 font-sans text-[0.95rem] text-[var(--color-ink-soft)]">
          Set an <code>ADMIN_TOKEN</code> in Vercel, then open this page with <code>?key=YOUR_TOKEN</code>.
        </p>
      </div>
    );
  }
  if (key !== expected) {
    return <AdminLogin title="Engine Status" submitLabel="Open Engine Status" />;
  }

  // Engine switches (booleans only — never the secret values).
  const emailsOn = on(process.env.HOMEOWNER_EMAIL_ENABLED);
  const digestOn = on(process.env.HOMEOWNER_DIGEST_ENABLED);
  const backfillOn = on(process.env.SELLER_BACKFILL_ENABLED);
  const backlogCfg = readBacklogConfig();
  const backlogOn = backlogCfg.enabled;
  const digestBatch = num(process.env.HOMEOWNER_DIGEST_BATCH, 50);
  const sellerDailyCap = num(process.env.SELLER_AUTO_DAILY_CAP, 40);
  const backfillPerRun = num(process.env.SELLER_BACKFILL_PER_RUN, 10);
  const sellerPerRun = num(process.env.SELLER_AUTO_MAX_PER_RUN, 25);

  // Exact pipeline numbers across the whole database (not a sample).
  // Tolerated failure on purpose: with no database in production the store
  // throws, and this page is the one place that tells you so. It must render
  // the red banner below rather than 500 and leave you guessing.
  const store = homeownerStore();
  const stats = await store.pipelineStats(14).catch(() => null);
  const { total, eligible, subscribed, dueNow, emailed7d } =
    stats ?? { total: 0, eligible: 0, subscribed: 0, dueNow: 0, emailed7d: 0 };
  const backlogBudget = backlogDailyBudget(new Date(), backlogCfg);
  const backlogSentToday = await store.sellerBacklogSentToday().catch(() => 0);
  const backlogSignals = await store
    .emailSignalWindow(backlogCfg.pauseWindowDays)
    .catch(() => ({ sent: 0, bounces: 0, complaints: 0 }));
  const backlogPause = backlogPauseReason(backlogSignals, backlogCfg);

  const backfillDryRunHref = `/api/cron/seller-backfill?key=${encodeURIComponent(key)}&dryRun=1`;
  const backlogDryRunHref = `/api/cron/seller-backlog?key=${encodeURIComponent(key)}&dryRun=1`;

  const field = "font-sans text-[0.8rem] text-[var(--color-ink-soft)]";

  return (
    <div className="mx-auto max-w-[920px] px-6 py-12">
      <div className="font-sans text-[0.7rem] uppercase tracking-[0.18em] text-[var(--color-gold)]">
        The Roland Team · Internal
      </div>
      <h1 className="mt-1 font-serif text-[2rem] text-[var(--color-ink)]">Email engine status</h1>
      <p className="mt-2 font-sans text-[0.9rem] text-[var(--color-ink-soft)]">
        Live view of every automated email engine and the homeowner pipeline feeding them.
      </p>

      {/* Database health — the single most important fact. */}
      {(() => {
        const driver = storeDriver();
        const persisting = driver === "postgres";
        const headline =
          driver === "postgres"
            ? "Connected (Postgres) — data is persisting"
            : driver === "memory"
              ? "NOT connected — in-memory driver, data is NOT persisting"
              : "NOT CONFIGURED — reads and writes are failing, and sends are blocked";
        const detail =
          driver === "postgres"
            ? "Homeowner records, engagement, and email history are saved to Postgres."
            : driver === "memory"
              ? "The in-memory driver is active (no DATABASE_URL / POSTGRES_URL). Homeowner records, dashboards, engagement, and email history do NOT survive between requests — connect a Postgres database in Vercel to fix this."
              : "No database is configured in a production deployment, so the engine refuses to serve homeowner data from memory: every read and write throws, and every email send is blocked. The numbers on this page are not real. Connect a Postgres database in Vercel (DATABASE_URL / POSTGRES_URL) to fix this.";
        return (
          <div
            className="mt-6 flex items-start gap-3 rounded-[12px] border p-4"
            style={{
              borderColor: persisting ? "rgba(34,139,84,0.3)" : "#b4433a",
              background: persisting ? "rgba(34,139,84,0.06)" : "rgba(180,67,58,0.08)",
            }}
          >
            <span className="mt-0.5 text-[1.1rem]">{persisting ? "🟢" : "🔴"}</span>
            <div>
              <div className="font-sans text-[0.9rem] font-semibold text-[var(--color-ink)]">
                Database: {headline}
              </div>
              <div className="mt-0.5 font-sans text-[0.78rem] text-[var(--color-ink-soft)]">{detail}</div>
            </div>
          </div>
        );
      })()}

      {/* Internal pages */}
      <div className="mt-6 flex flex-wrap gap-2">
        {[
          { href: `/admin/recipients?key=${encodeURIComponent(key)}`, label: "Recipients →" },
          { href: `/admin/triage?key=${encodeURIComponent(key)}`, label: "Seller Triage →" },
          { href: `/admin/closings?key=${encodeURIComponent(key)}`, label: "Closings →" },
          { href: `/admin/listings?key=${encodeURIComponent(key)}`, label: "New listings →" },
          { href: `/admin/expireds?key=${encodeURIComponent(key)}`, label: "Expired listings →" },
          { href: `/admin/high-intent?key=${encodeURIComponent(key)}`, label: "High intent sellers →" },
          { href: `/admin/sellers?key=${encodeURIComponent(key)}`, label: "Seller Radar →" },
          { href: `/admin/dnc?key=${encodeURIComponent(key)}`, label: "DNC scrub →" },
        ].map((l) => (
          <a
            key={l.href}
            href={l.href}
            className="rounded-md border border-[var(--color-line)] px-3 py-1.5 font-sans text-[0.78rem] font-semibold text-[var(--color-gold)] hover:bg-[var(--color-sand)]"
          >
            {l.label}
          </a>
        ))}
      </div>

      {/* Engines */}
      <h2 className="mt-9 mb-3 font-sans text-[0.72rem] font-semibold uppercase tracking-[0.12em] text-[var(--color-muted)]">
        Engines
      </h2>
      <div className="space-y-2">
        {[
          {
            name: "Master email switch",
            live: emailsOn,
            detail: emailsOn ? "Sending is enabled." : "All sending is off (HOMEOWNER_EMAIL_ENABLED).",
          },
          {
            name: "New-lead seller invites",
            live: emailsOn,
            detail: `Fires within ~30 min of a Seller-tagged lead. ≤${sellerPerRun}/run, ${sellerDailyCap}/day cap.`,
          },
          {
            name: "Back-catalog seller invites",
            live: emailsOn && backfillOn,
            detail: backfillOn
              ? `Sweeping existing Seller-tagged contacts at ≤${backfillPerRun}/day (daily ~9am PT), inside the ${sellerDailyCap}/day new-lead cap.`
              : "Off — set SELLER_BACKFILL_ENABLED=true to begin the back-catalog ramp.",
          },
          {
            name: "Seller backlog drip",
            live: emailsOn && backlogOn && !backlogPause,
            detail: !backlogOn
              ? `Off — set SELLER_BACKLOG_ENABLED=true. Separate budget, starts at ${backlogCfg.startPerDay}/day.`
              : backlogPause
                ? `Paused: ${backlogPause}`
                : `Today ${backlogSentToday}/${backlogBudget.budget} (week ${backlogBudget.week}). ${backlogCfg.pauseWindowDays}-day signals: ${backlogSignals.sent} sent, ${backlogSignals.bounces} bounces, ${backlogSignals.complaints} complaints.`,
          },
          {
            name: "Homeowner value digest",
            live: emailsOn && digestOn,
            detail: digestOn
              ? `Biweekly per homeowner, ≤${digestBatch}/day (daily ~10am PT).`
              : "Off — set HOMEOWNER_DIGEST_ENABLED=true to start the biweekly drip.",
          },
        ].map((e) => (
          <div
            key={e.name}
            className="flex items-center justify-between gap-4 rounded-[12px] border border-[var(--color-line)] bg-white p-4"
          >
            <div>
              <div className="font-sans text-[0.95rem] font-semibold text-[var(--color-ink)]">{e.name}</div>
              <div className={`mt-0.5 ${field}`}>{e.detail}</div>
            </div>
            <Pill live={e.live} />
          </div>
        ))}
      </div>

      {/* Pipeline */}
      <h2 className="mt-9 mb-3 font-sans text-[0.72rem] font-semibold uppercase tracking-[0.12em] text-[var(--color-muted)]">
        Homeowner pipeline
      </h2>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Total homeowners" value={total.toLocaleString()} />
        <Stat label="Eligible to email" value={eligible.toLocaleString()} />
        <Stat label="Subscribed" value={subscribed.toLocaleString()} />
        <Stat label="Due for digest now" value={dueNow.toLocaleString()} sub="eligible + subscribed + due" />
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
        <Stat label="Emailed last 7 days" value={emailed7d.toLocaleString()} />
      </div>
      <p className="mt-3 font-sans text-[0.68rem] text-[var(--color-muted)]">
        Exact counts across all {total.toLocaleString()} records.
      </p>

      {/* Seller backlog check */}
      <h2 className="mt-9 mb-3 font-sans text-[0.72rem] font-semibold uppercase tracking-[0.12em] text-[var(--color-muted)]">
        Seller back-catalog
      </h2>
      <div className="rounded-[12px] border border-[var(--color-line)] bg-white p-4">
        <p className={field}>
          The eligible back-catalog count requires a live Follow Up Boss scan, so it isn&apos;t loaded automatically.
          Both previews send nothing. The drip preview also reports today&apos;s budget, this hour&apos;s slice, and skip reasons.
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          <a
            href={backlogDryRunHref}
            target="_blank"
            rel="noreferrer"
            className="inline-block rounded-md border border-[var(--color-line)] px-4 py-2 font-sans text-[0.82rem] font-semibold text-[var(--color-gold)] hover:bg-[var(--color-sand)]"
          >
            Preview backlog drip (dry run) →
          </a>
          <a
            href={backfillDryRunHref}
            target="_blank"
            rel="noreferrer"
            className="inline-block rounded-md border border-[var(--color-line)] px-4 py-2 font-sans text-[0.82rem] font-semibold text-[var(--color-gold)] hover:bg-[var(--color-sand)]"
          >
            Preview shared-cap backfill (dry run) →
          </a>
        </div>
        <p className="mt-2 font-sans text-[0.66rem] text-[var(--color-muted)]">
          Look at <code>eligibleFound</code>, <code>skips</code>, and <code>sent</code> (always 0 on a dry run).
          {backlogPause ? ` Drip is paused: ${backlogPause}.` : ""} Sent today: {backlogSentToday} of {backlogBudget.budget}.
        </p>
      </div>
    </div>
  );
}
