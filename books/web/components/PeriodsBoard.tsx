"use client";

import { useEffect, useState } from "react";

import { api, money } from "@/lib/money";
import { currentMonth } from "@/lib/month";

type Period = { month: string; status: string };
type Source = { id: number; mask: string; name: string };
type Recon = {
  period_id: number;
  source_account_id: number;
  statement_balance_cents: number;
  ledger_balance_cents: number;
  diff_cents: number;
};

export function PeriodsBoard() {
  const [periods, setPeriods] = useState<Period[]>([]);
  const [sources, setSources] = useState<Source[]>([]);
  const [recons, setRecons] = useState<Recon[]>([]);
  const [month, setMonth] = useState(currentMonth);
  const [sourceId, setSourceId] = useState("");
  const [statement, setStatement] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState("");

  async function load() {
    const data = await api<{ periods: Period[]; sources: Source[]; recons: Recon[] }>("periods");
    setPeriods(data.periods);
    setSources(data.sources);
    setRecons(data.recons);
    if (!sourceId && data.sources[0]) setSourceId(String(data.sources[0].id));
  }

  useEffect(() => {
    load().catch((err: Error) => setError(err.message));
  }, []);

  async function move(status: string) {
    setError("");
    try {
      await api(`periods/${month}`, { method: "POST", body: JSON.stringify({ status }) });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change the period");
    }
  }

  async function recon() {
    setError("");
    const cents = Math.round(Number(statement.replace(/,/g, "")) * 100);
    try {
      const data = await api<{ diff_cents: number; ledger_balance_cents: number }>(`periods/${month}/recon`, {
        method: "POST",
        body: JSON.stringify({ source_account_id: Number(sourceId), statement_balance_cents: cents }),
      });
      setResult(`Ledger ${money(data.ledger_balance_cents)}, difference ${money(data.diff_cents)}.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the reconciliation");
    }
  }

  return (
    <section>
      <h1>Periods</h1>
      <p>A closed month rejects new journal lines. Corrections after close are reversing entries in a later open month.</p>
      {error ? <p className="error">{error}</p> : null}
      <div className="filters">
        <label>
          Month
          <input value={month} onChange={(event) => setMonth(event.target.value)} />
        </label>
        <button type="button" onClick={() => void move("in_review")}>
          Mark in review
        </button>
        <button type="button" onClick={() => void move("closed")}>
          Close
        </button>
        <button className="secondary" type="button" onClick={() => void move("open")}>
          Reopen
        </button>
      </div>
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Month</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {periods.map((row) => (
            <tr key={row.month}>
              <td>{row.month}</td>
              <td>{row.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <h2>Statement balance</h2>
      <div className="filters">
        <label>
          Source
          <select value={sourceId} onChange={(event) => setSourceId(event.target.value)}>
            {sources.map((source) => (
              <option key={source.id} value={source.id}>
                {source.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Statement balance
          <input value={statement} onChange={(event) => setStatement(event.target.value)} placeholder="0.00" />
        </label>
        <button type="button" onClick={() => void recon()}>
          Compare
        </button>
      </div>
      {result ? <p className="note">{result}</p> : null}
      <ul>
        {recons.map((row) => (
          <li key={`${row.period_id}-${row.source_account_id}`}>
            Source {row.source_account_id}: statement {money(row.statement_balance_cents)}, ledger{" "}
            {money(row.ledger_balance_cents)}, diff {money(row.diff_cents)}
          </li>
        ))}
      </ul>
    </section>
  );
}
