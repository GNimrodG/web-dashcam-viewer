import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import {
  getVideoPairById,
  getVideoPairs,
  streamVideo,
} from "../services/indexer.js";
import { logger } from "../logger.js";
import { addHlsRoutes, sharedSegmentStore } from "../services/hls.js";
import { getAllVideoPoisMap } from "../db/database.js";
import {
  hasValidApiToken,
  MAX_RANGE_MS,
  parseApiTokens,
  parseQueryTime,
  recordingsBetween,
} from "../utils/integration.js";

/**
 * A read-only API for other apps (such as IWasThere) that show when there is
 * footage: which recordings cover a stretch of time. Callers authenticate with
 * `Authorization: Bearer <API_TOKEN>`; without `API_TOKEN` the API is off.
 * It streams a recording's video for watching (the original, or HLS at lighter
 * qualities), but never its GPS track.
 */
export function createIntegrationRouter(apiTokenSetting: string | undefined) {
  const { tokens, rejected } = parseApiTokens(apiTokenSetting);
  if (rejected > 0) {
    logger.warn(
      { rejected },
      "API_TOKEN: ignoring tokens shorter than 32 characters",
    );
  }

  const hls = sharedSegmentStore();
  if (tokens.length > 0) {
    logger.info(
      { hwaccel: hls.settings.hwaccel },
      "Integration API: HLS streaming ready",
    );
  }

  const router = Router();

  router.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    if (tokens.length === 0) {
      return res.status(404).json({ error: "The integration API is off" });
    }
    if (!hasValidApiToken(req.get("authorization"), tokens)) {
      res.setHeader("WWW-Authenticate", "Bearer");
      return res.status(401).json({ error: "Unauthorized" });
    }
    next();
  });

  // Lets a client check its token.
  router.get("/status", (_req, res) => {
    res.json({ ok: true, recordings: getVideoPairs().length });
  });

  router.get("/recordings", (req, res) => {
    const fromMs = parseQueryTime(req.query.from);
    const toMs = parseQueryTime(req.query.to);
    if (fromMs === null || toMs === null) {
      return res.status(400).json({
        error: "'from' and 'to' are required ISO 8601 times",
      });
    }
    if (toMs <= fromMs || toMs - fromMs > MAX_RANGE_MS) {
      return res.status(400).json({
        error: "'to' must be after 'from', and at most 400 days later",
      });
    }

    res.json({
      recordings: recordingsBetween(
        getVideoPairs(),
        fromMs,
        toMs,
        undefined,
        getAllVideoPoisMap(),
      ),
    });
  });

  // One channel of a recording, with HTTP range requests for seeking.
  router.get("/recordings/:id/source/:channel", (req, res) => {
    const { id, channel } = req.params;
    if (channel !== "front" && channel !== "rear") {
      return res.status(400).json({ error: "The channel is front or rear" });
    }
    const file = getVideoPairById(id)?.channels[channel];
    if (!file) return res.status(404).json({ error: "Not found" });
    streamVideo(req, res, file.path);
  });

  // HLS at a few lighter qualities, converted a segment at a time as it is
  // watched: master.m3u8, <quality>.m3u8 and <quality>/<n>.ts.
  addHlsRoutes(router, "/recordings/:id/hls/:channel", hls);

  return router;
}
