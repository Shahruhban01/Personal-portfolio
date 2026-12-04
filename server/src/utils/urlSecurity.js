import dns from "node:dns/promises";
import net from "node:net";
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

const ALLOWED_AUDIO_EXTENSIONS = new Set([
  "mp3",
  "wav",
  "wave",
  "flac",
  "aac",
  "m4a",
  "ogg",
  "oga",
  "opus",
  "weba",
  "webm",
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set(["jpg", "jpeg", "png", "webp", "gif"]);

const TRACKING_QUERY_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "fbclid",
  "gclid",
  "si",
  "feature",
]);

function ipv4ToInt(ip) {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function intToIpv4(num) {
  return [
    (num >>> 24) & 0xff,
    (num >>> 16) & 0xff,
    (num >>> 8) & 0xff,
    num & 0xff,
  ].join(".");
}

function isPrivateIpv4Int(n) {
  const inRange = (cidrBase, maskBits) => {
    const mask = maskBits === 0 ? 0 : (~0 << (32 - maskBits)) >>> 0;
    return (n & mask) >>> 0 === (cidrBase & mask) >>> 0;
  };
  if (inRange(0x00000000, 8)) return "0.0.0.0/8 (unspecified network)";
  if (inRange(0x0a000000, 8)) return "10.0.0.0/8 (RFC1918 private)";
  if (inRange(0x64400000, 10)) return "100.64.0.0/10 (carrier-grade NAT)";
  if (inRange(0x7f000000, 8)) return "127.0.0.0/8 (loopback)";
  if (inRange(0xa9fe0000, 16)) return "169.254.0.0/16 (link-local / cloud metadata)";
  if (inRange(0xac100000, 12)) return "172.16.0.0/12 (RFC1918 private)";
  if (inRange(0xc0000000, 24)) return "192.0.0.0/24 (IETF protocol)";
  if (inRange(0xc0000200, 24)) return "192.0.2.0/24 (TEST-NET-1)";
  if (inRange(0xc0586300, 24)) return "192.88.99.0/24 (6to4 relay anycast)";
  if (inRange(0xc0a80000, 16)) return "192.168.0.0/16 (RFC1918 private)";
  if (inRange(0xc6120000, 15)) return "198.18.0.0/15 (benchmarking)";
  if (inRange(0xc6336400, 24)) return "198.51.100.0/24 (TEST-NET-2)";
  if (inRange(0xcb007100, 24)) return "203.0.113.0/24 (TEST-NET-3)";
  if (inRange(0xe0000000, 4)) return "224.0.0.0/4 (multicast)";
  if (inRange(0xf0000000, 4)) return "240.0.0.0/4 (reserved / broadcast)";
  return null;
}

function expandIpv6(ip) {
  const zoneIdx = ip.indexOf("%");
  const clean = (zoneIdx >= 0 ? ip.slice(0, zoneIdx) : ip).toLowerCase();

  // Convert embedded trailing IPv4 to two hextets if present
  let normalized = clean;
  const lastColon = clean.lastIndexOf(":");
  if (lastColon >= 0 && clean.slice(lastColon + 1).includes(".")) {
    const v4Int = ipv4ToInt(clean.slice(lastColon + 1));
    if (v4Int === null) return null;
    const hi = ((v4Int >>> 16) & 0xffff).toString(16);
    const lo = (v4Int & 0xffff).toString(16);
    normalized = `${clean.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = normalized.split("::");
  if (sides.length > 2) return null;

  let head = sides[0] ? sides[0].split(":").filter(Boolean) : [];
  let tail = sides.length === 2 && sides[1] ? sides[1].split(":").filter(Boolean) : [];

  if (sides.length === 1 && head.length !== 8) return null;
  if (sides.length === 2 && head.length + tail.length >= 8) return null;

  const missing = sides.length === 2 ? 8 - (head.length + tail.length) : 0;
  const full = [...head, ...Array(missing).fill("0"), ...tail];
  if (full.length !== 8) return null;

  const words = full.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  if (words.some((w) => Number.isNaN(w))) return null;
  return words;
}

/**
 * Checks whether an IPv4 or IPv6 literal is private, loopback, link-local, metadata, or reserved.
 */
export function isPrivateOrReservedIp(ip) {
  const raw = String(ip || "").trim().replace(/^\[|\]$/g, "");
  if (raw.includes("%")) {
    return { blocked: true, reason: "Scoped IPv6 zone identifier is not permitted." };
  }

  const kind = net.isIP(raw);
  if (kind === 4) {
    const v4Int = ipv4ToInt(raw);
    if (v4Int === null) return { blocked: true, reason: "Invalid IPv4 address." };
    const reason = isPrivateIpv4Int(v4Int);
    return reason ? { blocked: true, reason } : { blocked: false, reason: "" };
  }

  if (kind === 6) {
    const words = expandIpv6(raw);
    if (!words) return { blocked: true, reason: "Invalid IPv6 address." };

    const isZero = words.every((w) => w === 0);
    if (isZero) return { blocked: true, reason: "::/128 unspecified IPv6" };

    const isLoopback = words.slice(0, 7).every((w) => w === 0) && words[7] === 1;
    if (isLoopback) return { blocked: true, reason: "::1/128 IPv6 loopback" };

    // ::ffff:0:0/96 IPv4-mapped IPv6
    if (
      words.slice(0, 5).every((w) => w === 0) &&
      words[5] === 0xffff
    ) {
      const embeddedV4 = ((words[6] << 16) >>> 0) + words[7];
      const v4Reason = isPrivateIpv4Int(embeddedV4);
      if (v4Reason) {
        return { blocked: true, reason: `IPv4-mapped ${intToIpv4(embeddedV4)} (${v4Reason})` };
      }
      return { blocked: false, reason: "" };
    }

    // 64:ff9b::/96 NAT64 well-known prefix
    if (words[0] === 0x0064 && words[1] === 0xff9b && words[2] === 0 && words[3] === 0 && words[4] === 0 && words[5] === 0) {
      const embeddedV4 = ((words[6] << 16) >>> 0) + words[7];
      const v4Reason = isPrivateIpv4Int(embeddedV4);
      if (v4Reason) {
        return { blocked: true, reason: `NAT64 ${intToIpv4(embeddedV4)} (${v4Reason})` };
      }
    }

    // 2002::/16 (6to4 embedded IPv4)
    if (words[0] === 0x2002) {
      const embeddedV4 = ((words[1] << 16) >>> 0) + words[2];
      const v4Reason = isPrivateIpv4Int(embeddedV4);
      if (v4Reason) {
        return { blocked: true, reason: `6to4 ${intToIpv4(embeddedV4)} (${v4Reason})` };
      }
    }

    // fc00::/7 Unique Local IPv6
    if ((words[0] & 0xfe00) === 0xfc00) {
      return { blocked: true, reason: "fc00::/7 unique local IPv6" };
    }

    // fe80::/10 Link-local IPv6
    if ((words[0] & 0xffc0) === 0xfe80) {
      return { blocked: true, reason: "fe80::/10 link-local IPv6" };
    }

    // fec0::/10 Site-local (deprecated)
    if ((words[0] & 0xffc0) === 0xfec0) {
      return { blocked: true, reason: "fec0::/10 site-local IPv6" };
    }

    // ff00::/8 Multicast
    if ((words[0] & 0xff00) === 0xff00) {
      return { blocked: true, reason: "ff00::/8 multicast IPv6" };
    }

    // 2001:db8::/32 Documentation
    if (words[0] === 0x2001 && words[1] === 0x0db8) {
      return { blocked: true, reason: "2001:db8::/32 documentation IPv6" };
    }

    // 100::/64 Discard-Only
    if (words[0] === 0x0100 && words[1] === 0 && words[2] === 0 && words[3] === 0) {
      return { blocked: true, reason: "100::/64 discard IPv6" };
    }

    return { blocked: false, reason: "" };
  }

  return { blocked: true, reason: "Unrecognized IP address family." };
}

export function extractYoutubeVideoId(parsedUrl) {
  const host = parsedUrl.hostname.toLowerCase().replace(/^www\./, "");
  if (host === "youtu.be") {
    const seg = parsedUrl.pathname.split("/").filter(Boolean)[0] || "";
    return /^[a-zA-Z0-9_-]{11}$/.test(seg) ? seg : null;
  }
  if (
    host === "youtube.com" ||
    host === "m.youtube.com" ||
    host === "music.youtube.com" ||
    host === "youtube-nocookie.com"
  ) {
    if (parsedUrl.pathname === "/watch") {
      const v = parsedUrl.searchParams.get("v") || "";
      return /^[a-zA-Z0-9_-]{11}$/.test(v) ? v : null;
    }
    if (parsedUrl.pathname === "/attribution_link") {
      const inner = parsedUrl.searchParams.get("u") || "";
      if (inner) {
        try {
          const innerUrl = new URL(inner, "https://www.youtube.com");
          return extractYoutubeVideoId(innerUrl);
        } catch (_e) {}
      }
    }
    const parts = parsedUrl.pathname.split("/").filter(Boolean);
    if (parts.length >= 2 && ["shorts", "embed", "live", "v", "e"].includes(parts[0])) {
      return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
    }
  }
  return null;
}

export function extractYoutubeCollectionInfo(parsedUrl) {
  const parts = parsedUrl.pathname.split("/").filter(Boolean);
  const listId = parsedUrl.searchParams.get("list") || "";
  if ((parsedUrl.pathname === "/playlist" || parts[0] === "playlist") && /^[a-zA-Z0-9_-]{10,}$/.test(listId)) {
    return { kind: "playlist", id: listId };
  }
  if (parts[0] === "browse" && parts[1]) {
    return { kind: "browse", id: parts[1] };
  }
  if (parts[0] && (parts[0].startsWith("@") || ["channel", "c", "user"].includes(parts[0]))) {
    return { kind: "channel", id: parts.join("/") };
  }
  return null;
}

export function isYoutubeHostname(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^www\./, "");
  return (
    h === "youtu.be" ||
    h === "youtube.com" ||
    h === "m.youtube.com" ||
    h === "music.youtube.com" ||
    h === "youtube-nocookie.com"
  );
}

/**
 * Validates raw URL syntax, protocol, host hygiene, and returns canonical source identifiers.
 */
export function classifyAndCanonicalizeUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    const err = new Error("Invalid URL syntax or disallowed whitespace/control characters.");
    err.code = "INVALID_URL";
    throw err;
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch (_e) {
    const err = new Error("Malformed URL.");
    err.code = "INVALID_URL";
    throw err;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    const err = new Error(`Unsupported protocol "${parsed.protocol}". Only http and https are allowed.`);
    err.code = "UNSUPPORTED_PROTOCOL";
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error("Embedded URL credentials are not permitted.");
    err.code = "INVALID_URL";
    throw err;
  }

  const hostLower = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!hostLower) {
    const err = new Error("URL hostname is required.");
    err.code = "INVALID_URL";
    throw err;
  }

  if (
    BLOCKED_HOSTNAMES.has(hostLower) ||
    hostLower.endsWith(".localhost") ||
    hostLower.endsWith(".local") ||
    hostLower.endsWith(".internal") ||
    hostLower.endsWith(".localdomain") ||
    hostLower.endsWith(".home.arpa")
  ) {
    const err = new Error(`Blocked internal/local hostname "${hostLower}" (SSRF protection).`);
    err.code = "SSRF_BLOCKED";
    throw err;
  }

  if (isYoutubeHostname(hostLower)) {
    const videoId = extractYoutubeVideoId(parsed);
    if (videoId) {
      return {
        sourceType: "youtube_authorized",
        videoId,
        cleanUrl: `https://www.youtube.com/watch?v=${videoId}`,
        canonicalSourceId: `youtube:${videoId}`,
        parsedUrl: new URL(`https://www.youtube.com/watch?v=${videoId}`),
      };
    }

    const coll = extractYoutubeCollectionInfo(parsed);
    if (coll) {
      return {
        sourceType: "youtube_collection",
        collectionKind: coll.kind,
        collectionId: coll.id,
        videoId: null,
        cleanUrl: parsed.href,
        canonicalSourceId: `yt_${coll.kind}:${coll.id}`,
        parsedUrl: parsed,
      };
    }

    // Any other valid YouTube link will be dynamically resolved via Innertube resolveURL
    return {
      sourceType: "youtube_resolve",
      videoId: null,
      cleanUrl: parsed.href,
      canonicalSourceId: `yt_url:${parsed.href}`,
      parsedUrl: parsed,
    };
  }

  const normalized = new URL(parsed.href);
  normalized.hash = "";
  for (const key of Array.from(normalized.searchParams.keys())) {
    if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) {
      normalized.searchParams.delete(key);
    }
  }
  normalized.searchParams.sort();

  return {
    sourceType: "url_import",
    videoId: null,
    cleanUrl: parsed.href,
    canonicalSourceId: normalized.href,
    parsedUrl: parsed,
  };
}

