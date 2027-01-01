"use client";

import Script from "next/script";
import { usePathname, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef } from "react";
import { GA_LINKER_DOMAINS } from "@/lib/analytics/ga";

function isAdminPath(pathname: string): boolean {
  return pathname === "/admin" || pathname.startsWith("/admin/");
}

function GaPageviews({ measurementId }: { measurementId: string }) {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const first = useRef(true);

  useEffect(() => {
    if (isAdminPath(pathname)) return;
    const gtag = (window as unknown as { gtag?: (...args: unknown[]) => void }).gtag;
    if (typeof gtag !== "function") return;
    if (first.current) {
      first.current = false;
      return;
    }
    const query = searchParams.toString();
    gtag("event", "page_view", {
      page_path: query ? `${pathname}?${query}` : pathname,
      page_location: window.location.href,
    });
  }, [measurementId, pathname, searchParams]);

  return null;
}

/**
 * GA4 for public pages on this deployment. The measurement id is resolved on
 * the server and passed in, because a client-side env lookup is not inlined.
 * Off when the id is missing. Admin routes never load the tag.
 */
export function GoogleAnalytics({ measurementId }: { measurementId: string | null }) {
  const pathname = usePathname();
  if (!measurementId || isAdminPath(pathname)) return null;

  return (
    <>
      <Script src={`https://www.googletagmanager.com/gtag/js?id=${measurementId}`} strategy="afterInteractive" />
      <Script id="ga4-init" strategy="afterInteractive">
        {`window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag("js",new Date());gtag("config","${measurementId}",{linker:{domains:${JSON.stringify(GA_LINKER_DOMAINS)}}});`}
      </Script>
      <Suspense fallback={null}>
        <GaPageviews measurementId={measurementId} />
      </Suspense>
    </>
  );
}
