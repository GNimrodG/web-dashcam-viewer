import { useEffect, useRef, type RefObject } from "react";
import { levelFor, type StreamQuality } from "../utils/stream-quality";

type HlsInstance = import("hls.js").default;

/**
 * Plays `originalUrl` or, unless the quality is `original`, the HLS stream at
 * `hlsUrl` in the video element: with hls.js where the browser has Media
 * Source Extensions, natively in Safari. Switching keeps the position and
 * whether it was playing.
 */
export function useVideoStream(
  videoRef: RefObject<HTMLVideoElement | null>,
  originalUrl: string | undefined,
  hlsUrl: string | undefined,
  quality: StreamQuality,
  onError?: (message: string) => void,
): void {
  // Where the last source stopped, to carry on from there in another quality.
  const last = useRef({ url: "", time: 0, playing: false });

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !originalUrl) return;

    const same = last.current.url === originalUrl;
    const resumeAt = same ? last.current.time : 0;
    const wasPlaying = same && last.current.playing;
    let hls: HlsInstance | undefined;
    let cancelled = false;

    const restore = () => {
      if (resumeAt > 0) video.currentTime = resumeAt;
      if (wasPlaying) void video.play().catch(() => undefined);
    };
    video.addEventListener("loadedmetadata", restore, { once: true });

    const playOriginal = () => {
      video.src = originalUrl;
    };

    if (quality === "original" || !hlsUrl) {
      playOriginal();
    } else {
      void import("hls.js")
        .then(({ default: Hls }) => {
          if (cancelled) return;
          if (!Hls.isSupported()) {
            if (video.canPlayType("application/vnd.apple.mpegurl")) {
              video.src = hlsUrl;
            } else {
              playOriginal();
            }
            return;
          }

          hls = new Hls({
            // Start at 720p: a segment's download time is mostly its
            // conversion, so from the small 480p ones the estimate would look
            // like a slow link and Auto would stay there.
            abrEwmaDefaultEstimate: 6_000_000,
            maxBufferLength: 30,
            maxMaxBufferLength: 60,
          });
          hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
            if (hls) hls.currentLevel = levelFor(quality, data.levels);
          });
          hls.on(Hls.Events.ERROR, (_event, data) => {
            if (!data.fatal || !hls) return;
            if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
              hls.recoverMediaError();
            } else {
              onError?.(`Streaming failed (${data.details})`);
            }
          });
          hls.loadSource(hlsUrl);
          hls.attachMedia(video);
        })
        .catch(() => {
          if (!cancelled) playOriginal();
        });
    }

    return () => {
      cancelled = true;
      // Before anything loaded, keep what was asked for (React may set the
      // effect up twice).
      last.current =
        video.readyState > 0
          ? {
              url: originalUrl,
              time: video.currentTime,
              playing: !video.paused,
            }
          : { url: originalUrl, time: resumeAt, playing: wasPlaying };
      video.removeEventListener("loadedmetadata", restore);
      hls?.destroy();
      video.removeAttribute("src");
      video.load();
    };
  }, [videoRef, originalUrl, hlsUrl, quality, onError]);
}
