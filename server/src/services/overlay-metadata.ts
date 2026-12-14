import { execa } from "execa";
import { logger } from "../logger.js";
import {
  getRecordingOverlayMetadata,
  upsertRecordingOverlayMetadata,
} from "../db/database.js";
import type { VideoPair } from "../types.js";
import { canonicalMediaPath } from "../utils/media-path.js";
import { processManager } from "../utils/process-manager.js";
import { applyPairStartTime } from "./recording-start.js";

export const OVERLAY_METADATA_EXTRACTOR_VERSION = 3;
const SAMPLE_CHECKPOINT_FRACTIONS = Array.from(
  { length: 10 },
  (_, index) => index / 10,
);
const SAMPLE_OFFSETS = [0, 0.005, 0.01] as const;
export function parseOverlayOcrConcurrency(value: string | undefined): number {
  const requested = Number(value);
  if (!Number.isFinite(requested)) return 1;
  return Math.max(1, Math.floor(requested));
}

export function parseOverlayOcrProcessTimeout(
  value: string | undefined,
): number {
  const requested = Number(value);
  if (!Number.isFinite(requested) || requested <= 0) return 30_000;
  return Math.floor(requested);
}

const OCR_CONCURRENCY = parseOverlayOcrConcurrency(
  process.env.OVERLAY_OCR_CONCURRENCY,
);
const OCR_PROCESS_TIMEOUT_MS = parseOverlayOcrProcessTimeout(
  process.env.OVERLAY_OCR_PROCESS_TIMEOUT_MS,
);

interface OcrWord {
  text: string;
  left: number;
  width: number;
  confidence: number;
}

interface ParsedOverlayMetadata {
  cameraType: string;
  licensePlate: string;
  hdr: boolean;
  cameraConfidence: number;
  licensePlateConfidence: number;
  plateBounds: { left: number; width: number; pageWidth: number };
}

export interface ExtractedOverlayMetadata {
  cameraType: string;
  licensePlate: string;
  hdr: boolean;
  frameTimeSec: number;
}

export interface OverlayMetadataCandidate extends ExtractedOverlayMetadata {
  cameraConfidence: number;
  licensePlateConfidence: number;
  plateBounds?: { left: number; width: number; pageWidth: number };
}

interface OverlayQueueItem {
  pair: VideoPair;
  queuedAt: number;
  force: boolean;
}

interface OverlayOcrProgress {
  current: number;
  total: number;
  percent: number;
  label: string;
}

interface ActiveOverlayScan {
  startedAt: number;
  progress?: OverlayOcrProgress;
}

export type OverlayScannerState =
  | "checking"
  | "ready"
  | "disabled"
  | "unavailable";

const queue: OverlayQueueItem[] = [];
const queuedIds = new Set<string>();
const activeScans = new Map<string, ActiveOverlayScan>();
let scannerTimer: NodeJS.Timeout | undefined;
let scannerState: OverlayScannerState = "checking";
let scannerMessage = "Checking OCR availability";
let pairProvider: (() => VideoPair[]) | undefined;

function getOverlaySource(pair: VideoPair) {
  return [pair.channels.front, pair.channels.rear].find(
    (source) =>
      source?.durationSec !== undefined &&
      Number.isFinite(source.durationSec) &&
      source.durationSec > 0,
  );
}

export function getOverlayMetadataScanIssue(
  pair: VideoPair,
): string | undefined {
  if (!pair.channels.front && !pair.channels.rear) {
    return "Recording has no video source";
  }
  if (!getOverlaySource(pair)) {
    return "Recording duration is unavailable; the video may be incomplete or unreadable";
  }
  return undefined;
}

export function formatOverlayOcrError(error: unknown): string {
  if (error && typeof error === "object") {
    const processError = error as {
      stderr?: unknown;
      shortMessage?: unknown;
      message?: unknown;
    };
    if (typeof processError.stderr === "string" && processError.stderr.trim()) {
      return processError.stderr.trim();
    }
    if (processError.stderr instanceof Uint8Array) {
      const stderr = Buffer.from(processError.stderr).toString("utf8").trim();
      if (stderr) return stderr;
    }
    if (typeof processError.shortMessage === "string") {
      return processError.shortMessage;
    }
    if (typeof processError.message === "string") return processError.message;
  }
  return String(error);
}

