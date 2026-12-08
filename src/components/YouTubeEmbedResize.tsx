"use client";

import { useEffect } from "react";
import { YOUTUBE_EMBED_RESIZE_TYPE } from "@/lib/youtube/frame";

/**
 * Tells a parent frame the content height. The message is
 * `{ type: "roland-youtube-embed", height: number }`.
 * AgentLoft can ignore it and keep a fixed iframe height.
 */
export function YouTubeEmbedResize() {
  useEffect(() => {
    if (window.parent === window) return;

    const post = () => {
      const height = Math.ceil(document.documentElement.scrollHeight);
      if (height < 1) return;
      window.parent.postMessage({ type: YOUTUBE_EMBED_RESIZE_TYPE, height }, "*");
    };

    post();
    const observer = new ResizeObserver(post);
    observer.observe(document.documentElement);
    window.addEventListener("load", post);
    return () => {
      observer.disconnect();
      window.removeEventListener("load", post);
    };
  }, []);

  return null;
}
