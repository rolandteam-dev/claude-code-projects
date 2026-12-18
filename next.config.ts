import type { NextConfig } from "next";
import { YOUTUBE_EMBED_PATH, youtubeEmbedHeaders } from "./src/lib/youtube/frame";

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      { protocol: "https", hostname: "d8j0ntlcm91z4.cloudfront.net" },
      { protocol: "https", hostname: "cdn.repliers.io" },
    ],
  },
  async headers() {
    // This route only. No X-Frame-Options: a global DENY or SAMEORIGIN would
    // stop therolandteam.com from framing /embed/youtube. frame-ancestors
    // is the allowlist.
    return [{ source: YOUTUBE_EMBED_PATH, headers: youtubeEmbedHeaders() }];
  },
};

export default nextConfig;
