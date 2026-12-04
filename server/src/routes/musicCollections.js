import express from "express";
import Song from "../models/Song.js";
import MusicFolder from "../models/MusicFolder.js";
import Playlist from "../models/Playlist.js";
import { DailyMusicStat, SongDailyStat } from "../models/MusicDailyStat.js";
import { requireListener, resolveListener } from "../middleware/listenerAuth.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import {
  generateShareId,
  getUtcDateKey,
  isValidObjectId,
} from "../utils/security.js";

const router = express.Router();

const writeCollectionLimiter = createRateLimiter({
  prefix: "coll_write",
  windowMs: 60 * 60 * 1000,
  max: 60,
  persistent: true,
  message: "Collection modification rate limit reached. Please try again shortly.",
});

function isAdminRequest(request) {
  const authHeader = request.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : request.get("x-admin-token") || "";
  return Boolean(token && process.env.ADMIN_TOKEN && token === process.env.ADMIN_TOKEN);
}

async function computePublicSongStats(rawIds) {
  const validIds = (Array.isArray(rawIds) ? rawIds : [])
    .map(String)
    .filter((id) => isValidObjectId(id));

  if (validIds.length === 0) {
    return { orderedIds: [], songCount: 0, totalDuration: 0 };
  }

  const publicSongs = await Song.find({
    _id: { $in: validIds },
    visibility: "public",
  })
    .select("_id duration")
    .lean();

  const durationMap = new Map(publicSongs.map((s) => [String(s._id), Number(s.duration || 0)]));
  const seen = new Set();
  const orderedIds = [];
  let totalDuration = 0;

  for (const id of validIds) {
    if (durationMap.has(id) && !seen.has(id)) {
      seen.add(id);
      orderedIds.push(id);
      totalDuration += durationMap.get(id);
    }
  }

  return {
    orderedIds,
    songCount: orderedIds.length,
    totalDuration: Math.round(totalDuration * 100) / 100,
  };
}

async function recordCollectionAdds(songIds, type) {
  if (!Array.isArray(songIds) || songIds.length === 0) return;
  const dateKey = getUtcDateKey();
  const songField = type === "folder" ? "folderAddCount" : "playlistAddCount";
  const dailyField = type === "folder" ? "folderAdditions" : "playlistAdditions";

  try {
    await Promise.all([
      Song.updateMany({ _id: { $in: songIds } }, { $inc: { [songField]: 1 } }),
      DailyMusicStat.updateOne(
        { date: dateKey },
        { $inc: { [dailyField]: songIds.length } },
        { upsert: true }
      ),
      ...songIds.map((sid) =>
        SongDailyStat.updateOne(
          { songId: sid, date: dateKey },
          { $inc: { [dailyField]: 1 } },
          { upsert: true }
        )
      ),
    ]);
  } catch (_e) {}
}

function buildIdentifierQuery(identifier) {
  const clean = String(identifier || "").trim();
  if (isValidObjectId(clean)) {
    return { $or: [{ shareId: clean }, { _id: clean }] };
  }
  return { shareId: clean };
}

function canReadCollection(doc, request) {
  if (!doc) return false;
  if (doc.visibility === "public" || doc.visibility === "unlisted") return true;
  if (isAdminRequest(request)) return true;
  if (request.listener && doc.ownerId && String(doc.ownerId) === String(request.listener._id)) {
    return true;
  }
  return false;
}

function canWriteFolder(folder, request) {
  if (!folder) return false;
  if (isAdminRequest(request)) return true;
  return Boolean(
    request.listener &&
      folder.ownerId &&
      String(folder.ownerId) === String(request.listener._id)
  );
}

function canWritePlaylist(playlist, request) {
  if (!playlist) return false;
  if (isAdminRequest(request)) return true;
  if (playlist.ownerType !== "visitor") return false;
  return Boolean(
    request.listener &&
      playlist.ownerId &&
      String(playlist.ownerId) === String(request.listener._id)
  );
}

// ===========================================================================
// PERSONALIZED PUBLIC / PRIVATE FOLDERS
// ===========================================================================

/**
 * GET /api/music/folders
 * scope=mine returns visitor's own folders; default returns public folders (+ mine marked with isOwner)
 */
