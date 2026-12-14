import { createHash, timingSafeEqual } from "node:crypto";
import type { VideoPair } from "../types.js";

/** A point of interest in a recording: marked by hand, or the camera's save beep. */
export interface IntegrationPoiSource {
  id: string;
  timeSec: number;
  label: string;
  kind?: string;
}

export interface IntegrationPoi {
  id: string;
  /** Seconds from the recording's start. */
  timeSec: number;
  /** When it happened (UTC). */
  time: string;
  label: string;
  kind: "manual" | "camera-save";
}

/** Tokens shorter than this are refused, so a weak one never opens the API. */
export const MIN_API_TOKEN_LENGTH = 32;

/** One request returns at most this many recordings. */
export const MAX_RECORDINGS_PER_REQUEST = 5_000;

/** The longest stretch one request may ask for. */
export const MAX_RANGE_MS = 400 * 24 * 60 * 60 * 1000;

export interface IntegrationRecording {
  id: string;
  startTime: string;
  endTime: string;
  durationSec: number;
  startLocationName?: string;
  endLocationName?: string;
  important: boolean;
  channels: ("front" | "rear")[];
  pois: IntegrationPoi[];
}

/**
 * The API tokens from `API_TOKEN` (several may be given, separated by commas or
 * whitespace). Tokens shorter than {@link MIN_API_TOKEN_LENGTH} are dropped and
 * reported in `rejected`.
 */
export function parseApiTokens(value: string | undefined): {
  tokens: string[];
  rejected: number;
} {
  const all = (value ?? "")
    .split(/[\s,]+/)
    .map((token) => token.trim())
    .filter(Boolean);
  const tokens = all.filter((token) => token.length >= MIN_API_TOKEN_LENGTH);
  return { tokens, rejected: all.length - tokens.length };
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Whether an `Authorization: Bearer <token>` header carries one of the
 * configured tokens. Digests are compared in constant time, so the answer
 * does not leak how much of a token matched.
 */
export function hasValidApiToken(
  authorization: string | undefined,
  tokens: readonly string[],
): boolean {
  if (!authorization || tokens.length === 0) return false;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization);
  if (!match) return false;
  const offered = digest(match[1]);
  let found = false;
  for (const token of tokens) {
    // Check every token so the time taken does not tell which one matched.
    if (timingSafeEqual(offered, digest(token))) found = true;
  }
  return found;
}

/** A time from a query string (ISO 8601 with an offset, or epoch milliseconds). */
export function parseQueryTime(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const text = value.trim();
  const ms = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The recordings that overlap the stretch from `fromMs` to `toMs`, oldest
 * first; at most `limit`. A recording without a start time or a length cannot
 * be placed in time and is left out. Each carries its points of interest from
 * `poisByVideo`, with when they happened.
 */
export function recordingsBetween(
  pairs: readonly VideoPair[],
  fromMs: number,
  toMs: number,
  limit = MAX_RECORDINGS_PER_REQUEST,
  poisByVideo: ReadonlyMap<string, readonly IntegrationPoiSource[]> = new Map(),
): IntegrationRecording[] {
  const found: { startMs: number; recording: IntegrationRecording }[] = [];
  for (const pair of pairs) {
    const startMs = pair.startTime ? Date.parse(pair.startTime) : Number.NaN;
    const durationSec = pair.durationSec ?? 0;
    if (
      !Number.isFinite(startMs) ||
      !Number.isFinite(durationSec) ||
      durationSec <= 0
    )
      continue;
    const endMs = startMs + durationSec * 1000;
    if (endMs <= fromMs || startMs >= toMs) continue;

    const channels = (["front", "rear"] as const).filter(
      (channel) => pair.channels[channel],
    );
    found.push({
      startMs,
      recording: {
        id: pair.id,
        startTime: new Date(startMs).toISOString(),
        endTime: new Date(endMs).toISOString(),
        durationSec,
        startLocationName: pair.startLocationName,
        endLocationName: pair.endLocationName,
        important: channels.some(
          (channel) => pair.channels[channel]?.important === true,
        ),
        channels: [...channels],
        pois: (poisByVideo.get(pair.id) ?? [])
          .filter(
            (poi) =>
              Number.isFinite(poi.timeSec) &&
              poi.timeSec >= 0 &&
              poi.timeSec <= durationSec,
          )
          .map((poi) => ({
            id: poi.id,
            timeSec: poi.timeSec,
            time: new Date(startMs + poi.timeSec * 1000).toISOString(),
            label: poi.label,
            kind: poi.kind === "camera-save" ? "camera-save" : "manual",
          })),
      },
    });
  }

  return found
    .sort((a, b) => a.startMs - b.startMs)
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.recording);
}
