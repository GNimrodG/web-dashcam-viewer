import assert from "node:assert/strict";
import { test } from "node:test";
import { levelFor, parseStreamQuality } from "./stream-quality.js";

const levels = [{ height: 480 }, { height: 720 }, { height: 1080 }];

test("auto lets hls.js choose", () => {
  assert.equal(levelFor("auto", levels), -1);
});

test("a fixed quality picks its level, or the closest below it", () => {
  assert.equal(levelFor("720p", levels), 1);
  assert.equal(levelFor("1080p", [{ height: 480 }, { height: 720 }]), 1);
  assert.equal(levelFor("480p", [{ height: 720 }]), -1);
});

test("unknown saved values fall back to auto", () => {
  assert.equal(parseStreamQuality("4k"), "auto");
  assert.equal(parseStreamQuality(null), "auto");
  assert.equal(parseStreamQuality("original"), "original");
});
