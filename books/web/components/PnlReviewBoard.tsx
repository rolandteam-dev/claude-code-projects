"use client";

import { useEffect, useMemo, useState } from "react";

import { api, money } from "@/lib/money";

type Money = { cents: number; pct: number | null };
type Mark = { status: string; label: string; pct?: number | null; upside_cents?: number };
type View = {
  revenue: Money;
  cost_of_sale: {
    total: Money;
    agent_splits: Money;
    referral_fees: Money;
    broker_cost: Money;
    other: Money;
  };
  gross_profit: Money;
  operating_expenses: {
    total: Money;
    lead_gen: Money;
    people: Money;
    overhead: Money;
  };
  net_operating_profit: Money;
  owner_pay: Money;
  other_income: Money;
  other_expense: Money;
  net_income: Money;
};
type Adjustment = { kind: string; label: string; cents: number; code?: string };
type PeriodBlock = {
  start_date: string;
  end_date: string;
  tax: View;
  business: View;
  adjustments: Adjustment[];
  reconciliation: { ties: boolean; owner_pay_cents: number };
  benchmarks: Record<string, Mark> & { comparable: boolean };
  narrative: { sections: { id: string; title: string; body: string }[]; action_items: string[]; text: string };
};
type Review = {
  legal_name: string;
  dba: string;
  period: string;
  team_segment: string;
  start_date: string;
  end_date: string;
  data_readiness: {
    status: string;
    label: string;
    reason: string;
    uncategorized_income_cents: number;
    uncategorized_income_pct: number;
  };
  selected: PeriodBlock;
  ytd: PeriodBlock;
  segment_note: string | null;
  basis_note: string;
};
type Agent = {
  id: number;
  name: string;
  aliases: string[];
  segment: "core" | "soi";
  active: boolean;
  historical: boolean;
  note: string;
};

type Preset = "this_month" | "last_month" | "this_quarter" | "last_quarter" | "ytd" | "custom";

function ymd(value: Date): string {
  const month = String(value.getMonth() + 1).padStart(2, "0");
  const day = String(value.getDate()).padStart(2, "0");
  return `${value.getFullYear()}-${month}-${day}`;
}

function lastDay(year: number, monthIndex: number): Date {
  return new Date(year, monthIndex + 1, 0);
}

function presetQuery(preset: Preset, customStart: string, customEnd: string): string {
  const now = new Date();
  const params = new URLSearchParams();
  if (preset === "this_month") {
    params.set("period", "month");
  } else if (preset === "last_month") {
    const end = lastDay(now.getFullYear(), now.getMonth() - 1);
    params.set("period", "month");
    params.set("end_date", ymd(end));
  } else if (preset === "this_quarter") {
    params.set("period", "quarter");
  } else if (preset === "last_quarter") {
    const quarterStartMonth = Math.floor(now.getMonth() / 3) * 3;
    const end = lastDay(now.getFullYear(), quarterStartMonth - 1);
    params.set("period", "quarter");
    params.set("end_date", ymd(end));
  } else if (preset === "ytd") {
    params.set("period", "ytd");
  } else {
    params.set("period", "custom");
    params.set("start_date", customStart);
    params.set("end_date", customEnd);
  }
  return params.toString();
}

function pct(value: number | null): string {
  return value == null ? "—" : `${value.toFixed(1)}%`;
}

function badgeClass(status: string): string {
  if (status === "healthy" || status === "normal" || status === "goal") return "badge";
  if (status === "watch" || status === "underspend" || status === "low" || status === "high") return "badge warn";
  if (status === "red" || status === "overspend") return "badge bad";
  return "badge muted";
}

function Row({
  label,
  tax,
  business,
  mark,
  sub,
  total,
}: {
  label: string;
  tax: Money;
  business: Money;
  mark?: Mark;
  sub?: boolean;
  total?: boolean;
}) {
  return (
    <tr className={`${total ? "total" : ""} ${sub ? "sub" : ""}`.trim()}>
      <td>{label}</td>
      <td className="num">{money(tax.cents)}</td>
      <td className="num">{pct(tax.pct)}</td>
      <td className="num">{money(business.cents)}</td>
      <td className="num">{pct(business.pct)}</td>
      <td>{mark ? <span className={badgeClass(mark.status)}>{mark.label}</span> : null}</td>
    </tr>
  );
}

