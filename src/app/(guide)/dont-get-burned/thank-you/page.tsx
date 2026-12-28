import type { Metadata } from "next";
import { guideContact } from "@/content/relocationGuides";
import { burnedGuide } from "@/content/burnedGuide";
import { GuideCover } from "@/components/guide/GuideCover";
import { Eyebrow, GuideFooter, GuideTopBar } from "@/components/guide/GuideChrome";

/** Where the Don't Get Burned guide form lands. The guide opens here. Not indexed. */
export const metadata: Metadata = {
  title: "Your Don't Get Burned guide is ready",
  robots: { index: false, follow: false },
};

/** Only a plain first name is greeted; anything odd in the URL is ignored. */
function cleanFirstName(raw: string | undefined): string {
  const v = (raw ?? "").trim();
  return /^[A-Za-z][A-Za-z' -]{0,29}$/.test(v) ? v : "";
}

export default async function BurnedThankYouPage({
  searchParams,
}: {
  searchParams: Promise<{ first?: string }>;
}) {
  const { first } = await searchParams;
  const name = cleanFirstName(first);

  return (
    <div className="flex min-h-full flex-1 flex-col">
      <GuideTopBar cta={false} />

      <section className="mx-auto flex w-full max-w-[1312px] flex-col gap-4 px-5 pt-12 md:items-center md:gap-[22px] md:px-8 md:pt-[88px] md:text-center">
        <Eyebrow>You&apos;re in</Eyebrow>
        <h1 className="font-serif text-[52px] font-medium leading-[0.98] tracking-[-0.015em] md:text-[88px] md:leading-[1]">
          {name ? `${name}, your guide is ready.` : "Your guide is ready."}
        </h1>
        <p className="max-w-[720px] font-sans text-[17px] leading-[1.5] text-muted-2 md:text-[21px]">
          Open it now. It&apos;s yours to keep, and we sent the link to your email so you can find it again from
          your phone.
        </p>
      </section>

      <section className="mx-auto mt-8 w-full max-w-[1312px] px-5 md:mt-[52px] md:px-8">
        <div className="flex flex-col gap-5 rounded-[24px] bg-sand p-6 md:flex-row md:items-center md:gap-10 md:rounded-[32px] md:p-12">
          <div className="text-[4.2px] md:text-[6px]">
            <GuideCover guide={burnedGuide} showTagline={false} className="shadow-[0_18px_36px_rgba(20,22,27,0.25)]" />
          </div>
          <div className="flex flex-col gap-3 md:gap-4">
            <Eyebrow>{burnedGuide.part}</Eyebrow>
            <h2 className="font-serif text-[34px] font-medium leading-[1.05] md:text-[44px]">{burnedGuide.title}</h2>
            <p className="font-sans text-[15px] leading-[1.5] text-muted-2 md:text-[17px]">{burnedGuide.blurb}</p>
            <div className="mt-1.5">
              <a
                href={burnedGuide.pdfUrl}
                className="inline-flex h-12 items-center rounded-full bg-ink px-[26px] font-sans text-[15px] font-semibold text-white no-underline transition hover:bg-graphite-2"
              >
                Download the PDF
              </a>
            </div>
          </div>
        </div>
      </section>

      <section className="mx-auto mt-8 w-full max-w-[1312px] px-5 md:mt-10 md:px-8">
        <p className="font-sans text-[15px] leading-[1.5] text-muted-2 md:text-center md:text-[17px]">
          Page 8 mentions the New Construction vs Resale guide.{" "}
          <a href="/new-build" className="font-semibold text-ink underline">Get it free here</a>.
        </p>
      </section>

      <section className="mx-auto w-full max-w-[1312px] px-5 pb-16 pt-12 md:px-8 md:pb-24 md:pt-16">
        <div className="flex flex-col gap-5 rounded-[24px] bg-graphite p-7 text-sand md:flex-row md:items-center md:justify-between md:gap-10 md:rounded-[32px] md:px-14 md:py-12">
          <div className="flex flex-col gap-2.5">
            <h2 className="font-serif text-[30px] font-medium leading-[1.1] text-sand md:text-[38px]">
              Want help with your move?
            </h2>
            <p className="font-sans text-[15px] leading-[1.5] text-ivory-2 md:text-[17px]">
              Send me the area you&apos;re looking at and your timeline. Call or text{" "}
              <a href={guideContact.phoneHref} className="text-sand no-underline hover:text-gold-3">
                {guideContact.phoneDisplay}
              </a>
              , or hop on a quick Zoom with Mike. We&apos;ll go over your plans and put together a game plan. No
              pressure.
            </p>
          </div>
          <a
            href={guideContact.bookingUrl}
            className="inline-flex h-14 shrink-0 items-center self-start rounded-full bg-sand px-[30px] font-sans text-[16px] font-semibold text-ink no-underline transition hover:bg-white md:self-auto"
          >
            Book a Zoom
          </a>
        </div>
      </section>

      <GuideFooter />
    </div>
  );
}
