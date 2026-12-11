import type { Metadata } from "next";
import { YoutubeFooter, YoutubeTopBar } from "@/components/youtube/YoutubeChrome";
import { Eyebrow } from "@/components/guide/GuideChrome";
import { combinedGuidePdfUrl, relocationGuides } from "@/content/relocationGuides";
import { youtubeContact, youtubeCopy } from "@/content/youtubeRelocation";

export const metadata: Metadata = {
  title: "Thank you",
  robots: { index: false, follow: false },
};

function cleanFirstName(raw: string | undefined): string {
  const v = (raw ?? "").trim();
  return /^[A-Za-z][A-Za-z' -]{0,40}$/.test(v) ? v : "";
}

export default async function YoutubeThankYouPage({
  searchParams,
}: {
  searchParams: Promise<{ first?: string }>;
}) {
  const { first } = await searchParams;
  const name = cleanFirstName(first);
  const title = name ? youtubeCopy.thankYouNamed.replace("{name}", name) : youtubeCopy.thankYouTitle;

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <YoutubeTopBar cta={false} />
      <section className="mx-auto flex w-full max-w-[860px] flex-1 flex-col items-start px-5 pb-16 pt-14 md:items-center md:px-8 md:pt-24 md:text-center">
        <Eyebrow>{youtubeCopy.thankYouEyebrow}</Eyebrow>
        <h1 className="mt-4 font-serif text-[44px] font-medium leading-[1] md:text-[68px]">{title}</h1>
        <p className="mt-4 max-w-[640px] font-sans text-[17px] leading-[1.5] text-muted-2 md:text-[20px]">
          {youtubeCopy.thankYouBody}
        </p>

        <div className="mt-8 grid w-full grid-cols-1 gap-4 text-left md:grid-cols-2">
          {relocationGuides.map((guide) => (
            <article key={guide.slug} className="flex h-full flex-col gap-3 rounded-[22px] bg-sand p-6">
              <Eyebrow>{guide.part}</Eyebrow>
              <h2 className="font-serif text-[28px] font-medium leading-[1.05] md:text-[32px]">{guide.title}</h2>
              <p className="font-sans text-[15px] leading-[1.5] text-muted-2">{guide.blurb}</p>
              <div className="mt-auto flex flex-col gap-2 pt-2 sm:flex-row">
                <a
                  href={guide.readUrl}
                  rel="noopener noreferrer"
                  className="inline-flex h-12 items-center justify-center rounded-lg bg-ink px-5 font-sans text-[15px] font-semibold text-white no-underline"
                >
                  {youtubeCopy.readOnline}
                </a>
                <a
                  href={guide.pdfUrl}
                  rel="noopener noreferrer"
                  className="inline-flex h-12 items-center justify-center rounded-lg border border-ink bg-white px-5 font-sans text-[15px] font-semibold text-ink no-underline"
                >
                  {youtubeCopy.downloadPdf}
                </a>
              </div>
            </article>
          ))}
        </div>

        <a
          href={combinedGuidePdfUrl}
          rel="noopener noreferrer"
          className="mt-5 font-sans text-[15px] font-semibold text-ink underline"
        >
          {youtubeCopy.combinedPdf}
        </a>

        <p className="mt-10 font-sans text-[13px] font-semibold uppercase tracking-[0.16em] text-muted-2">
          {youtubeCopy.nextLabel}
        </p>
        <div className="mt-3 flex w-full flex-col gap-3 sm:flex-row sm:justify-center">
          <a
            href={youtubeContact.homesUrl}
            rel="noopener noreferrer"
            className="inline-flex h-12 w-full items-center justify-center rounded-lg bg-ink px-6 font-sans text-[16px] font-semibold text-white no-underline transition hover:opacity-90 sm:w-auto"
          >
            {youtubeCopy.homesLabel}
          </a>
          <a
            href={youtubeContact.contactUrl}
            rel="noopener noreferrer"
            className="inline-flex h-12 w-full items-center justify-center rounded-lg border border-ink bg-white px-6 font-sans text-[16px] font-semibold text-ink no-underline transition hover:bg-sand sm:w-auto"
          >
            {youtubeCopy.contactLabel}
          </a>
        </div>
        <a
          href={youtubeContact.homeValueUrl}
          rel="noopener noreferrer"
          className="mt-4 font-sans text-[15px] font-semibold text-ink underline"
        >
          {youtubeCopy.homeValueLabel}
        </a>
      </section>
      <YoutubeFooter />
    </div>
  );
}