/**
 * Resolves DNS and guarantees EVERY returned IPv4/IPv6 address is publicly routable (non-private, non-metadata).
 */
export async function validateAndResolvePublicUrl(rawUrl) {
  const classified = classifyAndCanonicalizeUrl(rawUrl);
  const { parsedUrl } = classified;
  const hostClean = parsedUrl.hostname.replace(/^\[|\]$/g, "");

  const ipKind = net.isIP(hostClean);
  if (ipKind !== 0) {
    const check = isPrivateOrReservedIp(hostClean);
    if (check.blocked) {
      const err = new Error(`Blocked target IP ${hostClean}: ${check.reason} (SSRF protection).`);
      err.code = "SSRF_BLOCKED";
      throw err;
    }
    return {
      ...classified,
      resolvedAddress: hostClean,
      family: ipKind,
    };
  }

  let records;
  try {
    records = await dns.lookup(hostClean, { all: true, verbatim: true });
  } catch (dnsErr) {
    const err = new Error(`DNS resolution failed for ${hostClean}: ${dnsErr.code || dnsErr.message}`);
    err.code = "DNS_FAILED";
    throw err;
  }

  if (!Array.isArray(records) || records.length === 0) {
    const err = new Error(`No DNS A/AAAA records found for ${hostClean}.`);
    err.code = "DNS_FAILED";
    throw err;
  }

  for (const rec of records) {
    const check = isPrivateOrReservedIp(rec.address);
    if (check.blocked) {
      const err = new Error(
        `Blocked resolved IP ${rec.address} for ${hostClean}: ${check.reason} (SSRF protection).`
      );
      err.code = "SSRF_BLOCKED";
      throw err;
    }
  }

  return {
    ...classified,
    resolvedAddress: records[0].address,
    family: records[0].family,
  };
}