router.get("/folders", resolveListener, async (request, response, next) => {
  try {
    const scope = request.query.scope || "all";
    let query = { visibility: "public" };

    if (scope === "mine") {
      if (!request.listener) {
        return response.json({ folders: [] });
      }
      query = { ownerId: request.listener._id };
    } else if (request.listener && scope !== "public") {
      query = {
        $or: [{ visibility: "public" }, { ownerId: request.listener._id }],
      };
    }

    const folders = await MusicFolder.find(query)
      .populate({
        path: "songs",
        match: { visibility: "public" },
      })
      .sort({ updatedAt: -1 })
      .limit(100)
      .lean();

    const listenerIdStr = request.listener ? String(request.listener._id) : null;

    const result = folders.map((f) => {
      const songs = Array.isArray(f.songs) ? f.songs.filter(Boolean) : [];
      const totalDuration = songs.reduce((acc, s) => acc + Number(s.duration || 0), 0);
      const isOwner = Boolean(listenerIdStr && String(f.ownerId) === listenerIdStr);

      return {
        _id: f._id,
        shareId: f.shareId,
        name: f.name,
        description: f.description,
        coverArtUrl: f.coverArtUrl || "",
        visibility: f.visibility,
        ownerName: f.ownerName || "Listener",
        songCount: songs.length,
        totalDuration: Math.round(totalDuration * 100) / 100,
        playCount: Number(f.playCount || 0),
        songs,
        isOwner,
        shareUrl: `/music/folder/${f.shareId}`,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt,
      };
    });

    return response.json({ folders: result });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/music/folders/:identifier
 * Fetches single folder by unguessable shareId (or _id) with ownership & visibility check
 */
router.get("/folders/:identifier", resolveListener, async (request, response, next) => {
  try {
    const folder = await MusicFolder.findOne(buildIdentifierQuery(request.params.identifier))
      .populate({
        path: "songs",
        match: { visibility: "public" },
      })
      .lean();

    if (!folder || !canReadCollection(folder, request)) {
      return response.status(404).json({ message: "Folder not found or is private." });
    }

    const songs = Array.isArray(folder.songs) ? folder.songs.filter(Boolean) : [];
    const totalDuration = songs.reduce((acc, s) => acc + Number(s.duration || 0), 0);
    const isOwner = Boolean(
      request.listener && folder.ownerId && String(folder.ownerId) === String(request.listener._id)
    );

    return response.json({
      folder: {
        _id: folder._id,
        shareId: folder.shareId,
        name: folder.name,
        description: folder.description,
        coverArtUrl: folder.coverArtUrl || "",
        visibility: folder.visibility,
        ownerName: folder.ownerName || "Listener",
        songCount: songs.length,
        totalDuration: Math.round(totalDuration * 100) / 100,
        playCount: Number(folder.playCount || 0),
        songs,
        isOwner,
        shareUrl: `/music/folder/${folder.shareId}`,
        createdAt: folder.createdAt,
        updatedAt: folder.updatedAt,
      },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/folders
 * Create new personalized folder tied securely to verified ListenerProfile
 */
router.post(
  "/folders",
  requireListener({ autoCreate: true }),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const {
        name,
        description = "",
        coverArtUrl = "",
        visibility = "public",
        songIds = [],
        ownerName,
      } = request.body || {};

      if (!name || typeof name !== "string" || !name.trim()) {
        return response.status(400).json({ message: "Folder name is required." });
      }

      const validVis = ["public", "unlisted", "private"].includes(visibility)
        ? visibility
        : "public";
      const safeCover =
        typeof coverArtUrl === "string" && /^https?:\/\//i.test(coverArtUrl.trim())
          ? coverArtUrl.trim().slice(0, 500)
          : "";

      const { orderedIds, songCount, totalDuration } = await computePublicSongStats(songIds);

      const folder = await MusicFolder.create({
        shareId: generateShareId(9),
        name: name.trim().slice(0, 120),
        description: String(description || "").trim().slice(0, 1500),
        coverArtUrl: safeCover,
        songs: orderedIds,
        songCount,
        totalDuration,
        visibility: validVis,
        ownerId: request.listener._id,
        ownerName:
          String(ownerName || request.listener.displayName || "Listener")
            .trim()
            .slice(0, 80) || "Listener",
      });

      if (orderedIds.length > 0) {
        await recordCollectionAdds(orderedIds, "folder");
      }

      const populated = await MusicFolder.findById(folder._id)
        .populate({ path: "songs", match: { visibility: "public" } })
        .lean();

      return response.status(201).json({
        message: "Folder created successfully.",
        folder: {
          ...populated,
          isOwner: true,
          shareUrl: `/music/folder/${populated.shareId}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * PUT /api/music/folders/:identifier
 * Rename, edit description/visibility/cover, or replace song order (strict owner check)
 */
router.put(
  "/folders/:identifier",
  requireListener(),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const folder = await MusicFolder.findOne(buildIdentifierQuery(request.params.identifier));
      if (!folder) {
        return response.status(404).json({ message: "Folder not found." });
      }
      if (!canWriteFolder(folder, request)) {
        return response.status(403).json({ message: "You do not have permission to edit this folder." });
      }

      const { name, description, coverArtUrl, visibility, songIds } = request.body || {};

      if (name !== undefined) {
        const cleanName = String(name).trim().slice(0, 120);
        if (!cleanName) return response.status(400).json({ message: "Folder name cannot be empty." });
        folder.name = cleanName;
      }
      if (description !== undefined) {
        folder.description = String(description).trim().slice(0, 1500);
      }
      if (coverArtUrl !== undefined) {
        folder.coverArtUrl =
          typeof coverArtUrl === "string" && /^https?:\/\//i.test(coverArtUrl.trim())
            ? coverArtUrl.trim().slice(0, 500)
            : "";
      }
      if (["public", "unlisted", "private"].includes(visibility)) {
        folder.visibility = visibility;
      }

      if (Array.isArray(songIds)) {
        const prevSet = new Set(folder.songs.map(String));
        const { orderedIds, songCount, totalDuration } = await computePublicSongStats(songIds);
        folder.songs = orderedIds;
        folder.songCount = songCount;
        folder.totalDuration = totalDuration;
        const newlyAdded = orderedIds.filter((id) => !prevSet.has(id));
        if (newlyAdded.length > 0) {
          await recordCollectionAdds(newlyAdded, "folder");
        }
      }

      await folder.save();
      const populated = await MusicFolder.findById(folder._id)
        .populate({ path: "songs", match: { visibility: "public" } })
        .lean();

      return response.json({
        message: "Folder updated.",
        folder: {
          ...populated,
          isOwner: true,
          shareUrl: `/music/folder/${populated.shareId}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/folders/:identifier/songs
 * Add, remove, or reorder tracks inside a folder
 */
router.post(
  "/folders/:identifier/songs",
  requireListener(),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const folder = await MusicFolder.findOne(buildIdentifierQuery(request.params.identifier));
      if (!folder) {
        return response.status(404).json({ message: "Folder not found." });
      }
      if (!canWriteFolder(folder, request)) {
        return response.status(403).json({ message: "You do not have permission to modify this folder." });
      }

      const { action = "add", songIds = [] } = request.body || {};
      const validInputIds = (Array.isArray(songIds) ? songIds : [])
        .map(String)
        .filter(isValidObjectId);

      const currentIds = folder.songs.map(String);
      let nextIds = [...currentIds];
      let newlyAdded = [];

      if (action === "remove") {
        const removeSet = new Set(validInputIds);
        nextIds = currentIds.filter((id) => !removeSet.has(id));
      } else if (action === "reorder") {
        const validSet = new Set(currentIds);
        const reordered = [];
        const seen = new Set();
        for (const id of validInputIds) {
          if (validSet.has(id) && !seen.has(id)) {
            seen.add(id);
            reordered.push(id);
          }
        }
        // Append any existing items omitted cleanly
        for (const id of currentIds) {
          if (!seen.has(id)) reordered.push(id);
        }
        nextIds = reordered;
      } else {
        // add
        const existingSet = new Set(currentIds);
        const candidates = validInputIds.filter((id) => !existingSet.has(id));
        if (candidates.length > 0) {
          const stats = await computePublicSongStats(candidates);
          newlyAdded = stats.orderedIds;
          nextIds = [...currentIds, ...newlyAdded];
        }
      }

      const { orderedIds, songCount, totalDuration } = await computePublicSongStats(nextIds);
      folder.songs = orderedIds;
      folder.songCount = songCount;
      folder.totalDuration = totalDuration;
      await folder.save();

      if (newlyAdded.length > 0) {
        await recordCollectionAdds(newlyAdded, "folder");
      }

      const populated = await MusicFolder.findById(folder._id)
        .populate({ path: "songs", match: { visibility: "public" } })
        .lean();

      return response.json({
        message: "Folder songs updated.",
        addedCount: newlyAdded.length,
        folder: {
          ...populated,
          isOwner: true,
          shareUrl: `/music/folder/${populated.shareId}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/folders/:identifier/play
 * Track folder playback engagement
 */
router.post("/folders/:identifier/play", resolveListener, async (request, response, next) => {
  try {
    const folder = await MusicFolder.findOne(buildIdentifierQuery(request.params.identifier));
    if (!folder || !canReadCollection(folder, request)) {
      return response.status(404).json({ message: "Folder not found." });
    }
    folder.playCount = (folder.playCount || 0) + 1;
    await folder.save();
    return response.json({ success: true, playCount: folder.playCount });
  } catch (error) {
    return next(error);
  }
});

/**
 * DELETE /api/music/folders/:identifier
 */
router.delete(
  "/folders/:identifier",
  requireListener(),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const folder = await MusicFolder.findOne(buildIdentifierQuery(request.params.identifier));
      if (!folder) {
        return response.status(404).json({ message: "Folder not found." });
      }
      if (!canWriteFolder(folder, request)) {
        return response.status(403).json({ message: "You do not have permission to delete this folder." });
      }

      await folder.deleteOne();
      return response.json({ message: "Folder deleted successfully." });
    } catch (error) {
      return next(error);
    }
  }
);

// ===========================================================================
// PLAYLISTS (CURATED ADMIN + PERSISTENT VISITOR PLAYLISTS)
// ===========================================================================

/**
 * GET /api/music/playlists
 * Public playlists + visitor's private/unlisted playlists when authenticated
 */
router.get("/playlists", resolveListener, async (request, response, next) => {
  try {
    const scope = request.query.scope || "all";
    let query = { visibility: "public" };

    if (scope === "mine") {
      if (!request.listener) return response.json({ playlists: [] });
      query = { ownerId: request.listener._id, ownerType: "visitor" };
    } else if (request.listener) {
      query = {
        $or: [{ visibility: "public" }, { ownerId: request.listener._id, ownerType: "visitor" }],
      };
    }

    const playlists = await Playlist.find(query)
      .populate({
        path: "songs",
        match: { visibility: "public" },
      })
      .sort({ createdAt: -1 })
      .lean();

    const listenerIdStr = request.listener ? String(request.listener._id) : null;

    const enriched = playlists.map((pl) => {
      const songs = Array.isArray(pl.songs) ? pl.songs.filter(Boolean) : [];
      const totalDuration = songs.reduce((acc, s) => acc + Number(s.duration || 0), 0);
      const isOwner = Boolean(
        pl.ownerType === "visitor" && listenerIdStr && String(pl.ownerId) === listenerIdStr
      );
      const shareKey = pl.shareId || String(pl._id);

      return {
        ...pl,
        shareId: shareKey,
        songs,
        songCount: songs.length,
        totalDuration: Math.round(totalDuration * 100) / 100,
        isOwner,
        shareUrl: `/music/playlist/${shareKey}`,
      };
    });

    return response.json({ playlists: enriched });
  } catch (error) {
    return next(error);
  }
});

/**
 * GET /api/music/playlists/:identifier
 * Single public/unlisted/owned playlist by shareId or _id
 */
router.get("/playlists/:identifier", resolveListener, async (request, response, next) => {
  try {
    const playlist = await Playlist.findOne(buildIdentifierQuery(request.params.identifier))
      .populate({
        path: "songs",
        match: { visibility: "public" },
      })
      .lean();

    if (!playlist || !canReadCollection(playlist, request)) {
      return response.status(404).json({ message: "Playlist not found or is private." });
    }

    const songs = Array.isArray(playlist.songs) ? playlist.songs.filter(Boolean) : [];
    const totalDuration = songs.reduce((acc, s) => acc + Number(s.duration || 0), 0);
    const isOwner = Boolean(
      playlist.ownerType === "visitor" &&
        request.listener &&
        String(playlist.ownerId) === String(request.listener._id)
    );
    const shareKey = playlist.shareId || String(playlist._id);

    return response.json({
      playlist: {
        ...playlist,
        shareId: shareKey,
        songs,
        songCount: songs.length,
        totalDuration: Math.round(totalDuration * 100) / 100,
        isOwner,
        shareUrl: `/music/playlist/${shareKey}`,
      },
    });
  } catch (error) {
    return next(error);
  }
});

/**
 * POST /api/music/playlists
 * Allow visitors to create persistent playlists
 */
router.post(
  "/playlists",
  requireListener({ autoCreate: true }),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const {
        name,
        description = "",
        coverArtUrl = "",
        visibility = "public",
        songIds = [],
      } = request.body || {};

      if (!name || typeof name !== "string" || !name.trim()) {
        return response.status(400).json({ message: "Playlist name is required." });
      }

      const validVis = ["public", "unlisted", "private"].includes(visibility)
        ? visibility
        : "public";
      const safeCover =
        typeof coverArtUrl === "string" && /^https?:\/\//i.test(coverArtUrl.trim())
          ? coverArtUrl.trim().slice(0, 500)
          : "";

      const { orderedIds, totalDuration } = await computePublicSongStats(songIds);

      const playlist = await Playlist.create({
        shareId: generateShareId(9),
        name: name.trim().slice(0, 200),
        description: String(description || "").trim().slice(0, 2000),
        coverArtUrl: safeCover,
        songs: orderedIds,
        totalDuration,
        visibility: validVis,
        ownerType: "visitor",
        ownerId: request.listener._id,
        ownerName: request.listener.displayName || "Listener",
      });

      if (orderedIds.length > 0) {
        await recordCollectionAdds(orderedIds, "playlist");
      }

      const populated = await Playlist.findById(playlist._id)
        .populate({ path: "songs", match: { visibility: "public" } })
        .lean();

      return response.status(201).json({
        message: "Playlist created successfully.",
        playlist: {
          ...populated,
          songCount: populated.songs?.length || 0,
          isOwner: true,
          shareUrl: `/music/playlist/${populated.shareId}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * PUT /api/music/playlists/:identifier
 */
router.put(
  "/playlists/:identifier",
  requireListener(),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const playlist = await Playlist.findOne(buildIdentifierQuery(request.params.identifier));
      if (!playlist) {
        return response.status(404).json({ message: "Playlist not found." });
      }
      if (!canWritePlaylist(playlist, request)) {
        return response.status(403).json({ message: "You do not have permission to edit this playlist." });
      }

      const { name, description, coverArtUrl, visibility, songIds } = request.body || {};

      if (name !== undefined) {
        const cleanName = String(name).trim().slice(0, 200);
        if (!cleanName) return response.status(400).json({ message: "Playlist name cannot be empty." });
        playlist.name = cleanName;
      }
      if (description !== undefined) playlist.description = String(description).trim().slice(0, 2000);
      if (coverArtUrl !== undefined) {
        playlist.coverArtUrl =
          typeof coverArtUrl === "string" && /^https?:\/\//i.test(coverArtUrl.trim())
            ? coverArtUrl.trim().slice(0, 500)
            : "";
      }
      if (["public", "unlisted", "private"].includes(visibility)) {
        playlist.visibility = visibility;
      }

      if (Array.isArray(songIds)) {
        const prevSet = new Set(playlist.songs.map(String));
        const { orderedIds, totalDuration } = await computePublicSongStats(songIds);
        playlist.songs = orderedIds;
        playlist.totalDuration = totalDuration;
        const newlyAdded = orderedIds.filter((id) => !prevSet.has(id));
        if (newlyAdded.length > 0) {
          await recordCollectionAdds(newlyAdded, "playlist");
        }
      }

      await playlist.save();
      const populated = await Playlist.findById(playlist._id)
        .populate({ path: "songs", match: { visibility: "public" } })
        .lean();

      return response.json({
        message: "Playlist updated.",
        playlist: {
          ...populated,
          songCount: populated.songs?.length || 0,
          isOwner: true,
          shareUrl: `/music/playlist/${populated.shareId || populated._id}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/playlists/:identifier/songs
 * Add, remove, or reorder tracks in visitor playlist
 */
router.post(
  "/playlists/:identifier/songs",
  requireListener(),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const playlist = await Playlist.findOne(buildIdentifierQuery(request.params.identifier));
      if (!playlist) {
        return response.status(404).json({ message: "Playlist not found." });
      }
      if (!canWritePlaylist(playlist, request)) {
        return response.status(403).json({ message: "You do not have permission to edit this playlist." });
      }

      const { action = "add", songIds = [] } = request.body || {};
      const validInputIds = (Array.isArray(songIds) ? songIds : []).map(String).filter(isValidObjectId);
      const currentIds = playlist.songs.map(String);
      let nextIds = [...currentIds];
      let newlyAdded = [];

      if (action === "remove") {
        const removeSet = new Set(validInputIds);
        nextIds = currentIds.filter((id) => !removeSet.has(id));
      } else if (action === "reorder") {
        const validSet = new Set(currentIds);
        const reordered = [];
        const seen = new Set();
        for (const id of validInputIds) {
          if (validSet.has(id) && !seen.has(id)) {
            seen.add(id);
            reordered.push(id);
          }
        }
        for (const id of currentIds) {
          if (!seen.has(id)) reordered.push(id);
        }
        nextIds = reordered;
      } else {
        const existingSet = new Set(currentIds);
        const candidates = validInputIds.filter((id) => !existingSet.has(id));
        if (candidates.length > 0) {
          const stats = await computePublicSongStats(candidates);
          newlyAdded = stats.orderedIds;
          nextIds = [...currentIds, ...newlyAdded];
        }
      }

      const { orderedIds, totalDuration } = await computePublicSongStats(nextIds);
      playlist.songs = orderedIds;
      playlist.totalDuration = totalDuration;
      await playlist.save();

      if (newlyAdded.length > 0) {
        await recordCollectionAdds(newlyAdded, "playlist");
      }

      const populated = await Playlist.findById(playlist._id)
        .populate({ path: "songs", match: { visibility: "public" } })
        .lean();

      return response.json({
        message: "Playlist tracks updated.",
        addedCount: newlyAdded.length,
        playlist: {
          ...populated,
          songCount: populated.songs?.length || 0,
          isOwner: true,
          shareUrl: `/music/playlist/${populated.shareId || populated._id}`,
        },
      });
    } catch (error) {
      return next(error);
    }
  }
);

/**
 * POST /api/music/playlists/:identifier/play
 */
router.post("/playlists/:identifier/play", resolveListener, async (request, response, next) => {
  try {
    const playlist = await Playlist.findOne(buildIdentifierQuery(request.params.identifier));
    if (!playlist || !canReadCollection(playlist, request)) {
      return response.status(404).json({ message: "Playlist not found." });
    }
    playlist.playCount = (playlist.playCount || 0) + 1;
    await playlist.save();
    return response.json({ success: true, playCount: playlist.playCount });
  } catch (error) {
    return next(error);
  }
});

/**
 * DELETE /api/music/playlists/:identifier
 */
router.delete(
  "/playlists/:identifier",
  requireListener(),
  writeCollectionLimiter,
  async (request, response, next) => {
    try {
      const playlist = await Playlist.findOne(buildIdentifierQuery(request.params.identifier));
      if (!playlist) {
        return response.status(404).json({ message: "Playlist not found." });
      }
      if (!canWritePlaylist(playlist, request)) {
        return response.status(403).json({ message: "You do not have permission to delete this playlist." });
      }

      await playlist.deleteOne();
      return response.json({ message: "Playlist deleted successfully." });
    } catch (error) {
      return next(error);
    }
  }
);

export default router;
