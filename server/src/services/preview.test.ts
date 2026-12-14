import assert from "node:assert/strict";
import { test } from "node:test";
import { previewArgs, previewSettings } from "./preview.js";

test("auto uses the GPU only when its render node is there", () => {
  assert.equal(previewSettings({}, () => true).hwaccel, "vaapi");
  assert.equal(previewSettings({}, () => false).hwaccel, "software");
  assert.equal(
    previewSettings({ PREVIEW_HWACCEL: "none" }, () => true).hwaccel,
    "software",
  );
  assert.equal(
    previewSettings({ PREVIEW_HWACCEL: "vaapi" }, () => false).hwaccel,
    "vaapi",
  );
});

test("settings fall back to their defaults", () => {
  const settings = previewSettings(
    { PREVIEW_BITRATE_KBPS: "abc", PREVIEW_MAX_STREAMS: "0" },
    () => false,
  );
  assert.equal(settings.bitrateKbps, 4000);
  assert.equal(settings.maxStreams, 2);
  assert.equal(settings.device, "/dev/dri/renderD128");
});

test("a preview starts at the asked moment and streams fragmented MP4", () => {
  const settings = previewSettings(
    { PREVIEW_HWACCEL: "vaapi", PREVIEW_BITRATE_KBPS: "3000" },
    () => true,
  );
  const args = previewArgs("/media/a.MP4", 12.5, settings);

  assert.equal(args[args.indexOf("-ss") + 1], "12.500");
  assert.ok(args.indexOf("-ss") < args.indexOf("-i"), "seeks the input");
  assert.equal(args[args.indexOf("-c:v") + 1], "h264_vaapi");
  assert.equal(args[args.indexOf("-b:v") + 1], "3000k");
  assert.equal(
    args[args.indexOf("-movflags") + 1],
    "frag_keyframe+empty_moov+default_base_moof",
  );
  assert.equal(args.at(-1), "pipe:1");
});

test("without a GPU the CPU converts it", () => {
  const args = previewArgs(
    "/media/a.MP4",
    -3,
    previewSettings({}, () => false),
  );

  assert.equal(args[args.indexOf("-ss") + 1], "0.000");
  assert.equal(args[args.indexOf("-c:v") + 1], "libx264");
  assert.ok(!args.includes("-hwaccel"));
});