function applyStoredMetadata(
  pair: VideoPair,
  metadata: ReturnType<typeof getRecordingOverlayMetadata>,
): void {
  if (!metadata) return;
  pair.cameraType = metadata.cameraType;
  pair.licensePlate = metadata.licensePlate;
  // The plate can pick the camera's clock time zone.
  applyPairStartTime(pair);
  pair.hdr = metadata.hdr;
  pair.overlayMetadataStatus = metadata.status;
  pair.overlayMetadataOcrStatus = metadata.ocrStatus;
  pair.overlayMetadataOverridden = metadata.overridden;
  pair.overlayMetadataScannedAt = metadata.scannedAt;
  pair.overlayMetadataExtractorVersion = metadata.extractorVersion;
  pair.overlayMetadataFrameTimeSec = metadata.frameTimeSec;
}

export function summarizeOverlayMetadataStatuses(pairs: readonly VideoPair[]): {
  total: number;
  notProcessed: number;
  pending: number;
  found: number;
  notFound: number;
  failed: number;
} {
  const summary = {
    total: pairs.length,
    notProcessed: 0,
    pending: 0,
    found: 0,
    notFound: 0,
    failed: 0,
  };
  for (const pair of pairs) {
    if (pair.overlayMetadataStatus === "pending") {
      summary.pending++;
      continue;
    }
    switch (pair.overlayMetadataOcrStatus) {
      case "found":
        summary.found++;
        break;
      case "not-found":
        summary.notFound++;
        break;
      case "failed":
        summary.failed++;
        break;
      default:
        summary.notProcessed++;
    }
  }
  return summary;
}

export function getOverlayMetadataScannerStatus() {
  const pairs = pairProvider?.() ?? [];
  return {
    state: scannerState,
    message: scannerMessage,
    limit: OCR_CONCURRENCY,
    extractorVersion: OVERLAY_METADATA_EXTRACTOR_VERSION,
    processing: [...activeScans].map(([id, scan]) => ({ id, ...scan })),
    queued: queue.map(({ pair, queuedAt }) => ({ id: pair.id, queuedAt })),
    summary: summarizeOverlayMetadataStatuses(pairs),
  };
}

