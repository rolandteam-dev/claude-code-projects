import type { Metadata } from "next";
import { AdminLogin } from "@/components/AdminLogin";
import { adminNavQuery, checkAdminAccess } from "@/lib/reports/adminLink";
import { REPEAT_VIEWER_SCORE_CAP, readIntentScoreHalfLifeDays } from "@/lib/homeowners/intentScore";
import { loadHighIntent, fubPersonUrl } from "@/lib/reports/highIntent";

export const dynamic = "force-dynamic";
export const metadata: Metadata = {
  title: "High intent sellers — The Roland Team",
  robots: { index: false, follow: false },
};

export default async function HighIntentPage({
  searchParams,
}: {
  searchParams: Promise<{ key?: string; link?: string; days?: string; token?: string }>;
}) {
  const { key, link, days, token } = await searchParams;
  const access = checkAdminAccess("/admin/high-intent", { key, link });
  const expected = process.env.ADMIN_TOKEN;

  if (!expected) {
    return (
      <div className="mx-auto max-w-[560px] px-6 py-20 text-center">
        <h1 className="font-serif text-[1.6rem] text-[var(--color-ink)]">High intent sellers is locked</h1>
        <p className="mt-3 font-sans text-[0.95rem] text-[var(--color-ink-soft)]">
          Set an <code>ADMIN_TOKEN</code> in Vercel, then open with <code>?key=YOUR_TOKEN</code>.
        </p>
      </div>
    );
  }
  if (!access.ok) {
    return <AdminLogin title="High intent sellers" submitLabel="Open high intent sellers" />;
  }

  const sinceDays = Math.min(Math.max(Number(days) || 7, 1), 120);
  const people = await loadHighIntent({
    lookbackDays: sinceDays,
    dedupe: false,
    dryRun: true,
    felloBudgetMs: 8000,
    agentBudgetMs: 4000,
    agentMax: 20,
  });

  const halfLife = readIntentScoreHalfLifeDays();
  const label = "font-sans text-[0.62rem] font-semibold uppercase tracking-[0.1em] text-[var(--color-muted)]";
  const cell = "px-3 py-2.5 font-sans text-[0.82rem] text-[var(--color-ink)] align-top";

  return (
    <div className="mx-auto max-w-[1050px] px-6 py-12">
      <div className="font-sans text-[0.7rem] uppercase tracking-[0.18em] text-[var(--color-gold)]">
        The Roland Team · Internal
      </div>
      <h1 className="mt-1 font-serif text-[2rem] text-[var(--color-ink)]">High intent sellers</h1>
      <p className="mt-2 font-sans text-[0.9rem] text-[var(--color-ink-soft)]">
        Homeowners who asked to list, requested a cash offer or CMA, used the equity calculator, requested a home
        value, or checked their value on 3 days in a week, including Fello seller inquiries from Follow Up Boss.
        Someone is listed when that happened in the last{" "}
        {sinceDays} {sinceDays === 1 ? "day" : "days"}. Rows are ordered by a score that halves every {halfLife}{" "}
        {halfLife === 1 ? "day" : "days"}, counting older asks too. The
        morning email lists only the people it has not already sent.{" "}
        {[1, 7, 14, 45].map((d) => (
          <a
            key={d}
            href={adminNavQuery(access, { days: String(d) })}
            className="ml-2 font-semibold text-[var(--color-gold)] underline-offset-2 hover:underline"
          >
            {d}d
          </a>
        ))}
      </p>

      <div className="mt-5 inline-flex flex-col rounded-[12px] border border-[var(--color-line)] bg-[var(--color-sand)] px-5 py-3">
        <div className={label}>In this window</div>
        <div className="font-serif text-[1.8rem] leading-none text-[var(--color-ink)]">{people.length}</div>
      </div>

      {people.length === 0 ? (
        <div className="mt-8 rounded-[12px] border border-[var(--color-line)] bg-white p-5 font-sans text-[0.9rem] text-[var(--color-ink-soft)]">
          No high-intent sellers in this window.
        </div>
      ) : (
        <div className="mt-6 overflow-x-auto rounded-[12px] border border-[var(--color-line)] bg-white">
          <table className="w-full min-w-[880px] border-collapse">
            <thead>
              <tr className="border-b border-[var(--color-line)]">
                {["Name", "Property", "Score", "What counted", "Assigned agent"].map((heading) => (
                  <th key={heading} className={`${cell} ${label}`}>
                    {heading}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {people.map((person) => {
                const href = person.fubPersonId
                  ? fubPersonUrl(person.fubPersonId)
                  : undefined;
                const spotlight = token && token === person.token;
                return (
                  <tr
                    key={person.groupKey}
                    className="border-b border-[var(--color-line)] last:border-0"
                    style={spotlight ? { background: "rgba(138,109,43,0.08)" } : undefined}
                  >
                    <td className={cell}>
                      {href ? (
                        <a href={href} className="font-semibold text-[var(--color-gold)] underline-offset-2 hover:underline">
                          {person.name}
                        </a>
                      ) : (
                        <span className="font-semibold">{person.name}</span>
                      )}
                    </td>
                    <td className={cell}>{person.address || "—"}</td>
                    <td className={cell}>
                      <div className="font-semibold">{person.scoreRounded}</div>
                      <div className="mt-1 max-w-[16rem] text-[0.75rem] leading-snug text-[var(--color-ink-soft)]">
                        {person.reason}
                      </div>
                      {person.repeatViewerCapped ? (
                        <div className="mt-1 max-w-[16rem] text-[0.72rem] leading-snug text-[var(--color-muted)]">
                          Repeat viewer points capped at {REPEAT_VIEWER_SCORE_CAP} ({person.repeatViewerPoints.toFixed(1)}{" "}
                          before the cap).
                        </div>
                      ) : null}
                    </td>
                    <td className={cell}>
                      {person.breakdown.map((line) => (
                        <div key={line.dedupeKey} className="mb-2.5 last:mb-0">
                          <div>{line.label}</div>
                          <div className="text-[0.75rem] text-[var(--color-muted)]">
                            {line.points.toFixed(1)} pts · weight {line.weight} · {line.ageLabel}
                          </div>
                          <div className="text-[0.75rem] text-[var(--color-muted)]">{line.when}</div>
                        </div>
                      ))}
                    </td>
                    <td className={cell}>{person.assignedAgent || "—"}</td>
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
