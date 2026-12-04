import crypto from "node:crypto";
import mongoose from "mongoose";

/**
 * Escapes all RegExp metacharacters to safely construct regexes from untrusted input (prevents ReDoS).
 */
export function escapeRegex(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Validates a MongoDB ObjectId string safely.
 */
export function isValidObjectId(id) {
  return typeof id === "string" && mongoose.Types.ObjectId.isValid(id) && String(new mongoose.Types.ObjectId(id)) === id;
}

/**
 * Computes a peppered SHA-256 hex digest (for IPs, user-agents, etc.)
 */
export function hashWithPepper(value, domain = "music") {
  const pepper = process.env.ADMIN_TOKEN || "portfolio-default-pepper";
  return crypto
    .createHmac("sha256", `${pepper}:${domain}`)
    .update(String(value || ""))
    .digest("hex");
}

/**
 * Computes SHA-256 hex digest of high-entropy cryptographic secret
 */
export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

/**
 * Constant-time string comparison for fixed-length digests/tokens
 */
export function safeTimingEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Generates an unguessable URL-safe ID for public sharing (72+ bits entropy by default)
 */
export function generateShareId(bytes = 9) {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * Picks only explicitly allowlisted keys from an untrusted object (prevents mass assignment).
 */
export function pickAllowed(body, allowedKeys) {
  const out = {};
  if (!body || typeof body !== "object") return out;
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined) {
      out[key] = body[key];
    }
  }
  return out;
}

/**
 * Extracts anonymized/hashed client IP from Express request
 */
export function getHashedRequestIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  const raw = Array.isArray(forwarded)
    ? forwarded[0]
    : typeof forwarded === "string"
      ? forwarded.split(",")[0].trim()
      : request.ip || request.socket?.remoteAddress || "unknown";
  return hashWithPepper(raw, "ip");
}

/**
 * Sanitizes a download filename and builds RFC 6266 Content-Disposition header
 */
export function sanitizeDownloadFilename(title, artist, format = "mp3") {
  const cleanPart = (val) =>
    String(val || "")
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 90);

  const safeTitle = cleanPart(title) || "Track";
  const safeArtist = cleanPart(artist);
  const ext = String(format || "mp3")
    .replace(/[^a-z0-9]/gi, "")
    .toLowerCase() || "mp3";

  const fullName =
    safeArtist && safeArtist.toLowerCase() !== "unknown artist"
      ? `${safeArtist} - ${safeTitle}.${ext}`
      : `${safeTitle}.${ext}`;

  const asciiFallback = fullName.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");
  const utf8Encoded = encodeURIComponent(fullName).replace(
    /['()*!]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );

  return {
    filename: fullName,
    header: `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`,
  };
}

/**
 * Checks User-Agent against common automated bots/scrapers so analytics aren't skewed
 */
export function isBotUserAgent(ua = "") {
  if (!ua || typeof ua !== "string") return false;
  return /(bot|crawler|spider|slurp|mediapartners|facebookexternalhit|bingpreview|headlesschrome|lighthouse|wget|curl|python-requests|go-http-client|scrapy|axios|node-fetch)/i.test(
    ua
  );
}

/**
 * Parses HTTP Cookie header into a key/value map without external dependencies
 */
export function parseCookies(cookieHeader = "") {
  const result = {};
  if (!cookieHeader || typeof cookieHeader !== "string") return result;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const idx = pair.indexOf("=");
    if (idx === -1) continue;
    const key = pair.slice(0, idx).trim();
    const val = pair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch (_e) {
      result[key] = val;
    }
  }
  return result;
}

/**
 * Returns today's UTC date string YYYY-MM-DD
 */
export function getUtcDateKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}
