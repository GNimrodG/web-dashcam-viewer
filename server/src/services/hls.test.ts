import assert from "node:assert/strict";
import { test } from "node:test";
import {
  findRendition,
  hlsSettings,
  JobLimiter,
  masterPlaylist,
  mediaPlaylist,
  SegmentCache,
  segmentArgs,
  SegmentStore,
} from "./hls.js";

const r720 = findRendition("720p")!;

test("auto uses the GPU only when its render node is there", () => {
  assert.equal(hlsSettings({}, () => true).hwaccel, "vaapi");
  assert.equal(hlsSettings({}, () => false).hwaccel, "software");
  assert.equal(
    hlsSettings({ HLS_HWACCEL: "none" }, () => true).hwaccel,
    "software",
  );
  const fallback = hlsSettings(
    { HLS_MAX_JOBS: "x", HLS_CACHE_MB: "0" },
    () => false,
  );
  assert.equal(fallback.maxJobs, 3);
  assert.equal(fallback.cacheBytes, 256 * 1024 * 1024);
});

test("the master playlist lists each quality", () => {
  const playlist = masterPlaylist();
  assert.match(playlist, /^#EXTM3U\n/);
  assert.match(playlist, /RESOLUTION=854x480,NAME="480p"\n480p\.m3u8/);
  assert.match(playlist, /RESOLUTION=1280x720,NAME="720p"\n720p\.m3u8/);
  assert.match(playlist, /RESOLUTION=1920x1080,NAME="1080p"\n1080p\.m3u8/);
});

test("a media playlist covers the recording in 6 s segments", () => {
  const playlist = mediaPlaylist(r720, 15.5);
  assert.deepEqual(
    playlist
      .split("\n")
      .filter((line) => line.startsWith("#EXTINF") || line.endsWith(".ts")),
    [
      "#EXTINF:6.000,",
      "720p/0.ts",
      "#EXTINF:6.000,",
      "720p/1.ts",
      "#EXTINF:3.500,",
      "720p/2.ts",
    ],
  );
  assert.match(playlist, /#EXT-X-PLAYLIST-TYPE:VOD/);
  assert.match(playlist, /#EXT-X-ENDLIST\n$/);
  assert.equal(mediaPlaylist(r720, 12).match(/\.ts/g)?.length, 2);
});

test("a segment keeps the recording's timeline", () => {
  const args = segmentArgs(
    "/media/a.MP4",
    12,
    6,
    r720,
    hlsSettings({}, () => true),
  );
  assert.equal(args[args.indexOf("-ss") + 1], "12.000");
  assert.equal(args[args.indexOf("-t") + 1], "6.000");
  assert.ok(args.indexOf("-ss") < args.indexOf("-i"), "seeks the input");
  assert.equal(args[args.indexOf("-output_ts_offset") + 1], "12.000");
  assert.equal(args[args.indexOf("-c:v") + 1], "h264_vaapi");
  assert.equal(args[args.indexOf("-b:v") + 1], "4000k");
  assert.equal(args[args.indexOf("-f") + 1], "mpegts");

  const cpu = segmentArgs(
    "/media/a.MP4",
    0,
    6,
    r720,
    hlsSettings({}, () => false),
  );
  assert.equal(cpu[cpu.indexOf("-c:v") + 1], "libx264");
  assert.ok(!cpu.includes("-hwaccel"));
});

test("the cache drops the least recently used segments", () => {
  const cache = new SegmentCache(10);
  cache.set("a", Buffer.alloc(4));
  cache.set("b", Buffer.alloc(4));
  cache.get("a");
  cache.set("c", Buffer.alloc(4));
  assert.ok(cache.get("a"));
  assert.equal(cache.get("b"), undefined);
  assert.ok(cache.get("c"));
  assert.equal(cache.size, 8);
  cache.set("huge", Buffer.alloc(11));
  assert.equal(cache.get("huge"), undefined);
});

test("the limiter runs at most so many jobs at once", async () => {
  const limiter = new JobLimiter(2);
  let running = 0;
  let most = 0;
  const job = () =>
    limiter.run(async () => {
      running++;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running--;
    });
  await Promise.all([job(), job(), job(), job(), job()]);
  assert.equal(most, 2);
});

test("players asking for the same segment share one conversion", async () => {
  const calls: string[][] = [];
  const store = new SegmentStore(
    hlsSettings({}, () => false),
    async (args) => {
      calls.push(args);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return Buffer.from("ts");
    },
  );
  const [a, b] = await Promise.all([
    store.segment("/media/a.MP4", 1, r720, 2, 15.5),
    store.segment("/media/a.MP4", 1, r720, 2, 15.5),
  ]);
  await store.segment("/media/a.MP4", 1, r720, 2, 15.5);
  assert.equal(a.toString(), "ts");
  assert.equal(b, a);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][calls[0].indexOf("-t") + 1], "3.500");
});

test("the next segment converts ahead, and never past the end", async () => {
  const starts: string[] = [];
  const store = new SegmentStore(
    hlsSettings({}, () => false),
    async (args) => {
      starts.push(args[args.indexOf("-ss") + 1]);
      return Buffer.from("ts");
    },
  );
  store.prefetch("/media/a.MP4", 1, r720, 1, 15.5);
  store.prefetch("/media/a.MP4", 1, r720, 3, 15.5);
  await store.segment("/media/a.MP4", 1, r720, 1, 15.5);
  assert.deepEqual(starts, ["6.000"]);
});