function pinnedHttpRequest(resolved, { method = "GET", headers = {}, timeoutMs = 20000, signal }) {
  return new Promise((resolve, reject) => {
    const { parsedUrl, resolvedAddress, family } = resolved;
    const isHttps = parsedUrl.protocol === "https:";
    const mod = isHttps ? https : http;

    const reqOptions = {
      protocol: parsedUrl.protocol,
      hostname: parsedUrl.hostname,
      port: parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80),
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      method,
      headers: {
        "User-Agent": "RuhbanAudioImporter/1.0 (+https://developerruhban.online)",
        Accept: "*/*",
        ...headers,
      },
      // Pin socket to already-SSRF-validated IP to prevent DNS rebinding TOCTOU
      lookup: (_hostname, _opts, cb) => {
        if (typeof _opts === "function") {
          return _opts(null, resolvedAddress, family);
        }
        if (_opts && _opts.all) {
          return cb(null, [{ address: resolvedAddress, family }]);
        }
        return cb(null, resolvedAddress, family);
      },
      servername: net.isIP(parsedUrl.hostname.replace(/^\[|\]$/g, "")) ? undefined : parsedUrl.hostname,
      timeout: timeoutMs,
    };

    const req = mod.request(reqOptions, (res) => {
      cleanupAbort();
      resolve(res);
    });

    const onAbort = () => {
      req.destroy(new DOMException("Aborted", "AbortError"));
    };
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    if (signal) {
      if (signal.aborted) {
        req.destroy(new DOMException("Aborted", "AbortError"));
        return reject(new DOMException("Aborted", "AbortError"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("timeout", () => {
      cleanupAbort();
      req.destroy(Object.assign(new Error("Upstream request timed out."), { code: "ETIMEDOUT" }));
    });

    req.on("error", (err) => {
      cleanupAbort();
      reject(err);
    });

    req.end();
  });
}

/**
 * Executes an HTTP/HTTPS request with SSRF validation on the initial URL AND every redirect hop (max 5).
 */
export async function ssrfSafeRequest(rawUrl, { method = "GET", headers = {}, timeoutMs = 20000, maxRedirects = 5, signal } = {}) {
  let currentUrl = rawUrl;
  let hops = 0;

  while (true) {
    const resolved = await validateAndResolvePublicUrl(currentUrl);
    const res = await pinnedHttpRequest(resolved, { method, headers, timeoutMs, signal });

    if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
      res.resume();
      const location = res.headers.location;
      if (!location) {
        const err = new Error(`HTTP ${res.statusCode} redirect missing Location header.`);
        err.code = "INVALID_REDIRECT";
        throw err;
      }
      if (hops >= maxRedirects) {
        const err = new Error(`Exceeded maximum redirects (${maxRedirects}).`);
        err.code = "TOO_MANY_REDIRECTS";
        throw err;
      }
      hops += 1;
      currentUrl = new URL(location, resolved.parsedUrl.href).href;
      continue;
    }

    return {
      response: res,
      finalUrl: resolved.parsedUrl.href,
      resolved,
    };
  }
}

/**
 * Inspects file magic bytes and MIME/extension hints to confirm genuine audio payload.
 */
export function sniffAudioBuffer(buf, contentType = "", urlPath = "") {
  if (!buf || buf.length < 4) {
    return { valid: false, format: "", reason: "File header is empty or too short." };
  }

  const headText = buf.slice(0, Math.min(buf.length, 512)).toString("utf8").trimStart().toLowerCase();
  if (
    headText.startsWith("<!doctype") ||
    headText.startsWith("<html") ||
    headText.startsWith("<xml") ||
    headText.startsWith("<svg") ||
    headText.startsWith("{")
  ) {
    return { valid: false, format: "", reason: "URL returned HTML/JSON/XML webpage rather than an audio stream." };
  }

  // Executable / Archive signatures
  if (
    (buf[0] === 0x4d && buf[1] === 0x5a) || // PE/MZ
    (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) || // ELF
    (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) || // ZIP
    buf.slice(0, 4).toString("ascii") === "%PDF"
  ) {
    return { valid: false, format: "", reason: "Blocked non-audio binary/archive payload." };
  }

  if (buf.slice(0, 3).toString("ascii") === "ID3") {
    return { valid: true, format: "mp3", reason: "" };
  }
  if (buf.length >= 12 && buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WAVE") {
    return { valid: true, format: "wav", reason: "" };
  }
  if (buf.slice(0, 4).toString("ascii") === "fLaC") {
    return { valid: true, format: "flac", reason: "" };
  }
  if (buf.slice(0, 4).toString("ascii") === "OggS") {
    return { valid: true, format: "ogg", reason: "" };
  }
  if (buf.length >= 8 && buf.slice(4, 8).toString("ascii") === "ftyp") {
    return { valid: true, format: "m4a", reason: "" };
  }
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { valid: true, format: "webm", reason: "" };
  }

  // Raw MPEG / ADTS AAC frame sync scan in first 2KB
  for (let i = 0; i < Math.min(buf.length - 1, 2048); i++) {
    if (buf[i] === 0xff) {
      const b1 = buf[i + 1];
      if ((b1 & 0xf6) === 0xf0) {
        return { valid: true, format: "aac", reason: "" };
      }
      if ((b1 & 0xe0) === 0xe0 && (b1 & 0x06) !== 0x00) {
        return { valid: true, format: "mp3", reason: "" };
      }
    }
  }

  // Allow extension/content-type fallback only when content-type is explicitly audio/* and non-HTML
  const mimeLower = String(contentType || "").toLowerCase().split(";")[0].trim();
  const urlExt = path.extname(urlPath || "").replace(".", "").toLowerCase();
  if (mimeLower.startsWith("audio/") || ALLOWED_AUDIO_EXTENSIONS.has(urlExt)) {
    return {
      valid: true,
      format: ALLOWED_AUDIO_EXTENSIONS.has(urlExt) ? urlExt : "mp3",
      reason: "",
    };
  }

  return {
    valid: false,
    format: "",
    reason: `Unrecognized audio payload (Content-Type: ${mimeLower || "unknown"}).`,
  };
}

/**
 * Inspects raster image magic bytes (JPEG, PNG, GIF, WEBP). Rejects SVG/HTML.
 */
export function sniffImageBuffer(buf) {
  if (!buf || buf.length < 12) return { valid: false, ext: "", mime: "" };
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { valid: true, ext: "jpg", mime: "image/jpeg" };
  }
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { valid: true, ext: "png", mime: "image/png" };
  }
  if (buf.slice(0, 4).toString("ascii") === "GIF8") {
    return { valid: true, ext: "gif", mime: "image/gif" };
  }
  if (buf.slice(0, 4).toString("ascii") === "RIFF" && buf.slice(8, 12).toString("ascii") === "WEBP") {
    return { valid: true, ext: "webp", mime: "image/webp" };
  }
  return { valid: false, ext: "", mime: "" };
}

