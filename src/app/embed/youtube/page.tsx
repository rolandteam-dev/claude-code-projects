import type { Metadata } from "next";
import { YouTubeEmbedResize } from "@/components/YouTubeEmbedResize";
import { YouTubeFeed } from "@/components/YouTubeFeed";
import { MAX_YOUTUBE_LIMIT, clampVideoLimit, loadYouTubeVideos } from "@/lib/youtube/feed";

/**
 * Hourly. The Atom response is cached on the fetch (`revalidate: 3600`).
 * `?limit=` is read per request, so this page is rendered on demand and a
 * bad YouTube response is not frozen into a static build.
 */
export const revalidate = 3600;

export const metadata: Metadata = {
  title: "Latest videos from Mike Roland",
  description: "Recent videos from Mike Roland and The Roland Team.",
  robots: { index: false, follow: false },
};

export default async function EmbedYouTubePage({
  searchParams,
}: {
  searchParams: Promise<{ limit?: string }>;
}) {
  // Start the cached feed read before the query string so the limit only slices.
  const pending = loadYouTubeVideos(MAX_YOUTUBE_LIMIT);
  const { limit } = await searchParams;
  const videos = (await pending).slice(0, clampVideoLimit(limit));
  return (
    <>
      <YouTubeFeed videos={videos} heading="h1" />
      <YouTubeEmbedResize />
    </>
  );
}
