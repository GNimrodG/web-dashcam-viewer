import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Request, Response, Router } from "express";
import { logger } from "../logger.js";
import { getVideoPairById } from "./indexer.js";

/**
 * HLS streaming of a recording at a few lighter qualities, so a player only
 * loads the stretch it plays, at a bitrate its connection can take (the 4K
 * front camera runs at about 46 Mbit/s). Each 6 s segment is converted when it
 * is first asked for: on the Intel GPU (VAAPI) when there is one, else on the
 * CPU. Segments keep the recording's own timeline, so the front and rear
 * players stay in step, and the latest ones are kept in memory.
 */
export const SEGMENT_SEC = 6;

export interface Rendition {
  name: string;
  width: number;
  height: number;
  /** Video bitrate, in kbit/s. */
  kbps: number;
}

export const RENDITIONS: readonly Rendition[] = [
  { name: "480p", width: 854, height: 480, kbps: 1500 },
  { name: "720p", width: 1280, height: 720, kbps: 4000 },
  { name: "1080p", width: 1920, height: 1080, kbps: 8000 },
];

const AUDIO_KBPS = 96;

export type HlsHwaccel = "vaapi" | "software";

export interface HlsSettings {
  hwaccel: HlsHwaccel;
  device: string;
  /** At most this many segments convert at once; the rest wait their turn. */
  maxJobs: number;
  /** Converted segments kept in memory, in bytes. */
  cacheBytes: number;
}

