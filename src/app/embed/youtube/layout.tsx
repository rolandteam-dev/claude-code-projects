import type { ReactNode } from "react";

/**
 * No site header, footer, or tracking pixel. The root layout only supplies
 * the document shell. Background stays transparent so the grid can sit inside
 * another site's section. min-height is cleared so the resize message reports
 * the content height rather than the iframe viewport.
 */
export default function YouTubeEmbedLayout({ children }: { children: ReactNode }) {
  return (
    <div className="bg-transparent font-sans text-[var(--color-ink)] antialiased">
      <link rel="preconnect" href="https://fonts.googleapis.com" />
      <link rel="preconnect" href="https://fonts.gstatic.com" crossOrigin="anonymous" />
      {/* eslint-disable-next-line @next/next/no-page-custom-font -- layout stylesheet, same approach as the guide pages */}
      <link
        rel="stylesheet"
        precedence="default"
        href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;0,600&display=swap"
      />
      <style>{`
        html, body {
          background: transparent !important;
          height: auto !important;
          min-height: 0 !important;
        }
      `}</style>
      {children}
    </div>
  );
}
