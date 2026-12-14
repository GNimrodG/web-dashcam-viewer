import assert from "node:assert/strict";
import test from "node:test";
import { parseRecordingHash } from "./deep-link";

test("a hash names a recording", () => {
  assert.deepEqual(parseRecordingHash("#2026_1214_101500"), {
    pairId: "2026_1214_101500",
  });
  assert.deepEqual(parseRecordingHash("20261214_101500"), {
    pairId: "20261214_101500",
  });
});

test("a hash may add where to start playing", () => {
  assert.deepEqual(parseRecordingHash("#2026_1214_101500&t=42.5"), {
    pairId: "2026_1214_101500",
    timeSec: 42.5,
  });
  assert.deepEqual(parseRecordingHash("#2026_1214_101500&t=-3"), {
    pairId: "2026_1214_101500",
  });
});

test("an empty or broken hash names nothing", () => {
  assert.equal(parseRecordingHash(""), null);
  assert.equal(parseRecordingHash("#"), null);
  assert.equal(parseRecordingHash("#%E0%A4%A"), null);
});
