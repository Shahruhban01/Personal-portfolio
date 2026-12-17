import crypto from "node:crypto";
import MusicAdminSettings from "../models/MusicAdminSettings.js";
import MusicAccessSession, { MusicAccessLock } from "../models/MusicAccessSession.js";
import { extractListenerToken, verifyListenerToken } from "../middleware/listenerAuth.js";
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
    listenerPublicId: doc.listenerPublicId || "",
    listenerName: doc.listenerName || "",
    ipHashShort: doc.ipHash ? String(doc.ipHash).slice(0, 10) : "",
    status: doc.status,
  };
}

async function resolveVisitorIdentityFromRequest(request) {
  try {
    if (!request) return { listenerPublicId: "", listenerName: "" };
    const listenerToken = extractListenerToken(request);
    if (!listenerToken) return { listenerPublicId: "", listenerName: "" };
    const profile = await verifyListenerToken(listenerToken);
    if (!profile) return { listenerPublicId: "", listenerName: "" };
    return {
      listenerPublicId: String(profile.publicId || "").slice(0, 64),
      listenerName: String(profile.displayName || "").trim().slice(0, 80),
    };
  } catch (_err) {
    return { listenerPublicId: "", listenerName: "" };
  }
}

export async function syncListenerNameOnAccessSessions({ token = "", listenerPublicId = "", displayName = "" }) {
  const cleanName = String(displayName || "").trim().slice(0, 80);
  const cleanPubId = String(listenerPublicId || "").trim().slice(0, 64);
  const sessionId = token && token.includes(".") ? token.slice(0, token.indexOf(".")).trim() : "";

  const orConds = [];
  if (sessionId) orConds.push({ sessionId });
  if (cleanPubId) orConds.push({ listenerPublicId: cleanPubId });
  if (orConds.length === 0) return;

  const setFields = { listenerName: cleanName };
  if (cleanPubId) setFields.listenerPublicId = cleanPubId;

  await MusicAccessSession.updateMany(
    { status: "active", $or: orConds },
    { $set: setFields }
  );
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

export async function heartbeatAccessSession(token, request = null) {
  const check = await validateAccessSessionToken(token);
  if (!check.valid) {
    return check;
  }
  const now = new Date();
  const updateSet = { lastHeartbeatAt: now };
  if (request) {
    const idInfo = await resolveVisitorIdentityFromRequest(request);
    if (idInfo.listenerPublicId) updateSet.listenerPublicId = idInfo.listenerPublicId;
    if (idInfo.listenerName) updateSet.listenerName = idInfo.listenerName;
  }
  // Explicitly only update lastHeartbeatAt (and visitor identity metadata) — NEVER extend expiresAt
  await MusicAccessSession.updateOne(
    { _id: check.session._id, status: "active" },
    { $set: updateSet }
  );
  check.session.lastHeartbeatAt = now;
  if (updateSet.listenerPublicId) check.session.listenerPublicId = updateSet.listenerPublicId;
  if (updateSet.listenerName) check.session.listenerName = updateSet.listenerName;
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
    const idInfo = await resolveVisitorIdentityFromRequest(request);

    const created = await MusicAccessSession.create({
      sessionId,
      tokenHash: sha256Hex(secret),
      browserInstanceId: cleanBrowserId,
      ipHash: getHashedRequestIp(request),
      userAgentSummary: summarizeUserAgent(request.get("user-agent")),
      listenerPublicId: idInfo.listenerPublicId,
      listenerName: idInfo.listenerName,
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

export async function extendAccessSession(sessionId, additionalMinutes = 15) {
  const cleanId = String(sessionId || "").trim();
  const mins = Number(additionalMinutes);
  if (!cleanId) return null;
  if (!Number.isInteger(mins) || mins < 1 || mins > 1440) {
    throw Object.assign(new Error("Extension minutes must be an integer between 1 and 1440."), { status: 400 });
  }
  const now = new Date();
  const doc = await MusicAccessSession.findOne({
    sessionId: cleanId,
    status: "active",
    expiresAt: { $gt: now },
  });
  if (!doc) return null;

  doc.expiresAt = new Date(doc.expiresAt.getTime() + mins * 60 * 1000);
  await doc.save();
  return formatAccessSession(doc, now.getTime());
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