function cleanOcrToken(value: string): string {
  return value
    .toUpperCase()
    .replaceAll(/[“”'`]/g, "")
    .replaceAll(/[^A-Z0-9./:-]/g, "")
    .trim();
}

export function parseOverlayTsv(
  tsv: string,
): ParsedOverlayMetadata | undefined {
  const rows = tsv
    .trim()
    .split(/\r?\n/)
    .slice(1)
    .map((line) => line.split("\t"));
  const page = rows.find((columns) => columns[0] === "1");
  const pageWidth = Number(page?.[8]);
  if (!Number.isFinite(pageWidth) || pageWidth <= 0) return undefined;

  const words: OcrWord[] = rows
    .filter((columns) => columns[0] === "5" && columns.length >= 12)
    .map((columns) => ({
      left: Number(columns[6]),
      width: Number(columns[8]),
      confidence: Number(columns[10]),
      text: cleanOcrToken(columns.slice(11).join("\t")),
    }))
    .filter(
      (word) =>
        word.text &&
        Number.isFinite(word.left) &&
        Number.isFinite(word.width) &&
        word.confidence >= 10,
    );

  const middleWords = words.filter((word) => {
    const center = (word.left + word.width / 2) / pageWidth;
    return (
      center >= 0.35 &&
      center <= 0.75 &&
      word.text !== "HDR" &&
      !/^\d{4}[./-]\d{2}[./-]\d{2}$/.test(word.text)
    );
  });
  if (middleWords.length < 2) return undefined;

  const plateWord = middleWords.at(-1)!;
  const cameraWords = middleWords.slice(0, -1);
  const cameraType = cameraWords
    .map((word) => word.text)
    .join(" ")
    .trim();
  const licensePlate = plateWord.text.replaceAll(/[^A-Z0-9-]/g, "");

  if (
    cameraType.length < 4 ||
    !/[A-Z]{2}/.test(cameraType) ||
    !/^[A-Z0-9][A-Z0-9-]{1,14}$/.test(licensePlate)
  ) {
    return undefined;
  }

  return {
    cameraType,
    licensePlate,
    hdr: words.some((word) => word.text === "HDR"),
    cameraConfidence:
      cameraWords.reduce((total, word) => total + word.confidence, 0) /
      cameraWords.length,
    licensePlateConfidence: plateWord.confidence,
    plateBounds: {
      left: plateWord.left,
      width: plateWord.width,
      pageWidth,
    },
  };
}

export function getOverlaySampleTimes(durationSec: number): number[] {
  if (!Number.isFinite(durationSec) || durationSec <= 0) return [0];

  const sampleTimes = new Set<number>();
  for (const checkpoint of SAMPLE_CHECKPOINT_FRACTIONS) {
    for (const offset of SAMPLE_OFFSETS) {
      const timeSec = Math.min(
        Math.max(0, durationSec - 0.05),
        durationSec * (checkpoint + offset),
      );
      sampleTimes.add(Math.round(timeSec * 1000) / 1000);
    }
  }
  return [...sampleTimes];
}

function selectBestValue(
  candidates: readonly OverlayMetadataCandidate[],
  getValue: (candidate: OverlayMetadataCandidate) => string,
  getConfidence: (candidate: OverlayMetadataCandidate) => number,
): { value: string; matches: number } {
  const groups = new Map<
    string,
    { count: number; confidenceTotal: number; bestConfidence: number }
  >();
  for (const candidate of candidates) {
    const value = getValue(candidate);
    const confidence = getConfidence(candidate);
    const group = groups.get(value) ?? {
      count: 0,
      confidenceTotal: 0,
      bestConfidence: 0,
    };
    group.count++;
    group.confidenceTotal += confidence;
    group.bestConfidence = Math.max(group.bestConfidence, confidence);
    groups.set(value, group);
  }

  const [best] = [...groups].sort(([, left], [, right]) => {
    if (left.count !== right.count) return right.count - left.count;
    const averageDifference =
      right.confidenceTotal / right.count - left.confidenceTotal / left.count;
    if (averageDifference !== 0) return averageDifference;
    return right.bestConfidence - left.bestConfidence;
  });
  return { value: best[0], matches: best[1].count };
}

export function selectBestOverlayMetadata(
  candidates: readonly OverlayMetadataCandidate[],
): ExtractedOverlayMetadata | undefined {
  if (!candidates.length) return undefined;

  const camera = selectBestValue(
    candidates,
    (candidate) => candidate.cameraType,
    (candidate) => candidate.cameraConfidence,
  );
  const plate = selectBestValue(
    candidates,
    (candidate) => candidate.licensePlate,
    (candidate) => candidate.licensePlateConfidence,
  );
  const representative = [...candidates].sort((left, right) => {
    const getMatchCount = (candidate: OverlayMetadataCandidate) =>
      Number(candidate.cameraType === camera.value) +
      Number(candidate.licensePlate === plate.value);
    const matchDifference = getMatchCount(right) - getMatchCount(left);
    if (matchDifference !== 0) return matchDifference;
    const getMatchingConfidence = (candidate: OverlayMetadataCandidate) =>
      (candidate.cameraType === camera.value ? candidate.cameraConfidence : 0) +
      (candidate.licensePlate === plate.value
        ? candidate.licensePlateConfidence
        : 0);
    return getMatchingConfidence(right) - getMatchingConfidence(left);
  })[0];

  return {
    cameraType: camera.value,
    licensePlate: plate.value,
    hdr: candidates.some((candidate) => candidate.hdr),
    frameTimeSec: representative.frameTimeSec,
  };
}

async function extractBottomFrame(
  filePath: string,
  timeSec: number,
  plateBounds?: ParsedOverlayMetadata["plateBounds"],
): Promise<Uint8Array> {
  let filter = "crop=iw:90:0:ih-90,scale=iw*2:ih*2,format=gray";
  if (plateBounds) {
    const padding = plateBounds.pageWidth * 0.008;
    const left =
      Math.max(0, plateBounds.left - padding) / plateBounds.pageWidth;
    const width =
      Math.min(
        plateBounds.pageWidth - Math.max(0, plateBounds.left - padding),
        plateBounds.width + padding * 2,
      ) / plateBounds.pageWidth;
    filter = `crop=iw*${width}:90:iw*${left}:ih-90,scale=iw*4:ih*4,format=gray,lut=y='if(gte(val,128),255,0)'`;
  }

  const proc = execa(
    "ffmpeg",
    [
      "-v",
      "error",
      "-ss",
      timeSec.toFixed(3),
      "-i",
      filePath,
      "-frames:v",
      "1",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      filter,
      "-f",
      "image2pipe",
      "-vcodec",
      "png",
      "pipe:1",
    ],
    {
      encoding: "buffer",
      maxBuffer: 20 * 1024 * 1024,
      timeout: OCR_PROCESS_TIMEOUT_MS,
    },
  );
  processManager.register(proc);
  return (await proc).stdout;
}

async function runTesseract(
  image: Uint8Array,
  output: "tsv" | "text",
): Promise<string> {
  const args = ["stdin", "stdout", "-l", "eng", "--psm", "7"];
  if (output === "tsv") args.push("tsv");
  else
    args.push(
      "-c",
      "tessedit_char_whitelist=ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-",
    );
  const proc = execa("tesseract", args, {
    input: image,
    encoding: "utf8",
    maxBuffer: 5 * 1024 * 1024,
    timeout: OCR_PROCESS_TIMEOUT_MS,
  });
  processManager.register(proc);
  return (await proc).stdout;
}

export async function extractOverlayMetadata(
  filePath: string,
  durationSec: number,
  onProgress?: (progress: OverlayOcrProgress) => void,
): Promise<ExtractedOverlayMetadata | undefined> {
  const sampleTimes = getOverlaySampleTimes(durationSec);
  const totalWork = sampleTimes.length + 3;
  const candidates: OverlayMetadataCandidate[] = [];
  let successfulSamples = 0;
  let firstError: unknown;
  const reportProgress = (current: number, label: string) => {
    onProgress?.({
      current,
      total: totalWork,
      percent: Math.min(100, Math.round((current / totalWork) * 100)),
      label,
    });
  };

  reportProgress(0, `Sampling 0 of ${sampleTimes.length} frames`);
  for (const [index, frameTimeSec] of sampleTimes.entries()) {
    try {
      const frame = await extractBottomFrame(filePath, frameTimeSec);
      const parsed = parseOverlayTsv(await runTesseract(frame, "tsv"));
      successfulSamples++;
      if (!parsed) continue;
      candidates.push({
        cameraType: parsed.cameraType,
        licensePlate: parsed.licensePlate,
        hdr: parsed.hdr,
        cameraConfidence: parsed.cameraConfidence,
        licensePlateConfidence: parsed.licensePlateConfidence,
        frameTimeSec,
        plateBounds: parsed.plateBounds,
      });
    } catch (error) {
      firstError ??= error;
      logger.debug(
        { error, filePath, frameTimeSec },
        "Overlay OCR sample failed",
      );
    } finally {
      reportProgress(
        index + 1,
        `Sampling ${index + 1} of ${sampleTimes.length} frames`,
      );
    }
  }
  if (!successfulSamples && firstError) throw firstError;
  const selected = selectBestOverlayMetadata(candidates);
  if (!selected) {
    reportProgress(totalWork, "Finalizing OCR result");
    return undefined;
  }

  const refinementFrames = [...candidates]
    .sort((left, right) => {
      const getMatchCount = (candidate: OverlayMetadataCandidate) =>
        Number(candidate.cameraType === selected.cameraType) +
        Number(candidate.licensePlate === selected.licensePlate);
      const matchDifference = getMatchCount(right) - getMatchCount(left);
      if (matchDifference !== 0) return matchDifference;
      return (
        right.cameraConfidence +
        right.licensePlateConfidence -
        left.cameraConfidence -
        left.licensePlateConfidence
      );
    })
    .slice(0, 3);
  const focusedPlates: Array<{ value: string; frameTimeSec: number }> = [];
  for (const [index, candidate] of refinementFrames.entries()) {
    if (!candidate.plateBounds) {
      reportProgress(
        sampleTimes.length + index + 1,
        `Refining candidate ${index + 1} of ${refinementFrames.length}`,
      );
      continue;
    }
    try {
      const plateFrame = await extractBottomFrame(
        filePath,
        candidate.frameTimeSec,
        candidate.plateBounds,
      );
      const value = cleanOcrToken(
        await runTesseract(plateFrame, "text"),
      ).replaceAll(/[^A-Z0-9-]/g, "");
      if (/^[A-Z0-9][A-Z0-9-]{1,14}$/.test(value)) {
        focusedPlates.push({ value, frameTimeSec: candidate.frameTimeSec });
      }
    } catch (error) {
      logger.debug(
        { error, filePath, frameTimeSec: candidate.frameTimeSec },
        "Focused plate OCR sample failed",
      );
    } finally {
      reportProgress(
        sampleTimes.length + index + 1,
        `Refining candidate ${index + 1} of ${refinementFrames.length}`,
      );
    }
  }

  const focusedGroups = new Map<string, number>();
  for (const plate of focusedPlates) {
    focusedGroups.set(plate.value, (focusedGroups.get(plate.value) ?? 0) + 1);
  }
  const bestFocusedPlate = [...focusedGroups].sort(
    (left, right) => right[1] - left[1],
  )[0];
  if (bestFocusedPlate?.[1] >= 2) {
    selected.licensePlate = bestFocusedPlate[0];
    selected.frameTimeSec = focusedPlates.find(
      (plate) => plate.value === bestFocusedPlate[0],
    )!.frameTimeSec;
  }

  logger.debug(
    {
      filePath,
      sampledFrames: successfulSamples,
      candidates: candidates.length,
      cameraMatches: candidates.filter(
        (candidate) => candidate.cameraType === selected.cameraType,
      ).length,
      plateMatches: candidates.filter(
        (candidate) => candidate.licensePlate === selected.licensePlate,
      ).length,
      focusedPlateMatches: bestFocusedPlate?.[1] ?? 0,
    },
    "Selected recording overlay metadata from sampled frames",
  );
  reportProgress(totalWork, "Finalizing OCR result");
  return selected;
}

async function scanPair(pair: VideoPair, force = false): Promise<void> {
  const issue = getOverlayMetadataScanIssue(pair);
  if (issue) throw new Error(issue);
  const source = getOverlaySource(pair)!;
  const durationSec = source.durationSec!;
  const sourceMtimeMs = source.mtimeMs ?? 0;
  const cached = getRecordingOverlayMetadata(pair.id);
  if (
    !force &&
    cached?.extractorVersion === OVERLAY_METADATA_EXTRACTOR_VERSION &&
    canonicalMediaPath(cached.sourcePath) === canonicalMediaPath(source.path) &&
    Math.abs(cached.sourceMtimeMs - sourceMtimeMs) <= 1
  ) {
    applyStoredMetadata(pair, cached);
    return;
  }

  pair.overlayMetadataStatus = "pending";
  let lastLoggedProgressBucket = -1;
  logger.info(
    {
      videoId: pair.id,
      filePath: source.path,
      durationSec,
    },
    "Starting recording overlay OCR",
  );
  try {
    const extracted = await extractOverlayMetadata(
      source.path,
      durationSec,
      (progress) => {
        const activeScan = activeScans.get(pair.id);
        if (activeScan) activeScan.progress = progress;

        const bucket = Math.floor(progress.percent / 10) * 10;
        if (bucket <= lastLoggedProgressBucket) return;
        lastLoggedProgressBucket = bucket;
        logger.info(
          {
            videoId: pair.id,
            current: progress.current,
            total: progress.total,
            percent: progress.percent,
            progress: progress.label,
          },
          "Recording overlay OCR progress",
        );
      },
    );
    if (extracted) {
      const stored = upsertRecordingOverlayMetadata({
        videoId: pair.id,
        cameraType: extracted.cameraType,
        licensePlate: extracted.licensePlate,
        hdr: extracted.hdr,
        sourcePath: source.path,
        sourceMtimeMs,
        extractorVersion: OVERLAY_METADATA_EXTRACTOR_VERSION,
        status: "found",
        scannedAt: Date.now(),
        frameTimeSec: extracted.frameTimeSec,
      });
      applyStoredMetadata(pair, stored);
      logger.info(
        {
          videoId: pair.id,
          cameraType: extracted.cameraType,
          licensePlate: extracted.licensePlate,
          hdr: extracted.hdr,
          frameTimeSec: extracted.frameTimeSec,
        },
        "Extracted recording overlay metadata",
      );
      return;
    }

    const stored = upsertRecordingOverlayMetadata({
      videoId: pair.id,
      sourcePath: source.path,
      sourceMtimeMs,
      extractorVersion: OVERLAY_METADATA_EXTRACTOR_VERSION,
      status: "not-found",
      scannedAt: Date.now(),
    });
    applyStoredMetadata(pair, stored);
    logger.info({ videoId: pair.id }, "No recording overlay metadata found");
  } catch (error) {
    const reason = formatOverlayOcrError(error);
    const stored = upsertRecordingOverlayMetadata({
      videoId: pair.id,
      sourcePath: source.path,
      sourceMtimeMs,
      extractorVersion: OVERLAY_METADATA_EXTRACTOR_VERSION,
      status: "failed",
      scannedAt: Date.now(),
    });
    applyStoredMetadata(pair, stored);
    logger.warn(
      { videoId: pair.id, filePath: source.path, reason },
      "Recording overlay OCR failed",
    );
  }
}

export async function runOverlayQueueTask(
  task: () => Promise<void>,
  release: () => void,
): Promise<void> {
  try {
    await task();
  } finally {
    release();
  }
}

function processQueue(): void {
  while (activeScans.size < OCR_CONCURRENCY && queue.length > 0) {
    const { pair, force } = queue.shift()!;
    activeScans.set(pair.id, { startedAt: Date.now() });
    void runOverlayQueueTask(
      () => scanPair(pair, force),
      () => {
        activeScans.delete(pair.id);
        queuedIds.delete(pair.id);
        queueMicrotask(processQueue);
      },
    ).catch((error) =>
      logger.warn(
        { reason: formatOverlayOcrError(error), videoId: pair.id },
        "Overlay scan failed",
      ),
    );
  }
}

function enqueuePairs(pairs: VideoPair[]): void {
  for (const pair of pairs) {
    if (queuedIds.has(pair.id)) continue;
    if (getOverlayMetadataScanIssue(pair)) continue;
    const source = getOverlaySource(pair)!;
    const cached = getRecordingOverlayMetadata(pair.id);
    const cacheCurrent =
      cached?.extractorVersion === OVERLAY_METADATA_EXTRACTOR_VERSION &&
      canonicalMediaPath(cached.sourcePath) ===
        canonicalMediaPath(source.path) &&
      Math.abs(cached.sourceMtimeMs - (source.mtimeMs ?? 0)) <= 1;
    if (cacheCurrent) {
      applyStoredMetadata(pair, cached);
      continue;
    }
    pair.overlayMetadataStatus = "pending";
    pair.overlayMetadataOcrStatus = undefined;
    pair.overlayMetadataScannedAt = undefined;
    pair.overlayMetadataExtractorVersion = undefined;
    pair.overlayMetadataFrameTimeSec = undefined;
    queuedIds.add(pair.id);
    queue.push({ pair, queuedAt: Date.now(), force: false });
  }
  processQueue();
}

export function retryOverlayMetadataScan(pair: VideoPair): void {
  if (scannerState !== "ready") throw new Error(scannerMessage);
  if (activeScans.has(pair.id)) return;

  const issue = getOverlayMetadataScanIssue(pair);
  if (issue) throw new Error(issue);

  const existingIndex = queue.findIndex((item) => item.pair.id === pair.id);
  if (existingIndex >= 0) {
    const existing = queue.splice(existingIndex, 1)[0];
    existing.force = true;
    queue.unshift(existing);
    processQueue();
    return;
  }

  pair.overlayMetadataStatus = "pending";
  queuedIds.add(pair.id);
  queue.unshift({ pair, queuedAt: Date.now(), force: true });
  processQueue();
}

function hydratePairsFromCache(pairs: VideoPair[]): void {
  for (const pair of pairs) {
    const source = pair.channels.front || pair.channels.rear;
    if (!source) continue;
    const cached = getRecordingOverlayMetadata(pair.id);
    if (
      cached?.extractorVersion === OVERLAY_METADATA_EXTRACTOR_VERSION &&
      canonicalMediaPath(cached.sourcePath) ===
        canonicalMediaPath(source.path) &&
      Math.abs(cached.sourceMtimeMs - (source.mtimeMs ?? 0)) <= 1
    ) {
      applyStoredMetadata(pair, cached);
    }
  }
}

export async function startOverlayMetadataScanner(
  getPairs: () => VideoPair[],
): Promise<void> {
  pairProvider = getPairs;
  const initialPairs = getPairs();
  hydratePairsFromCache(initialPairs);
  if (process.env.OVERLAY_OCR_ENABLED === "0") {
    scannerState = "disabled";
    scannerMessage = "Overlay OCR is disabled by configuration";
    logger.info("Recording overlay OCR is disabled");
    return;
  }
  try {
    await execa("tesseract", ["--version"]);
  } catch (error) {
    scannerState = "unavailable";
    scannerMessage = "Tesseract is unavailable";
    logger.warn(
      { error },
      "Tesseract is unavailable; recording camera and license plate OCR is disabled",
    );
    return;
  }

  scannerState = "ready";
  scannerMessage = "Overlay OCR is available";
  enqueuePairs(initialPairs);
  scannerTimer = setInterval(() => enqueuePairs(getPairs()), 30_000);
  scannerTimer.unref();
}
