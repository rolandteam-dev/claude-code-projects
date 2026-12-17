import { youtubeContact, youtubeCopy } from "@/content/youtubeRelocation";

/** Slim top bar: wordmark, brokerage, phone, one jump to the form. */
export function YoutubeTopBar({ cta = true }: { cta?: boolean }) {
  return (
    <header className="border-b border-line-soft">
      <div className="mx-auto flex h-[60px] max-w-[1312px] items-center justify-between px-5 md:h-[72px] md:px-8">
        <div className="flex items-baseline gap-3">
          <a href="#top" className="font-sans text-[12px] font-bold uppercase tracking-[0.22em] text-ink no-underline md:text-[13px]">
            The Roland Team
          </a>
          <span className="hidden font-sans text-[12px] tracking-[0.08em] text-muted-2 md:inline">LPT Realty</span>
        </div>
        <div className="flex items-center gap-4 md:gap-7">
          <a
            href={youtubeContact.phoneHref}
            className="hidden font-sans text-[15px] text-ink no-underline hover:text-gold-deep md:inline"
          >
            {youtubeCopy.callLabel} {youtubeContact.phoneDisplay}
          </a>
          {cta ? (
            <a
              href="#youtube-form"
              className="inline-flex h-[38px] items-center rounded-full bg-ink px-4 font-sans text-[13px] font-semibold text-white no-underline transition hover:bg-graphite-2 md:h-11 md:px-[22px] md:text-[14px]"
            >
              {youtubeCopy.cta}
            </a>
          ) : (
            <a
              href={youtubeContact.phoneHref}
              className="inline-flex h-[38px] items-center rounded-full border border-ink px-4 font-sans text-[13px] font-semibold text-ink no-underline md:hidden"
            >
              {youtubeCopy.callLabel}
            </a>
          )}
        </div>
      </div>
    </header>
  );
}

/** Identity, phone, license, privacy, fair housing. No street address. */
export function YoutubeFooter() {
  return (
    <footer className="mt-auto border-t border-line-soft">
      <div className="mx-auto flex max-w-[1312px] flex-col gap-2 px-5 py-7 font-sans text-[13px] leading-[1.5] text-muted-2 md:px-8 md:py-8">
        <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
          <div>{youtubeContact.legalName}</div>
          <div className="flex flex-wrap gap-x-5 gap-y-1">
            <a href={youtubeContact.phoneHref} className="no-underline hover:text-gold-deep">
              {youtubeContact.phoneDisplay}
            </a>
            <a href={`mailto:${youtubeContact.email}`} className="no-underline hover:text-gold-deep">
              {youtubeContact.email}
            </a>
            <a href={youtubeContact.privacyUrl} className="no-underline hover:text-gold-deep" rel="noopener noreferrer">
              {youtubeCopy.privacy}
            </a>
            <span>{youtubeCopy.equalHousing}</span>
          </div>
        </div>
        <p className="m-0 text-[12px]">{youtubeContact.licenseLine}</p>
      </div>
    </footer>
  );
}