const DEFAULT_DEVICE = "/dev/dri/renderD128";

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function canOpen(path: string): boolean {
  try {
    fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The HLS settings from the environment. */
export function hlsSettings(
  env: NodeJS.ProcessEnv = process.env,
  deviceExists: (path: string) => boolean = canOpen,
): HlsSettings {
  const device = env.HLS_VAAPI_DEVICE?.trim() || DEFAULT_DEVICE;
  const wanted = (env.HLS_HWACCEL ?? "auto").trim().toLowerCase();
  const hwaccel: HlsHwaccel =
    wanted === "vaapi" || (wanted === "auto" && deviceExists(device))
      ? "vaapi"
      : "software";

  return {
    hwaccel,
    device,
    maxJobs: positiveInt(env.HLS_MAX_JOBS, 3),
    cacheBytes: positiveInt(env.HLS_CACHE_MB, 256) * 1024 * 1024,
  };
}

export function findRendition(name: string): Rendition | undefined {
  return RENDITIONS.find((rendition) => rendition.name === name);
}

/** How many segments a recording of `durationSec` has. */
export function segmentCount(durationSec: number): number {
  return Math.max(1, Math.ceil(durationSec / SEGMENT_SEC - 1e-6));
}

/** The playlist listing each quality; players pick one by bandwidth. */
export function masterPlaylist(): string {
  const lines = ["#EXTM3U", "#EXT-X-VERSION:3"];
  for (const rendition of RENDITIONS) {
    const bandwidth = Math.round((rendition.kbps + AUDIO_KBPS) * 1000 * 1.1);
    lines.push(
      `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${rendition.width}x${rendition.height},NAME="${rendition.name}"`,
      `${rendition.name}.m3u8`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The segments of one quality, for a recording of `durationSec`. */
export function mediaPlaylist(
  rendition: Rendition,
  durationSec: number,
): string {
  const count = segmentCount(durationSec);
  const lines = [
    "#EXTM3U",
    "#EXT-X-VERSION:3",
    `#EXT-X-TARGETDURATION:${SEGMENT_SEC}`,
    "#EXT-X-MEDIA-SEQUENCE:0",
    "#EXT-X-PLAYLIST-TYPE:VOD",
  ];
  for (let index = 0; index < count; index++) {
    const length = Math.min(SEGMENT_SEC, durationSec - index * SEGMENT_SEC);
    lines.push(
      `#EXTINF:${length.toFixed(3)},`,
      `${rendition.name}/${index}.ts`,
    );
  }
  lines.push("#EXT-X-ENDLIST");
  return `${lines.join("\n")}\n`;
}

/**
 * The ffmpeg arguments for one segment: `lengthSec` from `startSec` on, scaled
 * to fit `rendition`, as MPEG-TS on the recording's own timeline.
 */
export function segmentArgs(
  filePath: string,
  startSec: number,
  lengthSec: number,
  rendition: Rendition,
  settings: HlsSettings,
): string[] {
  const start = startSec.toFixed(3);
  const length = lengthSec.toFixed(3);
  const { width, height, kbps } = rendition;
  const video =
    settings.hwaccel === "vaapi"
      ? [
          "-hwaccel",
          "vaapi",
          "-hwaccel_device",
          settings.device,
          "-hwaccel_output_format",
          "vaapi",
          "-ss",
          start,
          "-t",
          length,
          "-i",
          filePath,
          // A fixed size: a computed width (-2) crashes the iHD driver.
          "-vf",
          `scale_vaapi=w=${width}:h=${height}:force_original_aspect_ratio=decrease`,
          "-c:v",
          "h264_vaapi",
        ]
      : [
          "-ss",
          start,
          "-t",
          length,
          "-i",
          filePath,
          "-vf",
          `scale=w=${width}:h=${height}:force_original_aspect_ratio=decrease:force_divisible_by=2`,
          "-c:v",
          "libx264",
          "-preset",
          "veryfast",
          "-pix_fmt",
          "yuv420p",
        ];

  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-nostdin",
    ...video,
    "-b:v",
    `${kbps}k`,
    "-maxrate",
    `${Math.round(kbps * 1.25)}k`,
    "-bufsize",
    `${kbps * 2}k`,
    // One keyframe at the start of each segment is all a player needs.
    "-g",
    "600",
    "-c:a",
    "aac",
    "-b:a",
    `${AUDIO_KBPS}k`,
    "-ac",
    "2",
    // Back on the recording's timeline, so segments and channels line up.
    "-output_ts_offset",
    start,
    "-f",
    "mpegts",
    "pipe:1",
  ];
}

/** Recently converted segments, oldest dropped first once over `maxBytes`. */
export class SegmentCache {
  private readonly entries = new Map<string, Buffer>();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  get(key: string): Buffer | undefined {
    const value = this.entries.get(key);
    if (value) {
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: Buffer): void {
    if (value.length > this.maxBytes) return;
    const old = this.entries.get(key);
    if (old) {
      this.bytes -= old.length;
      this.entries.delete(key);
    }
    this.entries.set(key, value);
    this.bytes += value.length;
    for (const [oldest, buffer] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.entries.delete(oldest);
      this.bytes -= buffer.length;
    }
  }

  get size(): number {
    return this.bytes;
  }
}

/** Lets at most `limit` tasks run at once; the rest wait in order. */
export class JobLimiter {
  private running = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(private readonly limit: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.running >= this.limit) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    } else {
      this.running++;
    }
    try {
      return await task();
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.running--;
    }
  }
}

function convert(args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let errors = "";
    ffmpeg.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.on("data", (chunk: Buffer) => {
      if (errors.length < 4000) errors += chunk.toString();
    });
    ffmpeg.on("error", reject);
    ffmpeg.on("close", (code) => {
      const output = Buffer.concat(chunks);
      if (code === 0 && output.length > 0) resolve(output);
      else reject(new Error(`ffmpeg exited ${code}: ${errors.trim()}`));
    });
  });
}

/** Converts segments on demand, sharing one conversion between players. */
export class SegmentStore {
  private readonly cache: SegmentCache;
  private readonly limiter: JobLimiter;
  private readonly inFlight = new Map<string, Promise<Buffer>>();

  constructor(
    readonly settings: HlsSettings,
    private readonly run: (args: string[]) => Promise<Buffer> = convert,
  ) {
    this.cache = new SegmentCache(settings.cacheBytes);
    this.limiter = new JobLimiter(settings.maxJobs);
  }

  segment(
    filePath: string,
    version: number,
    rendition: Rendition,
    index: number,
    durationSec: number,
  ): Promise<Buffer> {
    const key = `${filePath}@${version}:${rendition.name}:${index}`;
    const cached = this.cache.get(key);
    if (cached) return Promise.resolve(cached);
    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const start = index * SEGMENT_SEC;
    const length = Math.min(SEGMENT_SEC, durationSec - start);
    const job = this.limiter
      .run(() =>
        this.run(
          segmentArgs(filePath, start, length, rendition, this.settings),
        ),
      )
      .then((buffer) => {
        this.cache.set(key, buffer);
        return buffer;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, job);
    return job;
  }

  /**
   * Starts converting a segment a player will most likely ask for next, so it
   * is ready (or on its way) when it does.
   */
  prefetch(
    filePath: string,
    version: number,
    rendition: Rendition,
    index: number,
    durationSec: number,
  ): void {
    if (index >= segmentCount(durationSec)) return;
    this.segment(filePath, version, rendition, index, durationSec).catch(
      () => undefined,
    );
  }
}

let shared: SegmentStore | undefined;

/** The one store both the app's own player and the integration API use. */
export function sharedSegmentStore(): SegmentStore {
  shared ??= new SegmentStore(hlsSettings());
  return shared;
}

function recordingFile(id: string, channel: string) {
  if (channel !== "front" && channel !== "rear") return undefined;
  const pair = getVideoPairById(id);
  const file = pair?.channels[channel];
  const durationSec = file?.durationSec ?? pair?.durationSec;
  if (
    !file ||
    !durationSec ||
    !Number.isFinite(durationSec) ||
    durationSec <= 0
  ) {
    return undefined;
  }
  return { file, durationSec };
}

/**
 * Adds the HLS routes under `prefix` (with `:id` and `:channel`):
 * `master.m3u8`, `<quality>.m3u8` and `<quality>/<n>.ts`.
 */
export function addHlsRoutes(
  router: Router,
  prefix: string,
  store: SegmentStore,
): void {
  const notFound = (res: Response) =>
    res.status(404).json({ error: "Not found" });

  router.get(`${prefix}/master.m3u8`, (req: Request, res: Response) => {
    const { id, channel } = req.params as Record<string, string>;
    if (!recordingFile(id, channel)) return notFound(res);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.send(masterPlaylist());
  });

  router.get(`${prefix}/:quality.m3u8`, (req: Request, res: Response) => {
    const { id, channel, quality } = req.params as Record<string, string>;
    const rendition = findRendition(quality);
    const found = recordingFile(id, channel);
    if (!rendition || !found) return notFound(res);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "private, max-age=60");
    res.send(mediaPlaylist(rendition, found.durationSec));
  });

  router.get(
    `${prefix}/:quality/:segment.ts`,
    async (req: Request, res: Response) => {
      const { id, channel, quality, segment } = req.params as Record<
        string,
        string
      >;
      const rendition = findRendition(quality);
      const found = recordingFile(id, channel);
      const index = /^\d{1,5}$/.test(segment) ? Number(segment) : -1;
      if (
        !rendition ||
        !found ||
        index < 0 ||
        index >= segmentCount(found.durationSec)
      ) {
        return notFound(res);
      }

      try {
        const buffer = await store.segment(
          found.file.path,
          found.file.mtimeMs ?? 0,
          rendition,
          index,
          found.durationSec,
        );
        store.prefetch(
          found.file.path,
          found.file.mtimeMs ?? 0,
          rendition,
          index + 1,
          found.durationSec,
        );
        if (res.destroyed) return;
        res.setHeader("Content-Type", "video/mp2t");
        res.setHeader("Cache-Control", "private, max-age=86400");
        res.setHeader("Content-Length", String(buffer.length));
        res.end(buffer);
      } catch (err) {
        logger.warn(
          { err, id, channel, quality, index, hwaccel: store.settings.hwaccel },
          "HLS: segment conversion failed",
        );
        if (!res.headersSent) {
          res.status(500).json({ error: "Segment conversion failed" });
        }
      }
    },
  );
}