/**
 * Streams a remote audio URL directly to disk with SSRF protection, byte limit enforcement, live speed & SHA-256 checksum.
 */
export async function ssrfSafeDownloadToFile({
  url,
  destPath,
  maxBytes = 200 * 1024 * 1024,
  signal,
  onProgress,
  requestImpl = null, // Clean test injection hook ONLY when invoked directly inside automated tests
}) {
  const requester = requestImpl || ssrfSafeRequest;
  const { response, finalUrl } = await requester(url, {
    method: "GET",
    timeoutMs: 30000,
    signal,
  });

  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.resume();
    const err = new Error(`Source server returned HTTP ${response.statusCode}.`);
    err.code = "UPSTREAM_HTTP_ERROR";
    err.httpStatus = response.statusCode;
    throw err;
  }

  const contentType = String(response.headers["content-type"] || "");
  const contentLen = parseInt(response.headers["content-length"] || "0", 10);
  const totalBytes = Number.isFinite(contentLen) && contentLen > 0 ? contentLen : 0;

  if (totalBytes > maxBytes) {
    response.destroy();
    const err = new Error(
      `Remote file size (${Math.round(totalBytes / (1024 * 1024))} MB) exceeds max allowed ${Math.round(maxBytes / (1024 * 1024))} MB.`
    );
    err.code = "FILE_TOO_LARGE";
    throw err;
  }

  const hash = crypto.createHash("sha256");
  const writer = fs.createWriteStream(destPath);

  let downloadedBytes = 0;
  let sniffChecked = false;
  let sniffChunks = [];
  let sniffLen = 0;
  let sniffResult = { valid: true, format: "" };

  let lastEmitAt = Date.now();
  let lastSpeedCheckAt = Date.now();
  let lastSpeedBytes = 0;
  let speedBps = 0;

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        response.destroy();
        writer.destroy();
        reject(err);
      };

      if (signal) {
        const onAbort = () => fail(new DOMException("Aborted", "AbortError"));
        if (signal.aborted) return onAbort();
        signal.addEventListener("abort", onAbort, { once: true });
      }

      response.on("data", (chunk) => {
        downloadedBytes += chunk.length;
        if (downloadedBytes > maxBytes) {
          const err = new Error(
            `Download exceeded maximum allowed file size of ${Math.round(maxBytes / (1024 * 1024))} MB.`
          );
          err.code = "FILE_TOO_LARGE";
          return fail(err);
        }

        if (!sniffChecked) {
          sniffChunks.push(chunk);
          sniffLen += chunk.length;
          if (sniffLen >= 2048) {
            const firstBuf = Buffer.concat(sniffChunks);
            sniffChunks = null;
            sniffChecked = true;
            const parsedFinal = new URL(finalUrl);
            sniffResult = sniffAudioBuffer(firstBuf, contentType, parsedFinal.pathname);
            if (!sniffResult.valid) {
              const err = new Error(sniffResult.reason);
              err.code = "INVALID_AUDIO_FORMAT";
              return fail(err);
            }
          }
        }

        hash.update(chunk);

        if (!writer.write(chunk)) {
          response.pause();
          writer.once("drain", () => response.resume());
        }

        const now = Date.now();
        const dtSpeed = (now - lastSpeedCheckAt) / 1000;
        if (dtSpeed >= 0.4) {
          speedBps = Math.round((downloadedBytes - lastSpeedBytes) / dtSpeed);
          lastSpeedCheckAt = now;
          lastSpeedBytes = downloadedBytes;
        }

        if (onProgress && now - lastEmitAt >= 250) {
          lastEmitAt = now;
          onProgress({
            downloadedBytes,
            totalBytes,
            percent: totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : null,
            speedBps,
          });
        }
      });

      response.on("end", () => {
        if (!sniffChecked && sniffChunks && sniffChunks.length > 0) {
          const firstBuf = Buffer.concat(sniffChunks);
          const parsedFinal = new URL(finalUrl);
          sniffResult = sniffAudioBuffer(firstBuf, contentType, parsedFinal.pathname);
          if (!sniffResult.valid) {
            const err = new Error(sniffResult.reason);
            err.code = "INVALID_AUDIO_FORMAT";
            return fail(err);
          }
        } else if (downloadedBytes === 0) {
          const err = new Error("Upstream returned an empty response (0 bytes).");
          err.code = "EMPTY_RESPONSE";
          return fail(err);
        }
        writer.end();
      });

      writer.on("finish", () => {
        if (settled) return;
        settled = true;
        if (onProgress) {
          onProgress({
            downloadedBytes,
            totalBytes: totalBytes || downloadedBytes,
            percent: 100,
            speedBps,
          });
        }
        resolve();
      });

      response.on("error", fail);
      writer.on("error", fail);
    });
  } catch (err) {
    await fs.promises.rm(destPath, { force: true }).catch(() => {});
    throw err;
  }

  return {
    finalUrl,
    contentType,
    downloadedBytes,
    totalBytes: totalBytes || downloadedBytes,
    sha256: hash.digest("hex"),
    sniffedFormat: sniffResult.format || "",
    headers: response.headers || {},
  };
}

