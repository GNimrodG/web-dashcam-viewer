import assert from "node:assert/strict";
import test from "node:test";
import type { VideoPair } from "../types.js";

// Read when the module loads, so set before importing it.
process.env.DASHCAM_PLATE_TIME_ZONES = "suc-290=Etc/GMT-1";
delete process.env.DASHCAM_TIME_ZONE;
const { applyPairStartTime, recordingTimeZone } = await import(
  "./recording-start.js"
);

function pair(licensePlate?: string): VideoPair {
  return {
    id: "20261212_185021",
    licensePlate,
    channels: {
      front: {
        path: "/media/RO/2026_1212_185021_F.MP4",
        filename: "2026_1212_185021_F.MP4",
        size: 1,
        createdAt: "2026-12-12T16:50:21Z",
      },
    },
  } as VideoPair;
}

test("a recording from a car with its own camera time zone uses it", () => {
  const recording = pair("SUC290");
  applyPairStartTime(recording, {});
  assert.equal(recording.startTime, "2026-12-12T17:50:21Z");
  assert.equal(recordingTimeZone(recording, undefined), "Etc/GMT-1");
});

test("other cars keep the default camera time zone", () => {
  const recording = pair("NXH-846");
  applyPairStartTime(recording, {});
  assert.equal(recording.startTime, "2026-12-12T16:50:21Z");
  assert.equal(recordingTimeZone(recording, undefined), undefined);
});

test("a recording's own time zone and a start time set by hand come first", () => {
  const zoned = pair("SUC290");
  applyPairStartTime(zoned, { timeZone: "Europe/Budapest" });
  assert.equal(zoned.startTime, "2026-12-12T17:50:21Z");
  const zonedAway = pair("SUC290");
  applyPairStartTime(zonedAway, { timeZone: "Etc/GMT-3" });
  assert.equal(zonedAway.startTime, "2026-12-12T15:50:21Z");

  const fixed = pair("SUC290");
  applyPairStartTime(fixed, { startTime: "2026-12-12T17:51:00.000Z" });
  assert.equal(fixed.startTime, "2026-12-12T17:51:00.000Z");
  assert.equal(fixed.recordingStartTimeOverride, "2026-12-12T17:51:00.000Z");
});
