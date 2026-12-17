import type { Metadata } from "next";
import { AdminLogin } from "@/components/AdminLogin";
import { checkAdminAccess } from "@/lib/reports/adminLink";
import { listRecentAlerts, referralStoreConfigured } from "@/lib/referralWatch/store";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "Referral watch — The Roland Team",
  robots: { index: false, follow: false },
};

function fubLink(fubPersonId?: string): string | null {
  if (!fubPersonId) return null;
  const sub = (process.env.FUB_ACCOUNT_SUBDOMAIN || "therolandteam1").trim();
  return `https://${sub}.followupboss.com/2/people/view/${encodeURIComponent(fubPersonId)}`;
}

export default async function ReferralWatchPage({
  searchParams,
}: {
  searchParams: Promise<{ key?: string; link?: string }>;
}) {
  const { key, link } = await searchParams;
  const access = checkAdminAccess("/admin/referral-watch", { key, link });
  const expected = process.env.ADMIN_TOKEN;

  if (!expected) {
    return (
      <div className="mx-auto max-w-[560px] px-6 py-20 text-center">
        <h1 className="font-serif text-[1.6rem] text-[var(--color-ink)]">Referral watch is locked</h1>
        <p className="mt-3 font-sans text-[0.95rem] text-[var(--color-ink-soft)]">
          Set an <code>ADMIN_TOKEN</code> in Vercel, then open with <code>?key=YOUR_TOKEN</code>.
        </p>
      </div>
    );
  }
  if (!access.ok) {
    return <AdminLogin title="Referral watch" submitLabel="Open Referral watch" />;
  }

  const label = "font-sans text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-[var(--color-muted)]";
  const cell = "px-3 py-2.5 font-sans text-[0.82rem] text-[var(--color-ink)] align-top";

  let alerts: Awaited<ReturnType<typeof listRecentAlerts>> = [];
  let error = "";
  if (!referralStoreConfigured()) {
    error = "No database is configured, so findings cannot be listed.";
  } else {
    try {
      alerts = await listRecentAlerts(300);
    } catch (e) {
      error = String(e).slice(0, 300);
    }
  }

  const open = alerts.filter((row) => row.status === "open").length;

  return (
    <div className="mx-auto max-w-[1100px] px-6 py-12">
      <div className="font-sans text-[0.7rem] uppercase tracking-[0.18em] text-[var(--color-gold)]">
        The Roland Team · Internal
      </div>
      <h1 className="mt-1 font-serif text-[2rem] text-[var(--color-ink)]">Referral watch</h1>
      <p className="mt-2 font-sans text-[0.9rem] text-[var(--color-ink-soft)]">
        Findings posted by the production audit, plus the status that keeps a paid deal out of the morning email.{" "}
        {alerts.length} shown · {open} open.
      </p>

      {error ? (
        <div className="mt-8 rounded-[12px] border border-[var(--color-line)] bg-white p-5 font-sans text-[0.9rem] text-[var(--color-ink-soft)]">
          {error}
        </div>
      ) : alerts.length === 0 ? (
        <div className="mt-8 rounded-[12px] border border-[var(--color-line)] bg-white p-5 font-sans text-[0.9rem] text-[var(--color-ink-soft)]">
          No findings stored yet.
        </div>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-[12px] border border-[var(--color-line)] bg-white">
          <table className="w-full border-collapse">
            <thead>
              <tr className="border-b border-[var(--color-line)] text-left">
                {["Agent", "Property", "Close", "Side", "Client on title", "FUB", "Source", "Confidence", "Status"].map(
                  (heading) => (
                    <th key={heading} className={`${label} px-3 py-2.5`}>
                      {heading}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {alerts.map((row) => {
                const fub = fubLink(row.fubPersonId);
                return (
                  <tr key={row.dedupeKey} className="border-b border-[var(--color-line)] last:border-0">
                    <td className={cell}>{row.agentName}</td>
                    <td className={cell}>
                      <div className="font-semibold">{row.address || "—"}</div>
                      <div className="text-[var(--color-muted)]">
                        {[row.city, row.zip].filter(Boolean).join(", ")}
                        {row.mlsId ? ` · MLS ${row.mlsId}` : ""}
                      </div>
                    </td>
                    <td className={cell}>{row.closeDate || "—"}</td>
                    <td className={cell}>{row.side || "—"}</td>
                    <td className={cell}>{row.clientName || "—"}</td>
                    <td className={cell}>
                      {fub ? (
                        <a href={fub} target="_blank" rel="noreferrer" className="font-semibold text-[var(--color-gold)] hover:underline">
                          {row.fubName || row.fubPersonId}
                        </a>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className={cell}>{row.fubSource || "—"}</td>
                    <td className={cell}>{row.confidence || "—"}</td>
                    <td className={cell}>{row.status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