/**
 * Fetches a bounded buffer (for oEmbed JSON, HEAD probe, or cover art) safely under SSRF controls.
 */
export async function ssrfSafeFetchBuffer(rawUrl, { maxBytes = 10 * 1024 * 1024, timeoutMs = 15000, signal, requestImpl = null } = {}) {
  const requester = requestImpl || ssrfSafeRequest;
  const { response, finalUrl } = await requester(rawUrl, {
    method: "GET",
    timeoutMs,
    signal,
  });

  if (response.statusCode < 200 || response.statusCode >= 300) {
    response.resume();
    const err = new Error(`HTTP ${response.statusCode} when fetching ${finalUrl}`);
    err.code = "UPSTREAM_HTTP_ERROR";
    err.httpStatus = response.statusCode;
    throw err;
  }

  const chunks = [];
  let total = 0;

  await new Promise((resolve, reject) => {
    response.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        response.destroy();
        return reject(Object.assign(new Error("Payload exceeded buffer cap."), { code: "FILE_TOO_LARGE" }));
      }
      chunks.push(c);
    });
    response.on("end", resolve);
    response.on("error", reject);
  });

  return {
    buffer: Buffer.concat(chunks),
    finalUrl,
    headers: response.headers || {},
    contentType: String(response.headers["content-type"] || ""),
  };
}

export { ALLOWED_AUDIO_EXTENSIONS, ALLOWED_IMAGE_EXTENSIONS };
