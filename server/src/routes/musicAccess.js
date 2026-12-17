import express from "express";
import { createRateLimiter } from "../middleware/rateLimit.js";
import {
  attachMusicAccessCookie,
  clearMusicAccessCookie,
  extractMusicAccessToken,
} from "../middleware/musicAccessAuth.js";
import {
  formatAccessSession,
  getMusicAccessConfig,
  getSlotAvailabilitySummary,
  heartbeatAccessSession,
  terminateAccessSession,
  validateAccessSessionToken,
  verifyAccessCodeAndReserveSlot,
} from "../services/musicAccessService.js";

const router = express.Router();

// Persistent brute-force protection: max 10 verification attempts per 15 min per hashed IP
const accessVerifyLimiter = createRateLimiter({
  prefix: "music_access_verify",
  windowMs: 15 * 60 * 1000,
  max: 10,
  persistent: true,
  message: "Too many access code attempts. Please wait 15 minutes before trying again.",
});

/**
 * GET /api/music/access/status
 * Checks whether access control is active and whether the caller holds a valid active session.
 * Never exposes the configured access code.
 */
router.get("/status", async (request, response, next) => {
  try {
    const config = await getMusicAccessConfig();
    if (!config.accessControlEnabled) {
      return response.json({
        accessControlEnabled: false,
        authorized: true,
        session: null,
        serverNow: new Date().toISOString(),
      });
    }

    const token = extractMusicAccessToken(request);
    if (token) {
      const check = await validateAccessSessionToken(token);
      if (check.valid && check.session) {
        return response.json({
          accessControlEnabled: true,
          authorized: true,
          accessToken: token,
          session: formatAccessSession(check.session),
        });
      }
      clearMusicAccessCookie(request, response);
    }

    const summary = await getSlotAvailabilitySummary();
    return response.json({
      accessControlEnabled: true,
      authorized: false,
      reason: token ? "SESSION_EXPIRED" : "NO_SESSION",
      maxConcurrentSessions: summary.maxConcurrentSessions,
      activeSessionsCount: summary.activeSessionsCount,
      slotsAvailable: summary.slotsAvailable,
      serverNow: new Date().toISOString(),
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/access/verify
 * Validates submitted access code and atomically reserves or reuses a concurrent listener slot.
 */
router.post("/verify", accessVerifyLimiter, async (request, response, next) => {
  try {
    const config = await getMusicAccessConfig();
    if (!config.accessControlEnabled) {
      return response.json({
        accessControlEnabled: false,
        authorized: true,
        session: null,
        serverNow: new Date().toISOString(),
      });
    }

    const { code, browserInstanceId } = request.body || {};
    const headerBrowserId = request.get("x-music-browser-id") || "";
    const existingToken = extractMusicAccessToken(request);

    const result = await verifyAccessCodeAndReserveSlot({
      submittedCode: code,
      browserInstanceId: browserInstanceId || headerBrowserId,
      existingToken,
      request,
    });

    if (!result.granted) {
      return response.status(result.status || 403).json({
        authorized: false,
        code: result.code,
        message: result.message,
        activeSessionsCount: result.activeSessionsCount,
        maxConcurrentSessions: result.maxConcurrentSessions,
      });
    }

    attachMusicAccessCookie(request, response, result.accessToken, result.session.expiresAt);
    return response.status(result.status).json({
      accessControlEnabled: true,
      authorized: true,
      reused: result.reused,
      accessToken: result.accessToken,
      browserInstanceId: result.browserInstanceId,
      session: result.session,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/access/heartbeat
 * Keeps slot alive without extending expiresAt. Returns 401 once expired or admin-terminated.
 */
router.post("/heartbeat", async (request, response, next) => {
  try {
    const config = await getMusicAccessConfig();
    if (!config.accessControlEnabled) {
      return response.json({
        accessControlEnabled: false,
        authorized: true,
        session: null,
      });
    }

    const token = extractMusicAccessToken(request);
    const check = await heartbeatAccessSession(token, request);
    if (!check.valid || !check.session) {
      clearMusicAccessCookie(request, response);
      return response.status(401).json({
        authorized: false,
        code: check.reason || "SESSION_EXPIRED",
        message:
          check.reason === "ADMIN_TERMINATED"
            ? "Your music access session was ended by the administrator. Refresh the page and enter the access code again to request access."
            : "Your music access session has expired. Refresh the page and enter the access code again to request access.",
      });
    }

    return response.json({
      accessControlEnabled: true,
      authorized: true,
      session: formatAccessSession(check.session),
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/access/release
 * Releases caller's own session immediately (e.g., on client-side timer expiration).
 */
router.post("/release", async (request, response, next) => {
  try {
    const token = extractMusicAccessToken(request);
    if (token && token.includes(".")) {
      const sessionId = token.slice(0, token.indexOf(".")).trim();
      const check = await validateAccessSessionToken(token);
      if (check.valid) {
        await terminateAccessSession(sessionId, "expired");
      }
    }
    clearMusicAccessCookie(request, response);
    return response.json({ released: true });
  } catch (error) {
    return next(error);
  }
});

export default router;
