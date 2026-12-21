"use client";

import { useState } from "react";

import { api, money } from "@/lib/money";
import { currentMonth } from "@/lib/month";

type Line = { name: string; depth: number; cents: number; percent: number | null; kind: string };
type Report = {
  legal_name: string;
  dba: string;
  basis_note: string;
  totals: Record<string, number>;
  lines: Line[];
};

const keys = [
  "Total Income",
  "Total Cost of Goods Sold",
  "Gross Profit",
  "Total Expenses",
  "Net Operating Income",
  "Net Other Income",
  "Net Income",
];

export function ReportsBoard() {
  const [month, setMonth] = useState(currentMonth);
  const [report, setReport] = useState<Report | null>(null);
  const [error, setError] = useState("");
  const [drive, setDrive] = useState("");

  async function load() {
    setError("");
    try {
      setReport(await api<Report>(`reports/pnl?month=${month}`));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not build the P&L");
    }
  }

  async function download(format: "pdf" | "xlsx") {
    const response = await fetch(`/api/proxy/reports/pnl/export?month=${month}&format=${format}`, {
      method: "POST",
    });
    if (!response.ok) {
      setError("Export failed");
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `pnl-${month}.${format}`;
    link.click();
    URL.revokeObjectURL(url);
  }

  async function upload() {
    setError("");
    try {
      const result = await api<{ uploaded: boolean; reason?: string }>(`reports/pnl/drive?month=${month}`, {
        method: "POST",
        body: "{}",
      });
      setDrive(result.uploaded ? "Uploaded to Drive." : result.reason || "Drive is not configured.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Drive upload failed");
    }
  }

  return (
    <section>
      <h1>Profit and Loss</h1>
      <div className="filters">
        <label>
          Month
          <input value={month} onChange={(event) => setMonth(event.target.value)} />
        </label>
        <button type="button" onClick={() => void load()}>
          Build
        </button>
        <button className="secondary" type="button" onClick={() => void download("pdf")}>
          PDF
        </button>
        <button className="secondary" type="button" onClick={() => void download("xlsx")}>
          Excel
        </button>
        <button className="secondary" type="button" onClick={() => void upload()}>
          Save to Drive
        </button>
      </div>
      {error ? <p className="error">{error}</p> : null}
      {drive ? <p className="note">{drive}</p> : null}
      {report ? (
        <>
          <p>
            {report.legal_name} ({report.dba})
          </p>
          <p>{report.basis_note}</p>
          <div className="totals">
            {keys.map((key) => (
              <div key={key}>
                <span>{key}</span>
                <strong>{money(report.totals[key] || 0)}</strong>
              </div>
            ))}
          </div>
          <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Account</th>
                <th className="num">Amount</th>
                <th className="num">% of income</th>
              </tr>
            </thead>
            <tbody>
              {report.lines.map((line, index) => (
                <tr key={`${line.name}-${index}`} className={line.kind === "total" || line.kind === "computed" ? "total" : ""}>
                  <td className={line.depth ? `indent-${Math.min(line.depth, 4)}` : ""}>
                    {line.kind === "header" ? line.name : line.name}
                  </td>
                  <td className="num">{line.kind === "header" ? "" : money(line.cents)}</td>
                  <td className="num">{line.percent == null || line.kind === "header" ? "" : `${line.percent.toFixed(1)}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </>
      ) : null}
    </section>
  );
}
