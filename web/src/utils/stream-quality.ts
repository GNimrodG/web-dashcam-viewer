/**
 * How a recording plays: `auto` (HLS, the quality following the connection),
 * one fixed HLS quality, or `original` (the camera's own file, up to ~46
 * Mbit/s for the 4K front camera).
 */
export type StreamQuality = "auto" | "1080p" | "720p" | "480p" | "original";

export const STREAM_QUALITIES: readonly StreamQuality[] = [
  "auto",
  "1080p",
  "720p",
  "480p",
  "original",
];

export const STREAM_QUALITY_LABELS: Record<StreamQuality, string> = {
  auto: "Auto",
  "1080p": "1080p",
  "720p": "720p",
  "480p": "480p",
  original: "Original",
};

const storageKey = "dashcam.streamQuality";

export function parseStreamQuality(
  value: string | null | undefined,
): StreamQuality {
  return STREAM_QUALITIES.includes(value as StreamQuality)
    ? (value as StreamQuality)
    : "auto";
}

export function savedStreamQuality(): StreamQuality {
  try {
    return parseStreamQuality(localStorage.getItem(storageKey));
  } catch {
    return "auto";
  }
}

export function saveStreamQuality(quality: StreamQuality): void {
  try {
    localStorage.setItem(storageKey, quality);
  } catch {
    // Private mode: it just isn't remembered.
  }
}

/**
 * The hls.js level for a quality: -1 (automatic) for `auto`, else the level
 * of that height (or the closest below it).
 */
export function levelFor(
  quality: StreamQuality,
  levels: readonly { height: number }[],
): number {
  const height = Number.parseInt(quality, 10);
  if (!Number.isFinite(height)) return -1;
  let best = -1;
  levels.forEach((level, index) => {
    if (
      level.height <= height &&
      (best < 0 || level.height > levels[best].height)
    ) {
      best = index;
    }
  });
  return best;
}
