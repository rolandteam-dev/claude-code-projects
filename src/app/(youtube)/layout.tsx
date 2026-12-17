import type { Metadata } from "next";
import { FollowUpBossPixel } from "@/components/FollowUpBossPixel";
import { YOUTUBE_ORIGIN } from "@/content/youtubeRelocation";

/**
 * Chrome for the YouTube relocation page. Own top bar and footer, no
 * marketing nav, same display serif as the other landing pages. The font
 * stylesheet uses display=swap so the heading paints with Georgia before
 * Cormorant arrives.
 */
export const metadata: Metadata = {
  metadataBase: new URL(YOUTUBE_ORIGIN),
  title: {
    default: "The Roland Team",
    template: "%s | The Roland Team",
  },
  applicationName: "The Roland Team",
};

export default function YoutubeLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <>
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
      {/* eslint-disable-next-line @next/next/no-page-custom-font -- App Router layout; the rule assumes pages/_document */}
      <link
        rel="stylesheet"
        precedence="default"
        href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;0,600&display=swap"
      />
      <main className="flex flex-1 flex-col bg-white font-sans text-ink antialiased">{children}</main>
      {/* Pageview tracking stays. The pixel's chat card is position:fixed and
          covers the form on a phone, so that iframe is hidden. */}
      <style>{`body > iframe[style*="position: fixed"] { display: none !important; }`}</style>
      <FollowUpBossPixel />
    </>
  );
}
