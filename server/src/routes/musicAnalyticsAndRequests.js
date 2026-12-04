import express from "express";
import Song from "../models/Song.js";
import PlaySession from "../models/PlaySession.js";
import SongListener from "../models/SongListener.js";
import SongRequest from "../models/SongRequest.js";
import ListenerProfile from "../models/ListenerProfile.js";
import { DailyMusicStat, SongDailyStat } from "../models/MusicDailyStat.js";
import { requireListener, resolveListener } from "../middleware/listenerAuth.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import {
  escapeRegex,
  getHashedRequestIp,
  getUtcDateKey,
  hashWithPepper,
  isBotUserAgent,
  isValidObjectId,
} from "../utils/security.js";

const router = express.Router();

const sessionStartLimiter = createRateLimiter({
  prefix: "play_start",
  windowMs: 60 * 1000,
  max: 30,
  message: "Too many play session starts. Slow down.",
});

const heartbeatLimiter = createRateLimiter({
  prefix: "play_hb",
  windowMs: 60 * 1000,
  max: 90,
  message: "Heartbeat frequency exceeded.",
});

const requestSubmitLimiter = createRateLimiter({
  prefix: "song_req_post",
  windowMs: 60 * 60 * 1000,
  max: 5,
  persistent: true,
  message: "You have reached the hourly limit for song requests (5 per hour). Please try again later.",
});

const requestUpvoteLimiter = createRateLimiter({
  prefix: "song_req_vote",
  windowMs: 60 * 1000,
  max: 20,
  message: "Too many request upvotes. Please slow down.",
});

/**
 * Helper: Push track to ListenerProfile recentHistory cleanly (no duplicates, max 40)
 */
async function pushRecentHistory(profile, songId) {
  if (!profile || !songId) return;
  try {
    const filtered = (profile.recentHistory || []).filter(
      (entry) => String(entry.song) !== String(songId)
    );
    filtered.unshift({ song: songId, playedAt: new Date() });
    await ListenerProfile.updateOne(
      { _id: profile._id },
      { $set: { recentHistory: filtered.slice(0, 40) } }
    );
  } catch (_e) {}
}

/**
 * POST /api/music/analytics/session/start
 * Starts a validated, idempotent listening session (deduplicates refreshes & skips bots)
 */
