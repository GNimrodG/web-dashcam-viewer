import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  closeDatabase,
  deleteClipProbe,
  initDatabase,
  renameClipProbe,
} from "../db/database";
import { getClipVideoInfo } from "./clip-probe";

test("probes a clip once, until its file changes", async () => {
  const mediaDir = mkdtempSync(path.join(tmpdir(), "dashcam-viewer-clips-"));
  initDatabase(mediaDir);

  try {
    let probes = 0;
    const probe = async () => {
      probes++;
      return {
        streams: [
          { codec_type: "audio" },
          { codec_type: "video", width: 1920, height: 1080 },
        ],
        format: { duration: "12.5" },
      };
    };
    const info = (filename: string, size: number, mtimeMs: number) =>
      getClipVideoInfo(
        `/clips/${filename}`,
        filename,
        { size, mtimeMs },
        probe,
      );
    const expected = { duration: 12.5, width: 1920, height: 1080 };

    assert.deepEqual(await info("a.mp4", 100, 1.5), expected);
    assert.deepEqual(await info("a.mp4", 100, 1.5), expected);
    assert.equal(probes, 1);

    await info("a.mp4", 200, 1.5);
    await info("a.mp4", 200, 2.5);
    assert.equal(probes, 3);

    renameClipProbe("a.mp4", "b.mp4");
    await info("b.mp4", 200, 2.5);
    assert.equal(probes, 3);

    deleteClipProbe("b.mp4");
    await info("b.mp4", 200, 2.5);
    assert.equal(probes, 4);
  } finally {
    closeDatabase();
    rmSync(mediaDir, { recursive: true, force: true });
  }
});

test("does not store a failed probe", async () => {
  const mediaDir = mkdtempSync(path.join(tmpdir(), "dashcam-viewer-clips-"));
  initDatabase(mediaDir);

  try {
    const stats = { size: 1, mtimeMs: 1 };
    await assert.rejects(
      getClipVideoInfo("/clips/a.mp4", "a.mp4", stats, () =>
        Promise.reject(new Error("still being written")),
      ),
    );
    const info = await getClipVideoInfo(
      "/clips/a.mp4",
      "a.mp4",
      stats,
      async () => ({ streams: [], format: { duration: "3" } }),
    );
    assert.deepEqual(info, {
      duration: 3,
      width: undefined,
      height: undefined,
    });
  } finally {
    closeDatabase();
    rmSync(mediaDir, { recursive: true, force: true });
  }
});
