import assert from "node:assert/strict";
import test from "node:test";
import type { VideoPair } from "../types.js";
import {
  hasValidApiToken,
  parseApiTokens,
  parseQueryTime,
  recordingsBetween,
} from "./integration.js";

const token = "a".repeat(40);
const other = "b".repeat(40);

test("API tokens shorter than 32 characters are dropped", () => {
  assert.deepEqual(parseApiTokens(undefined), { tokens: [], rejected: 0 });
  assert.deepEqual(parseApiTokens(`${token}, short ${other}`), {
    tokens: [token, other],
    rejected: 1,
  });
});

test("only a configured bearer token is accepted", () => {
  assert.equal(hasValidApiToken(`Bearer ${token}`, [token]), true);
  assert.equal(hasValidApiToken(`bearer ${other}`, [token, other]), true);
  assert.equal(hasValidApiToken(`Bearer ${other}`, [token]), false);
  assert.equal(hasValidApiToken(`Basic ${token}`, [token]), false);
  assert.equal(hasValidApiToken(undefined, [token]), false);
  assert.equal(hasValidApiToken(`Bearer ${token}`, []), false);
});

test("query times take ISO 8601 or epoch milliseconds", () => {
  assert.equal(
    parseQueryTime("2026-12-14T10:00:00Z"),
    Date.UTC(2026, 11, 14, 10),
  );
  assert.equal(parseQueryTime("1700000000000"), 1_700_000_000_000);
  assert.equal(parseQueryTime("yesterday"), null);
  assert.equal(parseQueryTime(undefined), null);
});

function pair(
  id: string,
  startTime: string | undefined,
  durationSec: number | undefined,
  important = false,
): VideoPair {
  return {
    id,
    startTime,
    durationSec,
    startLocationName: "Start",
    channels: {
      front: {
        path: `${id}_A.mp4`,
        filename: `${id}_A.mp4`,
        size: 1,
        important,
      },
      rear: { path: `${id}_B.mp4`, filename: `${id}_B.mp4`, size: 1 },
    },
  };
}

test("recordings overlapping the stretch come oldest first", () => {
  const pairs = [
    pair("late", "2026-12-14T10:05:00Z", 60, true),
    pair("early", "2026-12-14T09:59:30Z", 60),
    pair("before", "2026-12-14T09:58:00Z", 60),
    pair("after", "2026-12-14T10:10:00Z", 60),
    pair("untimed", undefined, 60),
    pair("empty", "2026-12-14T10:01:00Z", 0),
  ];
  const found = recordingsBetween(
    pairs,
    Date.UTC(2026, 11, 14, 10),
    Date.UTC(2026, 11, 14, 10, 10),
  );

  assert.deepEqual(
    found.map((recording) => recording.id),
    ["early", "late"],
  );
  assert.deepEqual(found[1], {
    id: "late",
    startTime: "2026-12-14T10:05:00.000Z",
    endTime: "2026-12-14T10:06:00.000Z",
    durationSec: 60,
    startLocationName: "Start",
    endLocationName: undefined,
    important: true,
    channels: ["front", "rear"],
    pois: [],
  });
});

test("the number of recordings is capped", () => {
  const pairs = [
    pair("one", "2026-12-14T10:00:00Z", 60),
    pair("two", "2026-12-14T10:01:00Z", 60),
  ];
  const found = recordingsBetween(pairs, 0, Date.UTC(2027, 0, 1), 1);
  assert.deepEqual(
    found.map((recording) => recording.id),
    ["one"],
  );
});

test("points of interest come with when they happened", () => {
  const found = recordingsBetween(
    [pair("one", "2026-12-14T10:00:00Z", 60)],
    0,
    Date.UTC(2027, 0, 1),
    10,
    new Map([
      [
        "one",
        [
          { id: "a", timeSec: 12.5, label: "Deer", kind: "manual" },
          { id: "b", timeSec: 30, label: "Saved", kind: "camera-save" },
          { id: "c", timeSec: 90, label: "Past the end", kind: "manual" },
        ],
      ],
    ]),
  );

  assert.deepEqual(found[0].pois, [
    {
      id: "a",
      timeSec: 12.5,
      time: "2026-12-14T10:00:12.500Z",
      label: "Deer",
      kind: "manual",
    },
    {
      id: "b",
      timeSec: 30,
      time: "2026-12-14T10:00:30.000Z",
      label: "Saved",
      kind: "camera-save",
    },
  ]);
});
