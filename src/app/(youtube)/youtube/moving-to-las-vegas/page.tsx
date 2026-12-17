import type { Metadata } from "next";
import { Suspense } from "react";
import { JsonLd } from "@/components/JsonLd";
import { Eyebrow } from "@/components/guide/GuideChrome";
import { YoutubeFooter, YoutubeTopBar } from "@/components/youtube/YoutubeChrome";
import { YoutubeLeadForm } from "@/components/youtube/YoutubeLeadForm";
import {
  YOUTUBE_CANONICAL,
  youtubeContact,
  youtubeCopy,
  youtubeSections,
  youtubeSeo,
} from "@/content/youtubeRelocation";

/**
 * app.therolandteam.com/youtube/moving-to-las-vegas
 * The page the pinned YouTube video should link to.
 */
export const metadata: Metadata = {
  title: youtubeSeo.title,
  description: youtubeSeo.description,
  alternates: { canonical: YOUTUBE_CANONICAL },
  robots: { index: true, follow: true },
  openGraph: {
    type: "website",
    siteName: "The Roland Team",
    title: youtubeSeo.title,
    description: youtubeSeo.description,
    url: YOUTUBE_CANONICAL,
  },
  twitter: {
    card: "summary",
    title: youtubeSeo.title,
    description: youtubeSeo.description,
  },
};

export default function YoutubeRelocationPage() {
  return (
    <div id="top" className="flex min-h-full flex-1 flex-col">
      <JsonLd
        data={{
          "@context": "https://schema.org",
          "@type": "WebPage",
          name: youtubeSeo.title,
          description: youtubeSeo.description,
          url: YOUTUBE_CANONICAL,
          isPartOf: { "@type": "WebSite", name: "The Roland Team", url: "https://app.therolandteam.com" },
          publisher: {
            "@type": "RealEstateAgent",
            name: "The Roland Team",
            telephone: "+1-702-830-9366",
            brand: "LPT Realty",
            areaServed: ["Las Vegas", "Henderson"],
          },
        }}
      />
      <YoutubeTopBar />

      <section className="mx-auto w-full max-w-[1312px] px-5 pt-10 md:px-8 md:pt-20">
        <div className="mx-auto flex max-w-[760px] flex-col items-center text-center">
          <Eyebrow>{youtubeCopy.eyebrow}</Eyebrow>
          <h1 className="mt-4 font-serif text-[44px] font-medium leading-[0.98] tracking-[-0.015em] md:text-[76px]">
            {youtubeCopy.h1}
          </h1>
          <p className="mt-4 font-sans text-[17px] leading-[1.5] text-muted-2 md:text-[20px]">{youtubeCopy.lede}</p>
          <p className="mt-3 font-sans text-[16px] leading-[1.5] text-muted-2 md:text-[18px]">{youtubeCopy.ledeFollow}</p>
        </div>

        <div className="mx-auto mt-8 w-full max-w-[760px] md:mt-10">
          <div className="mb-4 text-center">
            <h2 className="font-serif text-[32px] font-medium leading-[1.05] md:text-[40px]">{youtubeCopy.formTitle}</h2>
            <p className="mt-2 font-sans text-[15px] leading-[1.5] text-muted-2 md:text-[16px]">{youtubeCopy.formBody}</p>
          </div>
          <Suspense fallback={null}>
            <YoutubeLeadForm />
          </Suspense>
        </div>
      </section>

      <section className="mx-auto w-full max-w-[1312px] px-5 pt-16 md:px-8 md:pt-24">
        <div className="flex flex-col gap-3 md:items-center md:text-center">
          <Eyebrow>{youtubeCopy.insideEyebrow}</Eyebrow>
          <h2 className="max-w-[820px] font-serif text-[34px] font-medium leading-[1.05] md:text-[52px]">
            {youtubeCopy.insideTitle}
          </h2>
        </div>
        <div className="mt-7 grid grid-cols-1 gap-3.5 md:mt-10 md:grid-cols-3 md:gap-6">
          {youtubeSections.map((section) => (
            <article key={section.n} className="flex flex-col gap-2.5 rounded-[22px] bg-sand p-6 md:min-h-[230px] md:gap-3 md:p-8">
              <div className="font-serif text-[36px] leading-none text-gold-deep md:text-[44px]">{section.n}</div>
              <h3 className="font-sans text-[18px] font-semibold tracking-[-0.01em] md:text-[20px]">{section.title}</h3>
              <p className="font-sans text-[15px] leading-[1.55] text-muted-2">{section.body}</p>
            </article>
          ))}
        </div>
      </section>

      <section className="mx-auto w-full max-w-[1312px] px-5 pt-8 md:px-8 md:pt-10">
        <div className="rounded-[28px] bg-graphite px-6 py-8 text-sand md:px-12 md:py-12">
          <h2 className="font-serif text-[32px] font-medium leading-[1.05] text-sand md:text-[44px]">{youtubeCopy.localsTitle}</h2>
          <p className="mt-3 max-w-[760px] font-sans text-[16px] leading-[1.55] text-ivory-2 md:text-[18px]">
            {youtubeCopy.localsBody}
          </p>
        </div>
      </section>

      <section className="mx-auto w-full max-w-[800px] px-5 pb-8 pt-16 md:px-8 md:pb-4 md:pt-24">
        <Eyebrow>{youtubeCopy.whyEyebrow}</Eyebrow>
        <h2 className="mt-3 font-serif text-[32px] font-medium leading-[1.08] md:text-[46px]">{youtubeCopy.whyTitle}</h2>
        <p className="mt-4 font-sans text-[16px] leading-[1.6] text-muted-2 md:text-[18px]">{youtubeCopy.whyBody}</p>
        <a
          href={youtubeContact.phoneHref}
          className="mt-6 inline-flex h-12 items-center rounded-full border border-ink px-5 font-sans text-[15px] font-semibold text-ink no-underline"
        >
          {youtubeCopy.callLabel} {youtubeContact.phoneDisplay}
        </a>
      </section>

      <YoutubeFooter />
    </div>
  );
}
