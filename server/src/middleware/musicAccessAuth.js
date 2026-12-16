import { parseCookies, safeTimingEqual } from "../utils/security.js";
import {
  formatAccessSession,
  getMusicAccessConfig,
  validateAccessSessionToken,
} from "../services/musicAccessService.js";

export const ACCESS_COOKIE_NAME = "music_access_sid";

export function isAdminAccessBypass(request) {
  const authHeader = request.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : request.get("x-admin-token") || request.query?.token || "";
  if (!token || !process.env.ADMIN_TOKEN) return false;
  return safeTimingEqual(String(token), String(process.env.ADMIN_TOKEN));
}

export function extractMusicAccessToken(request) {
  const headerToken = request.get("x-music-access-token") || "";
  if (headerToken && headerToken.includes(".")) {
    return headerToken.trim();
  }
  const queryToken = typeof request.query?.access === "string" ? request.query.access : "";
  if (queryToken && queryToken.includes(".")) {
    return queryToken.trim();
  }
  const cookies = parseCookies(request.headers.cookie || "");
  if (cookies[ACCESS_COOKIE_NAME] && cookies[ACCESS_COOKIE_NAME].includes(".")) {
    return cookies[ACCESS_COOKIE_NAME].trim();
  }
  return "";
}

export function attachMusicAccessCookie(request, response, token, expiresAt) {
  const host = (request.get("host") || "").split(":")[0].toLowerCase();
  const isHttps =
    request.secure ||
    request.headers["x-forwarded-proto"] === "https" ||
    host.endsWith("developerruhban.online");

  const maxAgeSec = Math.max(
    1,
    Math.floor((new Date(expiresAt).getTime() - Date.now()) / 1000)
  );

  const attrs = [
    `${ACCESS_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSec}`,
    isHttps ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isHttps) attrs.push("Secure");
  if (host.endsWith("developerruhban.online")) attrs.push("Domain=.developerruhban.online");

  response.append("Set-Cookie", attrs.join("; "));
}

export function clearMusicAccessCookie(request, response) {
  const host = (request.get("host") || "").split(":")[0].toLowerCase();
  const isHttps =
    request.secure ||
    request.headers["x-forwarded-proto"] === "https" ||
    host.endsWith("developerruhban.online");

  const attrs = [
    `${ACCESS_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "Max-Age=0",
    isHttps ? "SameSite=None" : "SameSite=Lax",
  ];
  if (isHttps) attrs.push("Secure");
  if (host.endsWith("developerruhban.online")) attrs.push("Domain=.developerruhban.online");

  response.append("Set-Cookie", attrs.join("; "));
}

/**
 * Enforces active music access session on protected /api/music/* routes & streaming.
 * Admins with valid ADMIN_TOKEN or requests while accessControlEnabled=false pass through.
 */
export async function requireMusicAccess(request, response, next) {
  try {
    if (isAdminAccessBypass(request)) {
      return next();
    }

    const config = await getMusicAccessConfig();
    if (!config.accessControlEnabled) {
      return next();
    }

    const token = extractMusicAccessToken(request);
    const check = await validateAccessSessionToken(token);
    if (!check.valid || !check.session) {
      if (check.reason === "SESSION_EXPIRED" || check.reason === "ADMIN_TERMINATED") {
        clearMusicAccessCookie(request, response);
      }
      const message =
        check.reason === "SESSION_EXPIRED"
          ? "Your music access session has expired. Refresh the page and enter the access code again to request access."
          : check.reason === "ADMIN_TERMINATED"
            ? "Your music access session was ended by the administrator. Refresh the page and enter the access code again to request access."
            : "Access code verification is required to access the music platform.";

      return response.status(401).json({
        code: check.reason || "ACCESS_REQUIRED",
        message,
      });
    }

    request.musicAccessSession = formatAccessSession(check.session);
    return next();
  } catch (error) {
    return next(error);
  }
}
