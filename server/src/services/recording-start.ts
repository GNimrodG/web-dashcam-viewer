import type { VideoPair } from "../types.js";
import {
  getDashcamTimeZone,
  parseDashcamPairIdTimeIso,
  plateTimeZone,
} from "../utils/dashcam-time.js";
import { getRecordingStartTime, getRecordingTimeZone } from "../db/database.js";

const DASHCAM_TIME_ZONE = getDashcamTimeZone();

/**
 * The time zone a recording's filename was written in, when it is not the
 * default: set for the recording (with a GPX upload), else for the camera of
 * the car it was recorded in (by licence plate).
 */
export function recordingTimeZone(
  pair: Pick<VideoPair, "id" | "licensePlate">,
  storedTimeZone: string | undefined,
): string | undefined {
  return storedTimeZone || plateTimeZone(pair.licensePlate);
}

/**
 * Sets when the recording started: a start time set by hand always wins, then
 * the filename's time in the recording's own time zone (see
 * {@link recordingTimeZone}), then the files' own start (the filename's time
 * in the default zone, or the time in the file for other names).
 */
export function applyPairStartTime(
  pair: VideoPair,
  stored?: { startTime?: string; timeZone?: string },
): void {
  // Read from the database unless the caller already has them.
  const startTime = stored ? stored.startTime : getRecordingStartTime(pair.id);
  const storedTimeZone = stored
    ? stored.timeZone
    : getRecordingTimeZone(pair.id);
  pair.recordingStartTimeOverride = startTime;
  if (startTime) {
    pair.startTime = startTime;
    return;
  }

  const timeZone = recordingTimeZone(pair, storedTimeZone);
  pair.startTime =
    (timeZone && parseDashcamPairIdTimeIso(pair.id, timeZone)) ||
    pair.channels.front?.createdAt ||
    pair.channels.rear?.createdAt ||
    parseDashcamPairIdTimeIso(pair.id, DASHCAM_TIME_ZONE) ||
    pair.startTime;
}
