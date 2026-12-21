"use client";

import { useEffect, useMemo, useState } from "react";

import { api, money } from "@/lib/money";
import { currentMonth } from "@/lib/month";

type Account = { code: string; path: string; section: string; postable: boolean; active: boolean };
type Suggestion = {
  account_code: string | null;
  account_path: string | null;
  confidence_bps: number;
  rationale: string;
  kind: string;
  parity_exception: boolean;
};
type Txn = {
  id: number;
  date: string | null;
  merchant: string;
  amount_cents: number;
  direction: "in" | "out";
  mask: string;
  status: string;
  suggestion: Suggestion | null;
};

export function ReviewBoard() {
  const [month, setMonth] = useState(currentMonth);
  const [status, setStatus] = useState("");
  const [mask, setMask] = useState("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Txn[]>([]);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState<number | null>(null);

  async function load() {
    setError("");
    const params = new URLSearchParams();
    if (month) params.set("month", month);
    if (status) params.set("status", status);
    if (mask) params.set("mask", mask);
    if (q) params.set("q", q);
    try {
      const data = await api<{ transactions: Txn[] }>(`transactions?${params.toString()}`);
      setRows(data.transactions);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load transactions");
    }
  }

  useEffect(() => {
    api<{ accounts: Account[] }>("accounts")
      .then((data) => setAccounts(data.accounts.filter((row) => row.postable && row.active)))
      .catch((err: Error) => setError(err.message));
  }, []);

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [month, status, mask]);

  const grouped = useMemo(() => {
    const groups = new Map<string, Account[]>();
    for (const account of accounts) {
      const list = groups.get(account.section) || [];
      list.push(account);
      groups.set(account.section, list);
    }
    return groups;
  }, [accounts]);

  async function decide(id: number, body: Record<string, unknown>) {
    setBusy(id);
    setError("");
    try {
      const result = await api<{ applied: number }>(`transactions/${id}/decide`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setNotice(`Saved. ${result.applied} transaction${result.applied === 1 ? "" : "s"} updated.`);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setBusy(null);
    }
  }

  async function demo() {
    setError("");
    try {
      await api("dev/demo", { method: "POST", body: "{}" });
      setNotice("Synthetic October sample loaded.");
      setMonth("2026-10");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Demo seed is off");
    }
  }

  return (
    <section>
      <h1>Review</h1>
      <p>Confirm a category, or leave Ask, equity, and commission deposits for a person.</p>
      {error ? <p className="error">{error}</p> : null}
      {notice ? <p className="note">{notice}</p> : null}
      <div className="filters">
        <label>
          Month
          <input value={month} onChange={(event) => setMonth(event.target.value)} placeholder={currentMonth()} />
        </label>
        <label>
          Status
          <select value={status} onChange={(event) => setStatus(event.target.value)}>
            <option value="">All</option>
            <option value="suggested">Suggested</option>
            <option value="needs_closing">Needs closing</option>
            <option value="posted">Posted</option>
            <option value="pending">Pending</option>
            <option value="conflict">Conflict</option>
          </select>
        </label>
        <label>
          Account
          <select value={mask} onChange={(event) => setMask(event.target.value)}>
            <option value="">All</option>
            {["8000", "5283", "2174", "6641", "1465", "3105", "3091", "5166", "3007"].map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </label>
        <label>
          Merchant
          <input value={q} onChange={(event) => setQ(event.target.value)} />
        </label>
        <button className="secondary" type="button" onClick={() => void load()}>
          Search
        </button>
        <button className="secondary" type="button" onClick={() => void demo()}>
          Load synthetic sample
        </button>
      </div>
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Date</th>
            <th>Merchant</th>
            <th>Acct</th>
            <th className="num">Amount</th>
            <th>Suggestion</th>
            <th>Action</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <TxnRow
              key={row.id}
              txn={row}
              grouped={grouped}
              busy={busy === row.id}
              onDecide={(body) => decide(row.id, body)}
            />
          ))}
          {rows.length === 0 ? (
            <tr>
              <td colSpan={6}>No transactions for this filter.</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      </div>
    </section>
  );
}

function suggestionKindLabel(suggestion: Suggestion): string {
  if (suggestion.kind === "payroll_cash") {
    return "Gusto payroll withdrawal — ignore after payroll import";
  }
  return `${suggestion.kind.replaceAll("_", " ")} · ${Math.round(suggestion.confidence_bps / 100)}%`;
}

function TxnRow({
  txn,
  grouped,
  busy,
  onDecide,
}: {
  txn: Txn;
  grouped: Map<string, Account[]>;
  busy: boolean;
  onDecide: (body: Record<string, unknown>) => void;
}) {
  const [code, setCode] = useState(txn.suggestion?.account_code || "");
  const [createRule, setCreateRule] = useState(false);
  const [bulk, setBulk] = useState(false);
  const locked = txn.status === "posted" || txn.status === "pending";
  return (
    <tr>
      <td>{txn.date}</td>
      <td>
        {txn.merchant}
        <div className="kind">{txn.status}</div>
      </td>
      <td>{txn.mask}</td>
      <td className={`num ${txn.direction}`}>{money(txn.direction === "out" ? txn.amount_cents : -txn.amount_cents)}</td>
      <td className="suggest">
        <div>{txn.suggestion?.account_path || "—"}</div>
        <div className={txn.suggestion?.kind === "payroll_cash" ? "kind plain" : "kind"}>
          {txn.suggestion ? suggestionKindLabel(txn.suggestion) : ""}
          {txn.suggestion?.parity_exception ? " · parity exception" : ""}
        </div>
        <div>{txn.suggestion?.rationale}</div>
      </td>
      <td>
        {locked ? null : (
          <div className="actions">
            <select value={code} onChange={(event) => setCode(event.target.value)}>
              <option value="">Choose account</option>
              {[...grouped.entries()].map(([section, list]) => (
                <optgroup key={section} label={section}>
                  {list.map((account) => (
                    <option key={account.code} value={account.code}>
                      {account.path}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
            <label className="check">
              <input type="checkbox" checked={createRule} onChange={(event) => setCreateRule(event.target.checked)} />
              Save rule
            </label>
            <label className="check">
              <input type="checkbox" checked={bulk} onChange={(event) => setBulk(event.target.checked)} />
              Same merchant
            </label>
            <button type="button" disabled={busy || !code} onClick={() => onDecide({ account_code: code, create_rule: createRule, bulk })}>
              Confirm
            </button>
            <button className="secondary" type="button" disabled={busy} onClick={() => onDecide({ ignore: true })}>
              Ignore
            </button>
          </div>
        )}
      </td>
    </tr>
  );
}
