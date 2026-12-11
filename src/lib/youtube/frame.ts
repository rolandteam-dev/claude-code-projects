/** Chrome-free route pasted into the AgentLoft site as an iframe. */
export const YOUTUBE_EMBED_PATH = "/embed/youtube";

/**
 * AgentLoft serves therolandteam.com. Framing is limited to that site.
 * X-Frame-Options is intentionally absent: DENY or SAMEORIGIN would block
 * the iframe, and ALLOW-FROM cannot list both hosts.
 */
export const YOUTUBE_FRAME_ANCESTORS = [
  "https://therolandteam.com",
  "https://www.therolandteam.com",
] as const;

/** postMessage `type` the embed sends so a parent page can match its height. */
export const YOUTUBE_EMBED_RESIZE_TYPE = "roland-youtube-embed";

export function youtubeEmbedContentSecurityPolicy(): string {
  return `frame-ancestors ${YOUTUBE_FRAME_ANCESTORS.join(" ")}`;
}

export function youtubeEmbedHeaders(): { key: string; value: string }[] {
  return [
    {
      key: "Content-Security-Policy",
      value: youtubeEmbedContentSecurityPolicy(),
    },
  ];
}
