import crypto from "node:crypto";
import MusicAdminSettings from "../models/MusicAdminSettings.js";
import MusicAccessSession, { MusicAccessLock } from "../models/MusicAccessSession.js";
import { getHashedRequestIp, safeTimingEqual, sha256Hex } from "../utils/security.js";

const SETTINGS_KEY = "music_admin_settings";
const SLOT_LOCK_KEY = "music_access_slot_lock";
const LOCK_TTL_MS = 5000;
const HEARTBEAT_STALE_MS = 5 * 60 * 1000;

function summarizeUserAgent(rawUa) {
  const ua = String(rawUa || "").trim();
  if (!ua) return "Unknown browser";
  let browser = "Browser";
  if (/Edg\//i.test(ua)) browser = "Edge";
  else if (/Chrome\//i.test(ua)) browser = "Chrome";
  else if (/Firefox\//i.test(ua)) browser = "Firefox";
  else if (/Safari\//i.test(ua)) browser = "Safari";

  let os = "Desktop";
  if (/iPhone|iPad|iPod/i.test(ua)) os = "iOS";
  else if (/Android/i.test(ua)) os = "Android";
  else if (/Windows/i.test(ua)) os = "Windows";
  else if (/Mac OS X/i.test(ua)) os = "macOS";
  else if (/Linux/i.test(ua)) os = "Linux";

  return `${browser} (${os})`.slice(0, 180);
}

export function formatAccessSession(doc, nowMs = Date.now()) {
  if (!doc) return null;
  const expiresMs = new Date(doc.expiresAt).getTime();
  const remainingSeconds = Math.max(0, Math.floor((expiresMs - nowMs) / 1000));
  return {
    sessionId: doc.sessionId,
    grantedAt: doc.grantedAt,
    expiresAt: doc.expiresAt,
    lastHeartbeatAt: doc.lastHeartbeatAt,
    remainingSeconds,
    serverNow: new Date(nowMs).toISOString(),
    userAgentSummary: doc.userAgentSummary || "",
    ipHashShort: doc.ipHash ? String(doc.ipHash).slice(0, 10) : "",
    status: doc.status,
  };
}

export async function getMusicAccessConfig() {
  const doc = await MusicAdminSettings.findOne({ key: SETTINGS_KEY }).lean();
  const envCode = String(process.env.MUSIC_ACCESS_CODE || "12345");
  const expectedCodeHash = doc?.accessCodeHash || sha256Hex(envCode);

  return {
    accessControlEnabled: doc?.accessControlEnabled !== false,
    expectedCodeHash,
    accessCodeSource: doc?.accessCodeHash ? "admin_settings" : "env",
    maxConcurrentSessions: Math.min(500, Math.max(1, Number(doc?.maxConcurrentSessions) || 5)),
    sessionDurationMinutes: Math.min(1440, Math.max(1, Number(doc?.sessionDurationMinutes) || 30)),
  };
}

export async function cleanupExpiredAccessSessions(now = new Date()) {
  const staleCutoff = new Date(now.getTime() - HEARTBEAT_STALE_MS);
  const res = await MusicAccessSession.updateMany(
    {
      status: "active",
      $or: [
        { expiresAt: { $lte: now } },
        { lastHeartbeatAt: { $lte: staleCutoff } },
      ],
    },
    {
      $set: {
        status: "expired",
        revokedAt: now,
        revokedReason: "expired",
      },
    }
  );
  return res.modifiedCount || 0;
}

async function acquireSlotLock() {
  const ownerToken = crypto.randomBytes(12).toString("hex");
  for (let attempt = 0; attempt < 30; attempt++) {
    const now = new Date();
    const lockUntil = new Date(now.getTime() + LOCK_TTL_MS);
    try {
      const acquired = await MusicAccessLock.findOneAndUpdate(
        {
          key: SLOT_LOCK_KEY,
          $or: [{ lockedUntil: { $lt: now } }, { lockedUntil: { $exists: false } }],
        },
        {
          $set: { lockedUntil: lockUntil, ownerToken },
          $setOnInsert: { key: SLOT_LOCK_KEY },
        },
        { upsert: true, new: true }
      ).lean();

      if (acquired && acquired.ownerToken === ownerToken) {
        return ownerToken;
      }
    } catch (err) {
      if (err?.code !== 11000) throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Timed out waiting for listener slot lock.");
}

async function releaseSlotLock(ownerToken) {
  if (!ownerToken) return;
  try {
    await MusicAccessLock.updateOne(
      { key: SLOT_LOCK_KEY, ownerToken },
      { $set: { lockedUntil: new Date(0), ownerToken: "" } }
    );
  } catch (_err) {}
}

export async function validateAccessSessionToken(token) {
  const now = new Date();
  if (!token || typeof token !== "string") {
    return { valid: false, reason: "NO_SESSION", session: null };
  }
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx >= token.length - 1) {
    return { valid: false, reason: "INVALID_TOKEN", session: null };
  }
  const sessionId = token.slice(0, dotIdx).trim();
  const secret = token.slice(dotIdx + 1).trim();
  if (!sessionId || !secret || sessionId.length > 80 || secret.length > 160) {
    return { valid: false, reason: "INVALID_TOKEN", session: null };
  }

  const doc = await MusicAccessSession.findOne({ sessionId });
  if (!doc) {
    return { valid: false, reason: "NO_SESSION", session: null };
  }

  const candidateHash = sha256Hex(secret);
  if (!safeTimingEqual(candidateHash, doc.tokenHash)) {
    return { valid: false, reason: "INVALID_TOKEN", session: null };
  }

  if (doc.status === "revoked") {
    return {
      valid: false,
      reason: doc.revokedReason === "admin_terminated" ? "ADMIN_TERMINATED" : "SESSION_EXPIRED",
      session: null,
    };
  }

  const staleCutoff = new Date(now.getTime() - HEARTBEAT_STALE_MS);
  if (doc.status !== "active" || doc.expiresAt <= now || doc.lastHeartbeatAt <= staleCutoff) {
    if (doc.status === "active") {
      doc.status = "expired";
      doc.revokedAt = now;
      doc.revokedReason = "expired";
      await doc.save();
    }
    return { valid: false, reason: "SESSION_EXPIRED", session: null };
  }

  return { valid: true, reason: "ACTIVE", session: doc };
}

export async function heartbeatAccessSession(token) {
  const check = await validateAccessSessionToken(token);
  if (!check.valid) {
    return check;
  }
  const now = new Date();
  // Explicitly only update lastHeartbeatAt — NEVER extend expiresAt
  await MusicAccessSession.updateOne(
    { _id: check.session._id, status: "active" },
    { $set: { lastHeartbeatAt: now } }
  );
  check.session.lastHeartbeatAt = now;
  return { valid: true, reason: "ACTIVE", session: check.session };
}

export async function getSlotAvailabilitySummary() {
  const now = new Date();
  await cleanupExpiredAccessSessions(now);
  const config = await getMusicAccessConfig();
  const activeCount = await MusicAccessSession.countDocuments({
    status: "active",
    expiresAt: { $gt: now },
  });
  return {
    accessControlEnabled: config.accessControlEnabled,
    maxConcurrentSessions: config.maxConcurrentSessions,
    sessionDurationMinutes: config.sessionDurationMinutes,
    activeSessionsCount: activeCount,
    slotsAvailable: Math.max(0, config.maxConcurrentSessions - activeCount),
  };
}

export async function verifyAccessCodeAndReserveSlot({
  submittedCode,
  browserInstanceId,
  existingToken,
  request,
}) {
  const config = await getMusicAccessConfig();
  const cleanCode = String(submittedCode ?? "").trim();

  if (!cleanCode) {
    return {
      granted: false,
      status: 400,
      code: "ACCESS_CODE_REQUIRED",
      message: "Access code is required.",
    };
  }

  const submittedHash = sha256Hex(cleanCode);
  if (!safeTimingEqual(submittedHash, config.expectedCodeHash)) {
    return {
      granted: false,
      status: 401,
      code: "INVALID_ACCESS_CODE",
      message: "Incorrect access code. Please check your code and try again.",
    };
  }

  const cleanBrowserId =
    String(browserInstanceId || "").trim().slice(0, 96) ||
    `br_${crypto.randomBytes(12).toString("base64url")}`;

  const lockOwner = await acquireSlotLock();
  try {
    const now = new Date();
    await cleanupExpiredAccessSessions(now);

    // 1. If the caller already has a valid active token, reuse that exact session (no slot consumed, no expiry extension)
    if (existingToken) {
      const existingCheck = await validateAccessSessionToken(existingToken);
      if (existingCheck.valid && existingCheck.session) {
        await MusicAccessSession.updateOne(
          { _id: existingCheck.session._id },
          { $set: { lastHeartbeatAt: now } }
        );
        return {
          granted: true,
          status: 200,
          reused: true,
          accessToken: existingToken,
          browserInstanceId: existingCheck.session.browserInstanceId,
          session: formatAccessSession(existingCheck.session, now.getTime()),
        };
      }
    }

    // 2. If this browser already holds an active non-expired session (e.g. another tab), reuse the same slot & keep expiresAt
    const activeForBrowser = await MusicAccessSession.findOne({
      browserInstanceId: cleanBrowserId,
      status: "active",
      expiresAt: { $gt: now },
    });

    if (activeForBrowser) {
      const secret = crypto.randomBytes(32).toString("base64url");
      activeForBrowser.tokenHash = sha256Hex(secret);
      activeForBrowser.lastHeartbeatAt = now;
      await activeForBrowser.save();

      return {
        granted: true,
        status: 200,
        reused: true,
        accessToken: `${activeForBrowser.sessionId}.${secret}`,
        browserInstanceId: cleanBrowserId,
        session: formatAccessSession(activeForBrowser, now.getTime()),
      };
    }

    // 3. Enforce concurrent listener limit atomically
    const activeCount = await MusicAccessSession.countDocuments({
      status: "active",
      expiresAt: { $gt: now },
    });

    if (activeCount >= config.maxConcurrentSessions) {
      return {
        granted: false,
        status: 403,
        code: "ACCESS_SLOTS_FULL",
        message: `Access restricted: all ${config.maxConcurrentSessions} concurrent listener slots are currently in use.`,
        activeSessionsCount: activeCount,
        maxConcurrentSessions: config.maxConcurrentSessions,
      };
    }

    // 4. Create new session with fixed server-side expiration timestamp
    const sessionId = `acc_${crypto.randomBytes(14).toString("base64url")}`;
    const secret = crypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + config.sessionDurationMinutes * 60 * 1000);

    const created = await MusicAccessSession.create({
      sessionId,
      tokenHash: sha256Hex(secret),
      browserInstanceId: cleanBrowserId,
      ipHash: getHashedRequestIp(request),
      userAgentSummary: summarizeUserAgent(request.get("user-agent")),
      grantedAt: now,
      expiresAt,
      lastHeartbeatAt: now,
      status: "active",
    });

    return {
      granted: true,
      status: 201,
      reused: false,
      accessToken: `${sessionId}.${secret}`,
      browserInstanceId: cleanBrowserId,
      session: formatAccessSession(created, now.getTime()),
    };
  } finally {
    await releaseSlotLock(lockOwner);
  }
}

export async function listActiveAccessSessions() {
  const now = new Date();
  await cleanupExpiredAccessSessions(now);
  const config = await getMusicAccessConfig();
  const docs = await MusicAccessSession.find({
    status: "active",
    expiresAt: { $gt: now },
  })
    .sort({ grantedAt: -1 })
    .lean();

  const nowMs = now.getTime();
  return {
    accessControlEnabled: config.accessControlEnabled,
    maxConcurrentSessions: config.maxConcurrentSessions,
    sessionDurationMinutes: config.sessionDurationMinutes,
    activeCount: docs.length,
    sessions: docs.map((d) => formatAccessSession(d, nowMs)),
  };
}

export async function terminateAccessSession(sessionId, reason = "admin_terminated") {
  const cleanId = String(sessionId || "").trim();
  if (!cleanId) return null;
  const now = new Date();
  const updated = await MusicAccessSession.findOneAndUpdate(
    { sessionId: cleanId, status: "active" },
    {
      $set: {
        status: "revoked",
        revokedAt: now,
        revokedReason: reason,
      },
    },
    { new: true }
  ).lean();
  return updated;
}
