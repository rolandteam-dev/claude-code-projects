"use client";

/**
 * Sign-up on the YouTube relocation page. Posts to /api/youtube/lead, which
 * creates the Follow Up Boss person with source YouTube. Attribution (the
 * page URL, its UTM query, and ?v=) is sent with the form and stored on the
 * event. The honeypot and the consent checkbox match the other landing forms.
 */
import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import {
  PINNED_VIDEO_ID,
  YOUTUBE_PATH,
  timelineOptions,
  youtubeConsent,
  youtubeCopy,
  youtubeErrors,
} from "@/content/youtubeRelocation";

const field =
  "box-border h-12 w-full rounded-lg border border-[#d9d4ca] bg-white px-3.5 font-sans text-[16px] text-ink placeholder:text-[#9aa0aa] focus:border-ink focus:outline-none focus:ring-2 focus:ring-ink/10";
const select = `${field} appearance-none bg-[url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 24 24' fill='none' stroke='%2314161b' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E")] bg-[length:16px_16px] bg-[right_16px_center] bg-no-repeat pr-11`;
const labelClass = "font-sans text-[13px] font-semibold text-muted-2";

const VIDEO_ID = /^[A-Za-z0-9_-]{6,20}$/;

export function YoutubeLeadForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [timeline, setTimeline] = useState("");
  const [moveFrom, setMoveFrom] = useState("");
  const [consent, setConsent] = useState(false);
  const [company, setCompany] = useState("");
  const [status, setStatus] = useState<"idle" | "sending" | "error">("idle");
  const [error, setError] = useState("");

  const videoParam = params.get("v") ?? "";
  const video = VIDEO_ID.test(videoParam) ? videoParam : PINNED_VIDEO_ID;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const first = firstName.trim();
    const last = lastName.trim();
    const em = email.trim();
    if (!first) return fail(youtubeErrors.firstName);
    if (!last) return fail(youtubeErrors.lastName);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(em)) return fail(youtubeErrors.email);
    if (phone.replace(/\D/g, "").length < 10) return fail(youtubeErrors.phone);
    if (!consent) return fail(youtubeErrors.consent);

    setStatus("sending");
    setError("");
    const thankYou = `${YOUTUBE_PATH}/thank-you?first=${encodeURIComponent(first)}`;
    try {
      const res = await fetch("/api/youtube/lead", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          firstName: first,
          lastName: last,
          email: em,
          phone: phone.trim(),
          timeline,
          moveFrom: moveFrom.trim(),
          consent: true,
          company,
          video,
          page: window.location.href,
        }),
      });
      const json = (await res.json().catch(() => ({ ok: false }))) as { ok?: boolean; error?: string };
      if (!res.ok || !json.ok) return fail(json.error || youtubeErrors.crm);
      router.push(thankYou);
    } catch {
      fail(youtubeErrors.crm);
    }
  }

  function fail(msg: string) {
    setStatus("error");
    setError(msg);
  }

  return (
    <form
      id="youtube-form"
      onSubmit={submit}
      noValidate
      className="relative box-border w-full scroll-mt-24 rounded-[24px] border border-line-soft bg-white p-5 text-left shadow-[0_24px_60px_rgba(20,22,27,0.10)] md:rounded-[28px] md:p-8"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field id="yt-first" label={youtubeCopy.firstName}>
          <input
            id="yt-first"
            name="firstName"
            type="text"
            autoComplete="given-name"
            value={firstName}
            onChange={(e) => setFirstName(e.target.value)}
            className={field}
            required
          />
        </Field>
        <Field id="yt-last" label={youtubeCopy.lastName}>
          <input
            id="yt-last"
            name="lastName"
            type="text"
            autoComplete="family-name"
            value={lastName}
            onChange={(e) => setLastName(e.target.value)}
            className={field}
            required
          />
        </Field>
        <Field id="yt-email" label={youtubeCopy.email}>
          <input
            id="yt-email"
            name="email"
            type="email"
            autoComplete="email"
            inputMode="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className={field}
            required
          />
        </Field>
        <Field id="yt-phone" label={youtubeCopy.phone}>
          <input
            id="yt-phone"
            name="phone"
            type="tel"
            autoComplete="tel"
            inputMode="tel"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            className={field}
            required
          />
        </Field>
        <Field id="yt-timeline" label={youtubeCopy.timeline} hint={youtubeCopy.optional}>
          <select
            id="yt-timeline"
            name="timeline"
            value={timeline}
            onChange={(e) => setTimeline(e.target.value)}
            className={`${select} ${timeline ? "" : "text-[#9aa0aa]"}`}
          >
            <option value="">{youtubeCopy.timelinePlaceholder}</option>
            {timelineOptions.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </Field>
        <Field id="yt-from" label={youtubeCopy.moveFrom} hint={youtubeCopy.optional}>
          <input
            id="yt-from"
            name="moveFrom"
            type="text"
            autoComplete="off"
            placeholder={youtubeCopy.moveFromPlaceholder}
            value={moveFrom}
            onChange={(e) => setMoveFrom(e.target.value)}
            className={field}
          />
        </Field>
      </div>

      <div className="absolute left-[-9999px] top-auto h-px w-px overflow-hidden" aria-hidden="true">
        <label htmlFor="yt-company">Company</label>
        <input
          id="yt-company"
          name="company"
          type="text"
          tabIndex={-1}
          autoComplete="off"
          value={company}
          onChange={(e) => setCompany(e.target.value)}
        />
      </div>

      <div className="mt-4 flex items-start gap-3">
        <input
          id="yt-consent"
          name="consent"
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          className="mt-[3px] h-[18px] w-[18px] shrink-0 accent-ink"
          required
        />
        <label htmlFor="yt-consent" className="font-sans text-[12px] leading-snug text-muted-2">
          {youtubeConsent}
        </label>
      </div>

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
        {status === "sending" ? youtubeCopy.sending : youtubeCopy.submit}
      </button>
      <p className="mt-3 text-center font-sans text-[13px] text-muted-2">{youtubeCopy.formNote}</p>
    </form>
  );
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className={labelClass}>
        {label} {hint ? <span className="font-normal">({hint})</span> : null}
      </label>
      {children}
    </div>
  );
}
