"use client";

/**
 * Contact form embedded (iframe) on an agent's personal page. Posts to
 * /api/agent-lead with the page's slug; the server assigns the lead to that
 * agent in Follow Up Boss. See src/content/agentPages.ts.
 */
import { useState } from "react";
import { agentFormConsent } from "@/content/agentPages";

const field =
  "box-border h-12 w-full rounded-lg border border-[#d9d4ca] bg-white px-3.5 font-sans text-[16px] text-ink placeholder:text-[#9aa0aa] focus:border-ink focus:outline-none focus:ring-2 focus:ring-ink/10";
const label = "font-sans text-[13px] font-semibold text-muted-2";

export function AgentLeadForm({ slug, agentFirstName }: { slug: string; agentFirstName: string }) {
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [message, setMessage] = useState("");
  const [company, setCompany] = useState(""); // honeypot, stays empty for humans
  const [status, setStatus] = useState<"idle" | "sending" | "done" | "error">("idle");
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!firstName.trim()) return fail("Please add your first name.");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return fail("That email does not look right.");
    if (phone.trim() && phone.replace(/\D/g, "").length < 10) return fail("That phone number does not look right.");

    setStatus("sending");
    setError("");
    try {
      const res = await fetch("/api/agent-lead", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          slug,
          firstName: firstName.trim(),
          lastName: lastName.trim(),
          email: email.trim(),
          phone: phone.trim(),
          message: message.trim(),
          company,
          // The embedding page's URL when the browser shares it, else this form's.
          page: document.referrer || window.location.href,
        }),
      });
      const json = (await res.json().catch(() => ({ ok: false }))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) return fail(json.error || "Something went wrong on our end.");
      setStatus("done");
    } catch {
      fail("Something went wrong on our end.");
    }
  }

  function fail(msg: string) {
    setStatus("error");
    setError(msg);
  }

  if (status === "done") {
    return (
      <div className="box-border w-full rounded-xl border border-[#d9d4ca] bg-white p-6 text-center">
        <p className="font-sans text-[18px] font-semibold text-ink">Thank you, {firstName.trim()}.</p>
        <p className="mt-2 font-sans text-[15px] text-muted-2">{agentFirstName} will be in touch with you shortly.</p>
      </div>
    );
  }

  return (
    <form onSubmit={submit} noValidate className="relative box-border w-full">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="al-first" className={label}>
            First name
          </label>
          <input
            id="al-first"
            name="firstName"
            type="text"
            autoComplete="given-name"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            className={field}
            required
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="al-last" className={label}>
            Last name
          </label>
          <input
            id="al-last"
            name="lastName"
            type="text"
            autoComplete="family-name"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            className={field}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="al-email" className={label}>
            Email
          </label>
          <input
            id="al-email"
            name="email"
            type="email"
            autoComplete="email"
            inputMode="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={field}
            required
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="al-phone" className={label}>
            Phone <span className="font-normal">(optional)</span>
          </label>
          <input
            id="al-phone"
            name="phone"
            type="tel"
            autoComplete="tel"
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            className={field}
          />
        </div>
        <div className="flex flex-col gap-1.5 sm:col-span-2">
          <label htmlFor="al-message" className={label}>
            Message <span className="font-normal">(optional)</span>
          </label>
          <textarea
            id="al-message"
            name="message"
            rows={3}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder={`What can ${agentFirstName} help you with?`}
            className={`${field} h-auto py-3`}
          />
        </div>
      </div>

      {/* Honeypot: hidden from people, filled by bots. */}
      <div className="absolute left-[-9999px] top-auto h-px w-px overflow-hidden" aria-hidden="true">
        <label htmlFor="al-company">Company</label>
        <input
          id="al-company"
          name="company"
          type="text"
          tabIndex={-1}
          autoComplete="off"
          value={company}
          onChange={(e) => setCompany(e.target.value)}
        />
      </div>

      <p className="mt-3 font-sans text-[12px] leading-snug text-muted-2">{agentFormConsent}</p>

      {status === "error" && (
        <p role="alert" className="mt-3 font-sans text-[14px] font-medium text-red-700">
          {error}
        </p>
      )}

      <button
        type="submit"
        disabled={status === "sending"}
        className="mt-4 h-12 w-full rounded-lg bg-ink px-6 font-sans text-[16px] font-semibold text-white transition hover:opacity-90 disabled:opacity-60"
      >
        {status === "sending" ? "Sending…" : `Send to ${agentFirstName}`}
      </button>
    </form>
  );
}
