import express from "express";
import Song from "../models/Song.js";
import SongLike from "../models/SongLike.js";
import MusicFolder from "../models/MusicFolder.js";
import Playlist from "../models/Playlist.js";
import { DailyMusicStat, SongDailyStat } from "../models/MusicDailyStat.js";
import {
  attachListenerCookie,
  createListenerSessionProfile,
  extractListenerToken,
  requireListener,
  verifyListenerToken,
} from "../middleware/listenerAuth.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { extractMusicAccessToken } from "../middleware/musicAccessAuth.js";
import { syncListenerNameOnAccessSessions } from "../services/musicAccessService.js";
import { getUtcDateKey, isValidObjectId } from "../utils/security.js";

const router = express.Router();

const sessionCreationLimiter = createRateLimiter({
  prefix: "lid_sess",
  windowMs: 60 * 60 * 1000,
  max: 30,
  persistent: true,
  message: "Too many identity session initializations from this IP.",
});

const restoreLimiter = createRateLimiter({
  prefix: "lid_restore",
  windowMs: 15 * 60 * 1000,
  max: 10,
  persistent: true,
  message: "Too many sync key attempts. Please try again later.",
});

/**
 * Helper: safely recompute and store accurate unique like count on Song
 */
async function syncSongLikeCount(songId) {
  const count = await SongLike.countDocuments({ songId });
  await Song.updateOne({ _id: songId }, { $set: { likeCount: count } });
  return count;
}

/**
 * POST /api/music/identity/session
 * Returns active listener session or issues a new cryptographic identity
 */
