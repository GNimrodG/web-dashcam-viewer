import { spawn } from "node:child_process";
import fs from "node:fs";
import type { Request, Response } from "express";
import { logger } from "../logger.js";

/**
 * A lighter, 720p copy of a recording made while it is watched, for players
 * on a slow link (the camera's 4K front video runs at about 46 Mbit/s). It
 * streams as fragmented MP4 from `startSec` on: it cannot be seeked by byte
 * ranges, so a player that seeks asks again with a new start.
 *
 * With `PREVIEW_HWACCEL=vaapi` (or `auto` and a render node present) the GPU
 * decodes, scales and encodes it; otherwise the CPU does.
 */
export type PreviewHwaccel = "vaapi" | "software";

export interface PreviewSettings {
  hwaccel: PreviewHwaccel;
  device: string;
  /** Video bitrate, in kbit/s. */
  bitrateKbps: number;
  /** At most this many previews run at once; more are refused (503). */
  maxStreams: number;
}

const DEFAULT_DEVICE = "/dev/dri/renderD128";

function positiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** The preview settings from the environment. */
export function previewSettings(
  env: NodeJS.ProcessEnv = process.env,
  deviceExists: (path: string) => boolean = canOpen,
): PreviewSettings {
  const device = env.PREVIEW_VAAPI_DEVICE?.trim() || DEFAULT_DEVICE;
  const wanted = (env.PREVIEW_HWACCEL ?? "auto").trim().toLowerCase();
  let hwaccel: PreviewHwaccel = "software";
  if (wanted === "vaapi" || (wanted === "auto" && deviceExists(device))) {
    hwaccel = "vaapi";
  }

  return {
    hwaccel,
    device,
    bitrateKbps: positiveInt(env.PREVIEW_BITRATE_KBPS, 4000),
    maxStreams: positiveInt(env.PREVIEW_MAX_STREAMS, 2),
  };
}

function canOpen(path: string): boolean {
  try {
    fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** The ffmpeg arguments for a preview of `filePath` from `startSec` on. */
export function previewArgs(
  filePath: string,
  startSec: number,
  settings: PreviewSettings,
): string[] {
  const start = Math.max(0, startSec).toFixed(3);
  const bitrate = settings.bitrateKbps;
  const rate = [
    "-b:v",
    `${bitrate}k`,
    "-maxrate",
    `${Math.round(bitrate * 1.25)}k`,
    "-bufsize",
    `${bitrate * 2}k`,
    // A keyframe every 2 s, so each fragment can start playing.
    "-g",
    "60",
  ];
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
          "-i",
          filePath,
          // A fixed size: a computed width (-2) crashes the iHD driver.
          "-vf",
          "scale_vaapi=w=1280:h=720:force_original_aspect_ratio=decrease",
          "-c:v",
          "h264_vaapi",
        ]
      : [
          "-ss",
          start,
          "-i",
          filePath,
          "-vf",
          "scale=-2:720",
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
    ...rate,
    "-c:a",
    "aac",
    "-b:a",
    "96k",
    "-ac",
    "2",
    "-f",
    "mp4",
    "-movflags",
    "frag_keyframe+empty_moov+default_base_moof",
    "pipe:1",
  ];
}

let running = 0;

/**
 * Streams a preview of `filePath` from `startSec` on; stops converting as soon
 * as the player goes away.
 */
export function streamPreview(
  req: Request,
  res: Response,
  filePath: string,
  startSec: number,
  settings: PreviewSettings,
): void {
  if (running >= settings.maxStreams) {
    res.setHeader("Retry-After", "2");
    res.status(503).json({ error: "Too many previews at once" });
    return;
  }

  running++;
  const ffmpeg = spawn("ffmpeg", previewArgs(filePath, startSec, settings), {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let errors = "";
  let finished = false;
  const finish = () => {
    if (!finished) {
      finished = true;
      running--;
    }
  };

  ffmpeg.stderr.on("data", (chunk: Buffer) => {
    if (errors.length < 4000) errors += chunk.toString();
  });
  ffmpeg.on("error", (err) => {
    finish();
    logger.error({ err }, "Preview: ffmpeg could not start");
    if (!res.headersSent) {
      res.status(500).json({ error: "Preview unavailable" });
    } else {
      res.destroy();
    }
  });
  ffmpeg.on("close", (code, signal) => {
    finish();
    if (code !== 0 && signal === null) {
      logger.warn(
        { code, errors: errors.trim(), hwaccel: settings.hwaccel },
        "Preview: ffmpeg failed",
      );
      if (!res.headersSent) {
        res.status(500).json({ error: "Preview failed" });
        return;
      }
      res.destroy();
      return;
    }
    res.end();
  });

  ffmpeg.stdout.once("data", () => {
    res.status(200);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Cache-Control", "no-store");
  });
  ffmpeg.stdout.on("data", (chunk: Buffer) => {
    if (!res.write(chunk)) {
      ffmpeg.stdout.pause();
      res.once("drain", () => ffmpeg.stdout.resume());
    }
  });

  // The player went away (or seeked, which asks again): stop converting.
  res.on("close", () => {
    if (ffmpeg.exitCode === null && ffmpeg.signalCode === null) {
      ffmpeg.kill("SIGKILL");
    }
  });
  req.on("aborted", () => ffmpeg.kill("SIGKILL"));
}
