import type { Stats } from "node:fs";
import {
  getClipProbe,
  upsertClipProbe,
  type ClipProbe,
} from "../db/database.js";
import { createLimiter } from "../utils/limit.js";
import { ffprobe } from "./ffprobe.js";

export type ClipVideoInfo = Pick<ClipProbe, "duration" | "width" | "height">;

const limitProbes = createLimiter(4);

function finiteNumber(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Length and resolution of a clip. Reading them starts a process and reads the
 * file, so the result is stored and reused until the file changes.
 */
export async function getClipVideoInfo(
  filePath: string,
  filename: string,
  stats: Pick<Stats, "size" | "mtimeMs">,
  probeFile: typeof ffprobe = ffprobe,
): Promise<ClipVideoInfo> {
  const stored = getClipProbe(filename);
  if (stored?.size === stats.size && stored.mtimeMs === stats.mtimeMs) {
    const { duration, width, height } = stored;
    return { duration, width, height };
  }

  const probe = await limitProbes(() => probeFile(filePath));
  const videoStream = probe.streams.find(
    (stream) => stream.codec_type === "video",
  );
  const info: ClipVideoInfo = {
    duration: finiteNumber(probe.format.duration),
    width: finiteNumber(videoStream?.width),
    height: finiteNumber(videoStream?.height),
  };
  upsertClipProbe({
    filename,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ...info,
  });
  return info;
}
