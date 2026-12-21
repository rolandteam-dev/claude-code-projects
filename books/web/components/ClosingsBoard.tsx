"use client";

import { useEffect, useState } from "react";

import { api, money } from "@/lib/money";

type Closing = {
  id: number;
  file_no: string;
  property_address: string;
  close_date: string;
  side: string;
  stream: string;
  method: string;
  status: string;
  gross_cents: number;
  net_cents: number;
  imbalance_cents: number;
};

type Preview = { balanced: boolean; imbalance_cents: number; error: string };

const empty = {
  file_no: "",
  property_address: "",
  close_date: "",
  side: "buyer",
  stream: "team",
  method: "journal",
  gross: "",
  lpt_fee: "",
  agent_name: "",
  agent_payout: "",
  referral_kind: "none",
  referral: "",
  tc_fee: "",
  bonus: "",
  net: "",
};

const placeholders: Record<string, string> = {
  file_no: "MSR-YYYY-MM-NN",
  property_address: "Property address",
  close_date: "YYYY-MM-DD",
  gross: "0.00",
  lpt_fee: "195.00",
  agent_name: "Agent name",
  agent_payout: "0.00",
  referral: "0.00",
  tc_fee: "300.00",
  net: "0.00",
};

export function ClosingsBoard() {
  const [form, setForm] = useState(empty);
  const [rows, setRows] = useState<Closing[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState("");

  function set<K extends keyof typeof empty>(key: K, value: string) {
    setForm((current) => ({ ...current, [key]: value }));
  }

  function payload() {
    const cents = (value: string) => Math.round(Number(value.replace(/,/g, "")) * 100);
    return {
      file_no: form.file_no,
      property_address: form.property_address,
      close_date: form.close_date,
      side: form.side,
      stream: form.stream,
      method: form.method,
      gross_cents: cents(form.gross),
      lpt_fee_cents: cents(form.lpt_fee),
      agent_name: form.agent_name,
      agent_payout_cents: cents(form.agent_payout),
      referral_kind: form.referral_kind,
      referral_cents: cents(form.referral),
      tc_fee_cents: cents(form.tc_fee),
      bonus_cents: cents(form.bonus),
      net_cents: cents(form.net),
    };
  }

  async function load() {
    const data = await api<{ closings: Closing[] }>("closings");
    setRows(data.closings);
  }

  useEffect(() => {
    load().catch((err: Error) => setError(err.message));
  }, []);

  async function check() {
    setError("");
    try {
      setPreview(await api<Preview>("closings/preview", { method: "POST", body: JSON.stringify(payload()) }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Preview failed");
    }
  }

  async function save(post: boolean) {
    setError("");
    try {
      const saved = await api<Closing>("closings", { method: "POST", body: JSON.stringify(payload()) });
      if (post) await api(`closings/${saved.id}/post`, { method: "POST", body: "{}" });
      await load();
      setPreview(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save the closing");
    }
  }

  return (
    <section>
      <h1>Closings</h1>
      <p>Commission entry (one per closing): gross income, the transaction fee, agent and referral, the coordinator fee, and net cash to checking 8000.</p>
      {error ? <p className="error">{error}</p> : null}
      <form
        className="card grid"
        onSubmit={(event) => {
          event.preventDefault();
          void check();
        }}
      >
        {(
          [
            ["file_no", "File"],
            ["property_address", "Property"],
            ["close_date", "Close date"],
            ["gross", "Gross"],
            ["lpt_fee", "Transaction fee"],
            ["agent_name", "Agent"],
            ["agent_payout", "Agent payout"],
            ["referral", "Referral"],
            ["tc_fee", "Coordinator fee"],
            ["net", "Net to team"],
          ] as const
        ).map(([key, label]) => (
          <label key={key}>
            {label}
            <input
              value={form[key]}
              placeholder={placeholders[key] || ""}
              onChange={(event) => set(key, event.target.value)}
            />
          </label>
        ))}
        <label>
          Side
          <select value={form.side} onChange={(event) => set("side", event.target.value)}>
            <option value="buyer">buyer</option>
            <option value="listing">listing</option>
            <option value="lease">lease</option>
            <option value="referral">referral</option>
          </select>
        </label>
        <label>
          Stream
          <select value={form.stream} onChange={(event) => set("stream", event.target.value)}>
            <option value="team">team</option>
            <option value="soi">soi</option>
            <option value="owner">owner</option>
          </select>
        </label>
        <label className="span-2">
          Method
          <select className="method" value={form.method} onChange={(event) => set("method", event.target.value)}>
            <option value="journal">Commission entry (one per closing)</option>
            <option value="split_deposit">Split deposit (legacy)</option>
          </select>
        </label>
        <label>
          Referral kind
          <select value={form.referral_kind} onChange={(event) => set("referral_kind", event.target.value)}>
            <option value="zillow">zillow</option>
            <option value="other">other</option>
            <option value="none">none</option>
          </select>
        </label>
        <div className="actions">
          <button type="submit">Check equation</button>
          <button className="secondary" type="button" onClick={() => void save(false)}>
            Save draft
          </button>
          <button type="button" onClick={() => void save(true)} disabled={!preview?.balanced}>
            Post journal
          </button>
        </div>
      </form>
      {preview ? (
        <p className={preview.balanced ? "note" : "error"}>
          {preview.balanced ? "The journal balances." : preview.error || `Off by ${money(preview.imbalance_cents)}.`}
        </p>
      ) : null}
      <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>File</th>
            <th>Property</th>
            <th>Date</th>
            <th>Stream</th>
            <th className="num">Gross</th>
            <th className="num">Net</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.id}>
              <td>{row.file_no}</td>
              <td>{row.property_address}</td>
              <td>{row.close_date}</td>
              <td>
                {row.stream} {row.side}
              </td>
              <td className="num">{money(row.gross_cents)}</td>
              <td className="num">{money(row.net_cents)}</td>
              <td>{row.status}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </div>
    </section>
  );
}
