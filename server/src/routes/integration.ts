import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from "express";
import { getVideoPairs } from "../services/indexer.js";
import { logger } from "../logger.js";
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
 * It never returns the videos themselves or their GPS tracks.
 */
export function createIntegrationRouter(apiTokenSetting: string | undefined) {
  const { tokens, rejected } = parseApiTokens(apiTokenSetting);
  if (rejected > 0) {
    logger.warn(
      { rejected },
      "API_TOKEN: ignoring tokens shorter than 32 characters",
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
      recordings: recordingsBetween(getVideoPairs(), fromMs, toMs),
    });
  });

  return router;
}
