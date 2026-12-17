/**
 * Paths the app host (app.therolandteam.com) may serve, besides "/" which
 * middleware rewrites to the client hub. A route missing from this list 404s
 * on that host. Previews and localhost are not gated.
 *
 * Keep the tool list in step with the hrefs in src/content/portal.ts and
 * src/components/portal/.
 */

export const APP_PRODUCT_ROOT = "/portal";

export const APP_HOST_TOOLS = [
  "/listings",
  "/home-value",
  "/mortgage-pre-approval",
  "/down-payment-assistance",
  "/contact",
  // YouTube relocation landing page. The form posts to /api/youtube/lead,
  // which never reaches middleware.
  "/youtube",
];

function startsWithPath(pathname: string, base: string): boolean {
  // "/listings" matches "/listings" and "/listings/123", not "/listings-foo".
  return pathname === base || pathname.startsWith(`${base}/`);
}

/** True when the app host should serve this path (not counting the root rewrite). */
export function appHostToolAllowed(pathname: string): boolean {
  return (
    startsWithPath(pathname, APP_PRODUCT_ROOT) ||
    APP_HOST_TOOLS.some((base) => startsWithPath(pathname, base))
  );
}
