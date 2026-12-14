import { useEffect, useState, type RefObject } from "react";

/**
 * Whether the video is waiting for data it needs to show: while a source
 * loads, after a seek and when playback stalls.
 */
export function useVideoLoading(
  videoRef: RefObject<HTMLVideoElement | null>,
  source: string | undefined,
): boolean {
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) {
      setLoading(false);
      return;
    }

    const start = () => setLoading(true);
    const settle = () =>
      setLoading(video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA);
    const stop = () => setLoading(false);

    const starts = ["loadstart", "waiting", "seeking"];
    const settles = ["canplay", "canplaythrough", "playing", "seeked"];
    const stops = ["error", "emptied"];
    for (const name of starts) video.addEventListener(name, start);
    for (const name of settles) video.addEventListener(name, settle);
    for (const name of stops) video.addEventListener(name, stop);
    settle();
    return () => {
      for (const name of starts) video.removeEventListener(name, start);
      for (const name of settles) video.removeEventListener(name, settle);
      for (const name of stops) video.removeEventListener(name, stop);
    };
  }, [videoRef, source]);

  return loading;
}
