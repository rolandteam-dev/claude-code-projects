import { YOUTUBE_COPY } from "@/lib/youtube/copy";
import {
  DEFAULT_YOUTUBE_LIMIT,
  SUBSCRIBE_URL,
  formatVideoDate,
  loadYouTubeVideos,
  type YouTubeVideo,
} from "@/lib/youtube/feed";

/**
 * Latest uploads from Mike Roland's channel. Server component: pass `videos`
 * when the caller already loaded them, or omit them and pass `limit` to fetch.
 * Used by `/embed/youtube` and available to our own pages.
 */
export async function YouTubeFeed({
  videos,
  limit = DEFAULT_YOUTUBE_LIMIT,
  heading = "h2",
}: {
  videos?: YouTubeVideo[];
  limit?: number;
  heading?: "h1" | "h2";
}) {
  const list = videos ?? (await loadYouTubeVideos(limit));
  const Heading = heading;

  return (
    <section aria-label={YOUTUBE_COPY.sectionLabel} className="bg-transparent px-4 py-5 sm:px-6">
      <div className="mx-auto max-w-5xl">
        <div className="mb-5 flex flex-col items-start gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-sans text-[0.68rem] font-semibold uppercase tracking-[0.22em] text-[var(--color-gold-deep)]">
              {YOUTUBE_COPY.eyebrow}
            </p>
            <Heading className="mt-1 font-serif text-[1.65rem] font-medium leading-tight text-[var(--color-ink)]">
              {YOUTUBE_COPY.heading}
            </Heading>
          </div>
          <a
            href={SUBSCRIBE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="btn px-4 py-2.5 text-[0.68rem]"
          >
            {YOUTUBE_COPY.subscribe}
          </a>
        </div>

        {list.length === 0 ? (
          <p className="font-sans text-sm text-[var(--color-muted)]">{YOUTUBE_COPY.empty}</p>
        ) : (
          <ul className="grid list-none grid-cols-1 gap-4 p-0 sm:grid-cols-2 lg:grid-cols-3">
            {list.map((video) => {
              const date = formatVideoDate(video.publishedAt);
              return (
                <li key={video.id} className="min-w-0">
                  <a
                    href={video.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={video.title}
                    className="group flex h-full flex-col border border-[var(--color-line)] bg-white/90 no-underline shadow-[0_1px_2px_rgba(20,22,27,0.04)]"
                  >
                    {/* YouTube already hosts these stills. A plain img avoids proxying i.ytimg.com through the optimizer. */}
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={video.thumbnailUrl}
                      alt=""
                      width={480}
                      height={360}
                      loading="lazy"
                      decoding="async"
                      className="aspect-video w-full bg-[var(--color-sand)] object-cover"
                    />
                    <span className="flex flex-1 flex-col gap-1 px-3 py-3">
                      <span className="line-clamp-2 font-sans text-[0.92rem] font-semibold leading-snug text-[var(--color-ink)] group-hover:text-[var(--color-gold-deep)]">
                        {video.title}
                      </span>
                      {date ? (
                        <time
                          dateTime={video.publishedAt}
                          className="font-sans text-[0.75rem] font-normal text-[var(--color-muted)]"
                        >
                          {date}
                        </time>
                      ) : null}
                    </span>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