router.post("/identity/session", sessionCreationLimiter, async (request, response, next) => {
  try {
    const existingToken = extractListenerToken(request);
    if (existingToken) {
      const existingProfile = await verifyListenerToken(existingToken);
      if (existingProfile) {
        attachListenerCookie(request, response, existingToken);
        return response.json({
          listenerToken: existingToken,
          listener: {
            publicId: existingProfile.publicId,
            displayName: existingProfile.displayName,
            preferences: existingProfile.preferences,
            queueState: existingProfile.queueState,
          },
          isNew: false,
        });
      }
    }

    const displayName = request.body?.displayName || "Music Listener";
    const { profile, token } = await createListenerSessionProfile(displayName);
    attachListenerCookie(request, response, token);

    return response.status(201).json({
      listenerToken: token,
      listener: {
        publicId: profile.publicId,
        displayName: profile.displayName,
        preferences: profile.preferences,
        queueState: profile.queueState,
      },
      isNew: true,
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/identity/restore
 * Allows a user to link/restore their existing identity using their Sync Key (<publicId>.<secret>)
 */
router.post("/identity/restore", restoreLimiter, async (request, response, next) => {
  try {
    const { syncKey } = request.body || {};
    if (!syncKey || typeof syncKey !== "string") {
      return response.status(400).json({ message: "Sync key is required." });
    }

    const profile = await verifyListenerToken(syncKey.trim());
    if (!profile) {
      return response.status(401).json({ message: "Invalid or unrecognized sync key." });
    }

    attachListenerCookie(request, response, syncKey.trim());
    return response.json({
      message: "Library identity restored across session!",
      listenerToken: syncKey.trim(),
      listener: {
        publicId: profile.publicId,
        displayName: profile.displayName,
        preferences: profile.preferences,
        queueState: profile.queueState,
      },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/music/identity/me
 * Returns complete authenticated listener state (favorites IDs, populated recents, folder/playlist counts, prefs, synced queue)
 */
router.get(
  "/identity/me",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const profile = request.listener;

      const [likes, foldersCount, playlistsCount, populatedProfile] = await Promise.all([
        SongLike.find({ listenerId: profile._id }).sort({ createdAt: -1 }).lean(),
        MusicFolder.countDocuments({ ownerId: profile._id }),
        Playlist.countDocuments({ ownerId: profile._id, ownerType: "visitor" }),
        profile.populate([
          {
            path: "recentHistory.song",
            match: { visibility: "public" },
          },
          {
            path: "queueState.songIds",
            match: { visibility: "public" },
          },
        ]),
      ]);

      const recentSongs = (populatedProfile.recentHistory || [])
        .filter((entry) => entry.song)
        .map((entry) => ({
          ...entry.song.toObject(),
          playedAt: entry.playedAt,
        }));

      const syncedQueueSongs = (populatedProfile.queueState?.songIds || []).map((s) =>
        s.toObject ? s.toObject() : s
      );

      return response.json({
        listenerToken: request.listenerToken,
        listener: {
          publicId: profile.publicId,
          displayName: profile.displayName,
          preferences: profile.preferences,
          foldersCount,
          playlistsCount,
        },
        likedSongIds: likes.map((l) => String(l.songId)),
        recents: recentSongs,
        queueState: {
          songs: syncedQueueSongs,
          currentIndex: profile.queueState?.currentIndex ?? -1,
          currentTime: profile.queueState?.currentTime ?? 0,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * PATCH /api/music/identity/preferences
 * Persist listener playback & display preferences cleanly
 */
router.patch(
  "/identity/preferences",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const profile = request.listener;
      const body = request.body || {};

      if (typeof body.displayName === "string" && body.displayName.trim()) {
        profile.displayName = body.displayName.trim().slice(0, 80);
      }

      const prefs = profile.preferences || {};
      if (body.volume !== undefined && !Number.isNaN(Number(body.volume))) {
        prefs.volume = Math.max(0, Math.min(1, Number(body.volume)));
      }
      if (typeof body.isMuted === "boolean") {
        prefs.isMuted = body.isMuted;
      }
      if (body.playbackRate !== undefined && !Number.isNaN(Number(body.playbackRate))) {
        prefs.playbackRate = Math.max(0.5, Math.min(2.5, Number(body.playbackRate)));
      }
      if (["off", "all", "one"].includes(body.repeatMode)) {
        prefs.repeatMode = body.repeatMode;
      }
      if (typeof body.isShuffle === "boolean") {
        prefs.isShuffle = body.isShuffle;
      }
      if (typeof body.defaultSort === "string") {
        prefs.defaultSort = body.defaultSort.trim().slice(0, 40);
      }
      if (["light", "dark", "system"].includes(body.theme)) {
        prefs.theme = body.theme;
      }

      profile.preferences = prefs;
      await profile.save();

      if (typeof body.displayName === "string" && body.displayName.trim()) {
        syncListenerNameOnAccessSessions({
          token: extractMusicAccessToken(request),
          listenerPublicId: profile.publicId,
          displayName: profile.displayName,
        }).catch(() => {});
      }

      return response.json({
        listener: {
          publicId: profile.publicId,
          displayName: profile.displayName,
          preferences: profile.preferences,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * PUT /api/music/identity/queue
 * Persists listener queue & current playback index/time on the server
 */
router.put(
  "/identity/queue",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const { songIds = [], currentIndex = -1, currentTime = 0 } = request.body || {};
      const validIds = Array.isArray(songIds)
        ? songIds.map(String).filter((id) => isValidObjectId(id)).slice(0, 100)
        : [];

      request.listener.queueState = {
        songIds: validIds,
        currentIndex: Math.max(-1, parseInt(currentIndex, 10) || 0),
        currentTime: Math.max(0, Number(currentTime) || 0),
        updatedAt: new Date(),
      };
      await request.listener.save();

      return response.json({ success: true });
    } catch (error) {
      return next(error);
    }
  }
);

// ===========================================================================
// PERSISTENT FAVORITES & UNIQUE SONG LIKE COUNTS
// ===========================================================================

/**
 * GET /api/music/favorites
 */
router.get(
  "/favorites",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const likes = await SongLike.find({ listenerId: request.listener._id })
        .sort({ createdAt: -1 })
        .populate({
          path: "songId",
          match: { visibility: "public" },
        })
        .lean();

      const songs = likes
        .filter((l) => l.songId)
        .map((l) => ({
          ...l.songId,
          allowDownload: l.songId.allowDownload !== false,
          likeCount: Number(l.songId.likeCount || 0),
          isLiked: true,
          likedAt: l.createdAt,
        }));

      return response.json({
        songs,
        likedSongIds: songs.map((s) => String(s._id)),
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/favorites/:songId
 * Like a song idempotently (enforces 1 like per unique identity)
 */
router.post(
  "/favorites/:songId",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const { songId } = request.params;
      if (!isValidObjectId(songId)) {
        return response.status(404).json({ message: "Song not found." });
      }

      const song = await Song.findById(songId).lean();
      if (!song || song.visibility !== "public") {
        return response.status(404).json({ message: "Song not found." });
      }

      const upsertRes = await SongLike.updateOne(
        { songId: song._id, listenerId: request.listener._id },
        { $setOnInsert: { songId: song._id, listenerId: request.listener._id } },
        { upsert: true }
      );

      if (upsertRes.upsertedCount > 0) {
        const dateKey = getUtcDateKey();
        await Promise.all([
          DailyMusicStat.updateOne({ date: dateKey }, { $inc: { likes: 1 } }, { upsert: true }),
          SongDailyStat.updateOne(
            { songId: song._id, date: dateKey },
            { $inc: { likes: 1 } },
            { upsert: true }
          ),
        ]);
      }

      const likeCount = await syncSongLikeCount(song._id);
      return response.json({
        songId: String(song._id),
        isLiked: true,
        likeCount,
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * DELETE /api/music/favorites/:songId
 * Unlike a song cleanly
 */
router.delete(
  "/favorites/:songId",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const { songId } = request.params;
      if (!isValidObjectId(songId)) {
        return response.status(404).json({ message: "Song not found." });
      }

      await SongLike.deleteOne({
        songId,
        listenerId: request.listener._id,
      });

      const likeCount = await syncSongLikeCount(songId);
      return response.json({
        songId: String(songId),
        isLiked: false,
        likeCount,
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/favorites/bulk
 * Bulk add/remove favorites from selection mode
 */
router.post(
  "/favorites/bulk",
  requireListener({ autoCreate: true }),
  async (request, response, next) => {
    try {
      const { songIds = [], action = "add" } = request.body || {};
      const validIds = Array.from(
        new Set((Array.isArray(songIds) ? songIds : []).map(String).filter(isValidObjectId))
      ).slice(0, 100);

      if (validIds.length === 0) {
        return response.status(400).json({ message: "Provide at least one valid song ID." });
      }

      if (action === "remove") {
        await SongLike.deleteMany({
          songId: { $in: validIds },
          listenerId: request.listener._id,
        });
      } else {
        const publicSongs = await Song.find({
          _id: { $in: validIds },
          visibility: "public",
        })
          .select("_id")
          .lean();

        const ops = publicSongs.map((s) => ({
          updateOne: {
            filter: { songId: s._id, listenerId: request.listener._id },
            update: { $setOnInsert: { songId: s._id, listenerId: request.listener._id } },
            upsert: true,
          },
        }));

        if (ops.length > 0) {
          const bulkRes = await SongLike.bulkWrite(ops, { ordered: false });
          const newCount = bulkRes.upsertedCount || 0;
          if (newCount > 0) {
            const dateKey = getUtcDateKey();
            await DailyMusicStat.updateOne(
              { date: dateKey },
              { $inc: { likes: newCount } },
              { upsert: true }
            );
          }
        }
      }

      const updatedCounts = {};
      await Promise.all(
        validIds.map(async (id) => {
          updatedCounts[id] = await syncSongLikeCount(id);
        })
      );

      return response.json({
        success: true,
        action,
        updatedCounts,
      });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