router.post(
  "/analytics/session/start",
  sessionStartLimiter,
  resolveListener,
  async (request, response, next) => {
    try {
      const ua = request.get("user-agent") || "";
      if (isBotUserAgent(ua)) {
        return response.json({ ignored: true, reason: "bot_filtered" });
      }

      const { songId, clientSessionKey, playbackRate = 1.0 } = request.body || {};
      if (!isValidObjectId(songId)) {
        return response.status(400).json({ message: "Valid songId is required." });
      }
      if (!clientSessionKey || typeof clientSessionKey !== "string" || clientSessionKey.length > 100) {
        return response.status(400).json({ message: "Valid clientSessionKey is required." });
      }

      const cleanKey = clientSessionKey.trim();
      const song = await Song.findById(songId).lean();
      if (!song || song.visibility !== "public") {
        return response.status(404).json({ message: "Song not found." });
      }

      // Idempotency check: same clientSessionKey already started
      const existingByKey = await PlaySession.findOne({ clientSessionKey: cleanKey }).lean();
      if (existingByKey) {
        return response.json({
          sessionId: existingByKey._id,
          clientSessionKey: existingByKey.clientSessionKey,
          deduplicated: true,
          isQualified: existingByKey.isQualified,
          isFullPlay: existingByKey.isFullPlay,
        });
      }

      const ipHash = getHashedRequestIp(request);
      const listenerKey = request.listener
        ? `lid:${request.listener.publicId}`
        : `anon:${hashWithPepper(`${ipHash}:${ua.slice(0, 120)}`, "anon_listener")}`;

      // Deduplicate rapid page refreshes / quick restarts on same track within 20s (< 5s listened)
      const twentySecondsAgo = new Date(Date.now() - 20 * 1000);
      const recentSession = await PlaySession.findOne({
        listenerKey,
        songId: song._id,
        startedAt: { $gte: twentySecondsAgo },
        accumulatedSeconds: { $lt: 5 },
      }).sort({ startedAt: -1 });

      if (recentSession) {
        recentSession.lastHeartbeatAt = new Date();
        await recentSession.save();
        if (request.listener) {
          pushRecentHistory(request.listener, song._id);
        }
        return response.json({
          sessionId: recentSession._id,
          clientSessionKey: recentSession.clientSessionKey,
          deduplicated: true,
          isQualified: recentSession.isQualified,
          isFullPlay: recentSession.isFullPlay,
        });
      }

      const now = new Date();
      const dateKey = getUtcDateKey(now);

      const session = await PlaySession.create({
        clientSessionKey: cleanKey,
        songId: song._id,
        listenerId: request.listener ? request.listener._id : null,
        listenerKey,
        ipHash,
        startedAt: now,
        lastHeartbeatAt: now,
        lastSeq: 0,
        accumulatedSeconds: 0,
        songDuration: Number(song.duration || 0),
        playbackRate: Math.max(0.5, Math.min(2.5, Number(playbackRate) || 1.0)),
        isQualified: false,
        isFullPlay: false,
        status: "started",
      });

      // Unique listener check for this song
      const listenerUpsert = await SongListener.updateOne(
        { songId: song._id, listenerKey },
        {
          $setOnInsert: { songId: song._id, listenerKey, firstListenedAt: now },
          $set: { lastListenedAt: now },
        },
        { upsert: true }
      );
      const isNewSongListener = listenerUpsert.upsertedCount > 0;

      await Promise.all([
        Song.updateOne(
          { _id: song._id },
          {
            $inc: {
              playCount: 1,
              partialPlayCount: 1,
              uniqueListenerCount: isNewSongListener ? 1 : 0,
            },
          }
        ),
        DailyMusicStat.updateOne(
          { date: dateKey },
          {
            $inc: {
              playEvents: 1,
              uniqueListeners: isNewSongListener ? 1 : 0,
            },
          },
          { upsert: true }
        ),
        SongDailyStat.updateOne(
          { songId: song._id, date: dateKey },
          { $inc: { playEvents: 1 } },
          { upsert: true }
        ),
        request.listener ? pushRecentHistory(request.listener, song._id) : Promise.resolve(),
      ]);

      return response.status(201).json({
        sessionId: session._id,
        clientSessionKey: session.clientSessionKey,
        deduplicated: false,
        isQualified: false,
        isFullPlay: false,
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/analytics/session/heartbeat
 * Validates elapsed listening duration against wall-clock time before awarding Qualified/Full play
 */
router.post(
  "/analytics/session/heartbeat",
  heartbeatLimiter,
  async (request, response, next) => {
    try {
      const ua = request.get("user-agent") || "";
      if (isBotUserAgent(ua)) {
        return response.json({ ignored: true });
      }

      const {
        clientSessionKey,
        deltaSeconds = 0,
        playbackRate = 1.0,
        seq = 1,
      } = request.body || {};

      if (!clientSessionKey || typeof clientSessionKey !== "string") {
        return response.status(400).json({ message: "clientSessionKey is required." });
      }

      const session = await PlaySession.findOne({
        clientSessionKey: clientSessionKey.trim(),
      });
      if (!session) {
        return response.status(404).json({ message: "Session not found." });
      }

      const seqNum = parseInt(seq, 10) || 0;
      if (seqNum <= session.lastSeq) {
        // Idempotently ignore duplicate or out-of-order heartbeat
        return response.json({
          deduplicated: true,
          accumulatedSeconds: session.accumulatedSeconds,
          isQualified: session.isQualified,
          isFullPlay: session.isFullPlay,
        });
      }

      const now = new Date();
      const wallElapsedSec = Math.max(
        0.2,
        (now.getTime() - new Date(session.lastHeartbeatAt).getTime()) / 1000
      );
      const safeRate = Math.max(0.5, Math.min(2.5, Number(playbackRate) || 1.0));
      // Strict upper bound based on real wall time * speed + small network jitter allowance
      const maxAllowedDelta = Math.min(45, wallElapsedSec * safeRate + 2.5);
      const validDelta = Math.round(
        Math.min(maxAllowedDelta, Math.max(0, Number(deltaSeconds) || 0)) * 100
      ) / 100;

      session.lastHeartbeatAt = now;
      session.lastSeq = seqNum;
      session.playbackRate = safeRate;
      session.accumulatedSeconds = Math.round((session.accumulatedSeconds + validDelta) * 100) / 100;

      const duration = Number(session.songDuration || 0);
      const qualifiedThreshold =
        duration > 0 ? Math.min(30, Math.max(5, duration * 0.4)) : 15;
      const fullThreshold = duration > 0 ? Math.max(10, duration * 0.85) : 45;

      let newlyQualified = false;
      let newlyFull = false;

      if (!session.isQualified && session.accumulatedSeconds >= qualifiedThreshold) {
        session.isQualified = true;
        session.status = "qualified";
        newlyQualified = true;
      }

      if (!session.isFullPlay && session.accumulatedSeconds >= fullThreshold) {
        session.isFullPlay = true;
        session.status = "full";
        newlyFull = true;
      }

      await session.save();

      const dateKey = getUtcDateKey(now);
      const songInc = {
        totalListenSeconds: validDelta,
        qualifiedPlayCount: newlyQualified ? 1 : 0,
        fullPlayCount: newlyFull ? 1 : 0,
        partialPlayCount: newlyFull ? -1 : 0, // Transitioned from partial to full!
      };

      await Promise.all([
        Song.updateOne({ _id: session.songId }, { $inc: songInc }),
        SongListener.updateOne(
          { songId: session.songId, listenerKey: session.listenerKey },
          { $inc: { totalSeconds: validDelta }, $set: { lastListenedAt: now } }
        ),
        DailyMusicStat.updateOne(
          { date: dateKey },
          {
            $inc: {
              listenSeconds: validDelta,
              qualifiedPlays: newlyQualified ? 1 : 0,
              fullPlays: newlyFull ? 1 : 0,
            },
          },
          { upsert: true }
        ),
        SongDailyStat.updateOne(
          { songId: session.songId, date: dateKey },
          {
            $inc: {
              listenSeconds: validDelta,
              qualifiedPlays: newlyQualified ? 1 : 0,
              fullPlays: newlyFull ? 1 : 0,
            },
          },
          { upsert: true }
        ),
      ]);

      return response.json({
        accumulatedSeconds: session.accumulatedSeconds,
        isQualified: session.isQualified,
        isFullPlay: session.isFullPlay,
        newlyQualified,
        newlyFull,
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * Legacy POST /api/music/songs/:id/play (protected by IP deduplication + bot check)
 */
router.post(
  ["/songs/:id/play", "/play/:id"],
  sessionStartLimiter,
  async (request, response, next) => {
    try {
      if (isBotUserAgent(request.get("user-agent") || "")) {
        return response.json({ success: true, ignored: true });
      }
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Song not found." });
      }
      const song = await Song.findById(request.params.id).select("playCount visibility").lean();
      if (!song || song.visibility !== "public") {
        return response.status(404).json({ message: "Song not found." });
      }
      return response.json({ success: true, playCount: song.playCount });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * GET /api/music/stats/highlights
 * Aggregate public highlights without exposing visitor PII
 */
router.get("/stats/highlights", async (_request, response, next) => {
  try {
    const [totalsAgg, topPlayed, topLiked] = await Promise.all([
      Song.aggregate([
        { $match: { visibility: "public" } },
        {
          $group: {
            _id: null,
            totalSongs: { $sum: 1 },
            totalPlays: { $sum: "$playCount" },
            totalQualifiedPlays: { $sum: { $ifNull: ["$qualifiedPlayCount", 0] } },
            totalLikes: { $sum: { $ifNull: ["$likeCount", 0] } },
            totalDuration: { $sum: "$duration" },
          },
        },
      ]),
      Song.find({ visibility: "public" })
        .sort({ playCount: -1, likeCount: -1 })
        .limit(5)
        .select("_id title artist playCount likeCount duration coverArtKey")
        .lean(),
      Song.find({ visibility: "public" })
        .sort({ likeCount: -1, playCount: -1 })
        .limit(5)
        .select("_id title artist playCount likeCount duration coverArtKey")
        .lean(),
    ]);

    const t = totalsAgg[0] || {
      totalSongs: 0,
      totalPlays: 0,
      totalQualifiedPlays: 0,
      totalLikes: 0,
      totalDuration: 0,
    };

    return response.json({
      totals: {
        totalSongs: t.totalSongs,
        totalPlays: t.totalPlays,
        totalQualifiedPlays: t.totalQualifiedPlays,
        totalLikes: t.totalLikes,
        totalDuration: Math.round(t.totalDuration || 0),
      },
      topPlayed,
      topLiked,
    });
  } catch (error) {
    return next(error);
  }
});

// ===========================================================================
// SONG REQUESTS FEATURE (PUBLIC SUBMISSION + PUBLIC BOARD)
// ===========================================================================

/**
 * POST /api/music/requests
 * Visitors request new songs with validation, honeypot spam guard, duplicate check & rate limit
 */
router.post(
  "/requests",
  requestSubmitLimiter,
  resolveListener,
  async (request, response, next) => {
    try {
      const {
        songName,
        artistName,
        albumName = "",
        message = "",
        website = "", // Honeypot trap field
      } = request.body || {};

      // Spam trap: automated bots fill hidden `website` input
      if (website && String(website).trim().length > 0) {
        return response.status(201).json({
          message: "Thank you! Your request has been received.",
          request: {
            songName: String(songName || "").slice(0, 80),
            artistName: String(artistName || "").slice(0, 80),
            status: "pending",
          },
        });
      }

      if (!songName || typeof songName !== "string" || songName.trim().length < 2) {
        return response.status(400).json({ message: "Please provide a valid song name (min 2 chars)." });
      }
      if (!artistName || typeof artistName !== "string" || artistName.trim().length < 2) {
        return response.status(400).json({ message: "Please provide a valid artist name (min 2 chars)." });
      }

      const cleanSong = songName.trim().slice(0, 200);
      const cleanArtist = artistName.trim().slice(0, 200);
      const cleanAlbum = String(albumName || "").trim().slice(0, 200);
      const cleanMsg = String(message || "").trim().slice(0, 1000);
      const normalizedKey = `${cleanSong.toLowerCase().replace(/\s+/g, " ")}::${cleanArtist
        .toLowerCase()
        .replace(/\s+/g, " ")}`;

      // Check if song already exists in public library
      const existingSong = await Song.findOne({
        visibility: "public",
        title: new RegExp(`^${escapeRegex(cleanSong)}$`, "i"),
        artist: new RegExp(escapeRegex(cleanArtist), "i"),
      })
        .select("_id title artist")
        .lean();

      if (existingSong) {
        return response.status(409).json({
          duplicateType: "already_in_library",
          existingSongId: existingSong._id,
          message: `"${existingSong.title}" is already available in the music library!`,
        });
      }

      // Check open duplicate request
      const existingRequest = await SongRequest.findOne({
        normalizedKey,
        status: { $in: ["pending", "reviewing", "accepted"] },
      }).lean();

      if (existingRequest) {
        return response.status(409).json({
          duplicateType: "already_requested",
          existingRequestId: existingRequest._id,
          status: existingRequest.status,
          upvoteCount: existingRequest.upvoteCount || 1,
          message: `"${cleanSong}" has already been requested (Status: ${existingRequest.status}). You can upvote it on the request board!`,
        });
      }

      const created = await SongRequest.create({
        songName: cleanSong,
        artistName: cleanArtist,
        albumName: cleanAlbum,
        message: cleanMsg,
        normalizedKey,
        requesterId: request.listener ? request.listener._id : null,
        requesterIpHash: getHashedRequestIp(request),
        status: "pending",
        upvoteCount: 1,
        upvoterIds: request.listener ? [request.listener._id] : [],
      });

      // Return ONLY safe public fields (never adminNotes or requesterIpHash)
      return response.status(201).json({
        message: "Song request submitted! Thank you for the suggestion.",
        request: {
          _id: created._id,
          songName: created.songName,
          artistName: created.artistName,
          albumName: created.albumName,
          status: created.status,
          upvoteCount: created.upvoteCount,
          createdAt: created.createdAt,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * GET /api/music/requests
 * Public request board (never leaks adminNotes, requesterIpHash, or visitor identities)
 */
router.get("/requests", resolveListener, async (request, response, next) => {
  try {
    const { status = "all", sort = "newest", page = 1, limit = 30 } = request.query;
    const query = {};
    if (["pending", "reviewing", "accepted", "rejected", "added"].includes(status)) {
      query.status = status;
    }

    const sortObj =
      sort === "top"
        ? { upvoteCount: -1, createdAt: -1 }
        : { createdAt: -1 };

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit, 10) || 30));

    const [items, total] = await Promise.all([
      SongRequest.find(query)
        .select("-adminNotes -requesterIpHash -requesterId")
        .sort(sortObj)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      SongRequest.countDocuments(query),
    ]);

    const listenerIdStr = request.listener ? String(request.listener._id) : null;
    const safeItems = items.map((r) => ({
      _id: r._id,
      songName: r.songName,
      artistName: r.artistName,
      albumName: r.albumName,
      status: r.status,
      upvoteCount: r.upvoteCount || 1,
      linkedSongId: r.linkedSongId || null,
      hasUpvoted: Boolean(
        listenerIdStr &&
          Array.isArray(r.upvoterIds) &&
          r.upvoterIds.some((id) => String(id) === listenerIdStr)
      ),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    }));

    return response.json({
      requests: safeItems,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/requests/:id/upvote
 * Idempotent upvote for existing public song requests
 */
router.post(
  "/requests/:id/upvote",
  requestUpvoteLimiter,
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Request not found." });
      }

      const updated = await SongRequest.findOneAndUpdate(
        {
          _id: request.params.id,
          upvoterIds: { $ne: request.listener._id },
        },
        {
          $addToSet: { upvoterIds: request.listener._id },
          $inc: { upvoteCount: 1 },
        },
        { new: true }
      ).select("upvoteCount");

      if (!updated) {
        const existing = await SongRequest.findById(request.params.id).select("upvoteCount").lean();
        if (!existing) return response.status(404).json({ message: "Request not found." });
        return response.json({
          upvoteCount: existing.upvoteCount,
          hasUpvoted: true,
          alreadyUpvoted: true,
        });
      }

      return response.json({
        upvoteCount: updated.upvoteCount,
        hasUpvoted: true,
        alreadyUpvoted: false,
      });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