function Comparison({ block, title }: { block: PeriodBlock; title: string }) {
  const marks = block.benchmarks;
  return (
    <div className="card">
      <h2>{title}</h2>
      <p className="note">
        {block.start_date} through {block.end_date}
        {block.reconciliation.ties ? " · Tax View and Business View reconcile." : " · Reconciliation is off — check adjustments."}
      </p>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Line</th>
              <th className="num">Tax View</th>
              <th className="num">Tax %</th>
              <th className="num">Business View</th>
              <th className="num">Business %</th>
              <th>Benchmark</th>
            </tr>
          </thead>
          <tbody>
            <Row label="Revenue" tax={block.tax.revenue} business={block.business.revenue} total />
            <Row label="Cost of Sale" tax={block.tax.cost_of_sale.total} business={block.business.cost_of_sale.total} total />
            <Row
              label="1. Agent Splits"
              tax={block.tax.cost_of_sale.agent_splits}
              business={block.business.cost_of_sale.agent_splits}
              mark={marks.agent_splits}
              sub
            />
            <Row
              label="2. Referral Fees"
              tax={block.tax.cost_of_sale.referral_fees}
              business={block.business.cost_of_sale.referral_fees}
              mark={marks.referral_fees}
              sub
            />
            <Row
              label="3. Broker Cost"
              tax={block.tax.cost_of_sale.broker_cost}
              business={block.business.cost_of_sale.broker_cost}
              mark={marks.broker_cost}
              sub
            />
            {block.tax.cost_of_sale.other.cents || block.business.cost_of_sale.other.cents ? (
              <Row
                label="Other cost of sale"
                tax={block.tax.cost_of_sale.other}
                business={block.business.cost_of_sale.other}
                sub
              />
            ) : null}
            <Row label="Gross Profit" tax={block.tax.gross_profit} business={block.business.gross_profit} total />
            <Row
              label="Operating Expenses"
              tax={block.tax.operating_expenses.total}
              business={block.business.operating_expenses.total}
              mark={marks.operating_expenses}
              total
            />
            <Row
              label="1. Lead Gen / Marketing"
              tax={block.tax.operating_expenses.lead_gen}
              business={block.business.operating_expenses.lead_gen}
              mark={marks.lead_gen}
              sub
            />
            <Row
              label="2. People"
              tax={block.tax.operating_expenses.people}
              business={block.business.operating_expenses.people}
              mark={marks.people}
              sub
            />
            <Row
              label="3. Overhead"
              tax={block.tax.operating_expenses.overhead}
              business={block.business.operating_expenses.overhead}
              mark={marks.overhead}
              sub
            />
            <Row
              label="Net Operating Profit"
              tax={block.tax.net_operating_profit}
              business={block.business.net_operating_profit}
              mark={marks.net_profit}
              total
            />
            <Row label="Owner pay (reported separately)" tax={block.tax.owner_pay} business={block.business.owner_pay} />
            <Row label="Tax View net income" tax={block.tax.net_income} business={block.business.net_income} />
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function PnlReviewBoard() {
  const [preset, setPreset] = useState<Preset>("this_month");
  const [segment, setSegment] = useState("all");
  const [customStart, setCustomStart] = useState("");
  const [customEnd, setCustomEnd] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [error, setError] = useState("");
  const [drawer, setDrawer] = useState(false);
  const [saved, setSaved] = useState("");
  const [draft, setDraft] = useState({ name: "", segment: "core", aliases: "", note: "" });

  const query = useMemo(() => {
    const params = new URLSearchParams(presetQuery(preset, customStart, customEnd));
    params.set("team_segment", segment);
    return params.toString();
  }, [preset, segment, customStart, customEnd]);

  async function loadRoster() {
    const payload = await api<{ agents: Agent[] }>("roster");
    setAgents(payload.agents);
  }

  async function load() {
    setError("");
    try {
      if (preset === "custom" && (!customStart || !customEnd)) {
        setError("Custom range needs a start and end date.");
        return;
      }
      setReview(await api<Review>(`reports/pnl-review?${query}`));
      await loadRoster();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not build the P&L review");
    }
  }

  useEffect(() => {
    void load();
    // Load the current month on first paint; later changes use the button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function saveAgent(agent?: Agent) {
    setError("");
    setSaved("");
    try {
      const body = agent
        ? {
            name: agent.name,
            segment: agent.segment,
            aliases: agent.aliases,
            active: agent.active,
            historical: agent.historical,
            note: agent.note,
          }
        : {
            name: draft.name,
            segment: draft.segment,
            aliases: draft.aliases.split(",").map((item) => item.trim()).filter(Boolean),
            note: draft.note,
          };
      await api(agent ? `roster/${agent.id}` : "roster", {
        method: "POST",
        body: JSON.stringify(body),
      });
      setDraft({ name: "", segment: "core", aliases: "", note: "" });
      await loadRoster();
      await load();
      setSaved(agent ? `Saved ${agent.name}.` : "Agent added to the roster.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the roster");
    }
  }

  return (
    <section>
      <h1>P&amp;L Review</h1>
      <p>Tax View is the posted ledger. Business View is the operating business after owner pay and below-the-line items.</p>
      <div className="filters">
        <label>
          Period
          <select value={preset} onChange={(event) => setPreset(event.target.value as Preset)}>
            <option value="this_month">This Month</option>
            <option value="last_month">Last Month</option>
            <option value="this_quarter">This Quarter</option>
            <option value="last_quarter">Last Quarter</option>
            <option value="ytd">YTD</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        {preset === "custom" ? (
          <>
            <label>
              Start
              <input type="date" value={customStart} onChange={(event) => setCustomStart(event.target.value)} />
            </label>
            <label>
              End
              <input type="date" value={customEnd} onChange={(event) => setCustomEnd(event.target.value)} />
            </label>
          </>
        ) : null}
        <label>
          Team
          <select value={segment} onChange={(event) => setSegment(event.target.value)}>
            <option value="all">All</option>
            <option value="core">Core Team</option>
            <option value="soi">SOI-Only</option>
          </select>
        </label>
        <button type="button" onClick={() => void load()}>
          Build review
        </button>
        <button className="secondary" type="button" onClick={() => setDrawer((open) => !open)}>
          {drawer ? "Hide roster" : "Agent roster"}
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {drawer ? (
        <div className="drawer">
          <h2>Core Team vs SOI-Only roster</h2>
          <p className="note">
            Confirmed agents are seeded and stay editable. Unconfirmed names and ops accounts are left off until Mike assigns them.
          </p>
          {saved ? <p className="note">{saved}</p> : null}
          <div className="filters">
            <label>
              Name
              <input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
            </label>
            <label>
              Segment
              <select value={draft.segment} onChange={(event) => setDraft({ ...draft, segment: event.target.value })}>
                <option value="core">Core Team</option>
                <option value="soi">SOI-Only</option>
              </select>
            </label>
            <label>
              Aliases
              <input value={draft.aliases} onChange={(event) => setDraft({ ...draft, aliases: event.target.value })} />
            </label>
            <button type="button" onClick={() => void saveAgent()}>
              Add agent
            </button>
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Segment</th>
                  <th>Status</th>
                  <th>Aliases</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {agents.map((agent) => (
                  <tr key={agent.id}>
                    <td>
                      {agent.name}
                      {agent.note ? <div className="kind">{agent.note}</div> : null}
                    </td>
                    <td>
                      <select
                        value={agent.segment}
                        onChange={(event) =>
                          setAgents((rows) =>
                            rows.map((row) =>
                              row.id === agent.id ? { ...row, segment: event.target.value as "core" | "soi" } : row,
                            ),
                          )
                        }
                      >
                        <option value="core">Core Team</option>
                        <option value="soi">SOI-Only</option>
                      </select>
                    </td>
                    <td>{agent.active ? "Active" : "Inactive"}</td>
                    <td>{agent.aliases.join(", ")}</td>
                    <td>
                      <button className="secondary" type="button" onClick={() => void saveAgent(agent)}>
                        Save
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
      {review ? (
        <>
          {review.data_readiness.status === "expenses_only" ||
          review.data_readiness.status === "missing_closings" ? (
            <p className="banner">
              <strong>{review.data_readiness.label}.</strong> {review.data_readiness.reason}{" "}
              {review.data_readiness.status === "missing_closings"
                ? "Do not treat this period as a finished close."
                : "Do not read gross or net margins until commissions are categorized."}
            </p>
          ) : (
            <p className="note">Data readiness: {review.data_readiness.label}.</p>
          )}
          {review.segment_note ? <p className="note">{review.segment_note}</p> : null}
          <p>
            {review.legal_name} ({review.dba}) · {review.start_date} to {review.end_date}
          </p>
          <p>{review.basis_note}</p>
          <Comparison block={review.selected} title="Selected period" />
          <Comparison block={review.ytd} title="Year to date" />
          <details className="recon" open>
            <summary>Business View adjustments</summary>
            {review.selected.adjustments.length ? (
              <ul>
                {review.selected.adjustments.map((row) => (
                  <li key={`${row.kind}-${row.label}-${row.code || ""}`}>
                    {row.label}: {money(row.cents)}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No owner-pay or below-the-line adjustments in this period.</p>
            )}
            <p>
              Owner pay pulled out of People: {money(review.selected.reconciliation.owner_pay_cents)}. Referral margin
              upside to 10%: {money(review.selected.benchmarks.referral_fees.upside_cents || 0)}.
            </p>
          </details>
          <div className="card narrative">
            <h2>Coaching narrative</h2>
            {review.selected.narrative.sections.map((section) => (
              <p key={section.id}>
                <strong>{section.title}.</strong> {section.body}
              </p>
            ))}
            <h3>Action items</h3>
            <ol>
              {review.selected.narrative.action_items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ol>
          </div>
        </>
      ) : null}
    </section>
  );
}
