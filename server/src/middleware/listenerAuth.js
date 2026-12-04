import crypto from "node:crypto";
import ListenerProfile from "../models/ListenerProfile.js";
import { parseCookies, safeTimingEqual, sha256Hex } from "../utils/security.js";

const COOKIE_NAME = "music_lid";

/**
 * Generates a fresh cryptographic two-part visitor credential: <publicId>.<secret>
 * MongoDB only stores publicId + SHA-256(secret).
 */
export async function createListenerSessionProfile(displayName = "Music Listener") {
  const publicId = `usr_${crypto.randomBytes(10).toString("base64url")}`;
  const secret = crypto.randomBytes(32).toString("base64url");
  const secretHash = sha256Hex(secret);

  const profile = await ListenerProfile.create({
    publicId,
    secretHash,
    displayName: String(displayName || "Music Listener").trim().slice(0, 80) || "Music Listener",
    lastActiveAt: new Date(),
  });

  const token = `${publicId}.${secret}`;
  return { profile, token };
}

/**
 * Sets HttpOnly cookie when appropriate (same-site HTTPS in production, HTTP locally)
 */
export function attachListenerCookie(request, response, token) {
  const host = (request.get("host") || "").split(":")[0].toLowerCase();
  const isHttps =
    request.secure ||
    request.headers["x-forwarded-proto"] === "https" ||
    host.endsWith("developerruhban.online");

  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${365 * 24 * 60 * 60}`,
    isHttps ? "SameSite=None" : "SameSite=Lax",
  ];

  if (isHttps) {
    attrs.push("Secure");
  }
  if (host.endsWith("developerruhban.online")) {
    attrs.push("Domain=.developerruhban.online");
  }

  response.setHeader("Set-Cookie", attrs.join("; "));
}

/**
 * Extracts candidate listener token from header or cookie
 */
export function extractListenerToken(request) {
  const headerToken = request.get("x-listener-token") || "";
  if (headerToken && headerToken.includes(".")) {
    return headerToken.trim();
  }
  const cookies = parseCookies(request.headers.cookie || "");
  if (cookies[COOKIE_NAME] && cookies[COOKIE_NAME].includes(".")) {
    return cookies[COOKIE_NAME].trim();
  }
  return "";
}

/**
 * Verifies <publicId>.<secret> token against MongoDB using timing-safe hash comparison
 */
export async function verifyListenerToken(token) {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx >= token.length - 1) return null;

  const publicId = token.slice(0, dotIdx).trim();
  const secret = token.slice(dotIdx + 1).trim();
  if (!publicId || !secret || publicId.length > 64 || secret.length > 128) {
    return null;
  }

  const profile = await ListenerProfile.findOne({ publicId });
  if (!profile) return null;

  const candidateHash = sha256Hex(secret);
  if (!safeTimingEqual(candidateHash, profile.secretHash)) {
    return null;
  }

  return profile;
}

/**
 * Optional auth middleware: attaches req.listener if valid token is provided
 */
export async function resolveListener(request, _response, next) {
  try {
    const token = extractListenerToken(request);
    if (token) {
      const profile = await verifyListenerToken(token);
      if (profile) {
        request.listener = profile;
        request.listenerToken = token;
        // Opportunistically update lastActiveAt cleanly without blocking response
        if (Date.now() - new Date(profile.lastActiveAt || 0).getTime() > 5 * 60 * 1000) {
          ListenerProfile.updateOne(
            { _id: profile._id },
            { $set: { lastActiveAt: new Date() } }
          ).catch(() => {});
        }
      }
    }
    return next();
  } catch (err) {
    return next(err);
  }
}

/**
 * Strict auth middleware: ensures valid cryptographic visitor session exists,
 * or creates one if autoCreate=true when requested by explicit session/mutation routes.
 */
export function requireListener({ autoCreate = false } = {}) {
  return async (request, response, next) => {
    try {
      const token = extractListenerToken(request);
      if (token) {
        const profile = await verifyListenerToken(token);
        if (profile) {
          request.listener = profile;
          request.listenerToken = token;
          return next();
        }
      }

      if (autoCreate) {
        const { profile, token: newToken } = await createListenerSessionProfile();
        attachListenerCookie(request, response, newToken);
        response.setHeader("X-New-Listener-Token", newToken);
        request.listener = profile;
        request.listenerToken = newToken;
        return next();
      }

      return response.status(401).json({
        message: "Valid listener session is required.",
      });
    } catch (err) {
      return next(err);
    }
  };
}
