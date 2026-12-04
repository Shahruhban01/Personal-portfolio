import express from "express";
import Song from "../models/Song.js";
import PlaySession from "../models/PlaySession.js";
import SongListener from "../models/SongListener.js";
import SongLike from "../models/SongLike.js";
import Playlist from "../models/Playlist.js";
import MusicFolder from "../models/MusicFolder.js";
import SongRequest from "../models/SongRequest.js";
import { DailyMusicStat, SongDailyStat } from "../models/MusicDailyStat.js";
import { escapeRegex, isValidObjectId } from "../utils/security.js";

export function createAdminMusicAnalyticsRouter() {
  const router = express.Router();

  /**
   * Helper: Build UTC date range filter from query params
   */
  function parseDateRange(query) {
    const { range = "30d", startDate = "", endDate = "" } = query;
    const now = new Date();
    let start = null;
    let end = now;

    if (startDate) {
      const d = new Date(startDate);
      if (!Number.isNaN(d.getTime())) start = d;
    }
    if (endDate) {
      const d = new Date(endDate);
      if (!Number.isNaN(d.getTime())) {
        d.setUTCHours(23, 59, 59, 999);
        end = d;
      }
    }

    if (!start) {
      if (range === "7d") start = new Date(now.getTime() - 7 * 86400000);
      else if (range === "30d") start = new Date(now.getTime() - 30 * 86400000);
      else if (range === "90d") start = new Date(now.getTime() - 90 * 86400000);
      else if (range === "all") start = null;
      else start = new Date(now.getTime() - 30 * 86400000);
    }

    const startKey = start ? start.toISOString().slice(0, 10) : null;
    const endKey = end ? end.toISOString().slice(0, 10) : null;
    return { start, end, startKey, endKey };
  }

  /**
   * GET /api/admin/music/analytics/overview
   * Comprehensive real analytics dashboard metrics, rankings, and time-series trends
   */
  router.get("/analytics/overview", async (request, response, next) => {
    try {
      const granularity = ["day", "week", "month"].includes(request.query.granularity)
        ? request.query.granularity
        : "day";
      const { start, end, startKey, endKey } = parseDateRange(request.query);

      const sessionMatch = {};
      if (start) sessionMatch.startedAt = { $gte: start, $lte: end };

      const dailyMatch = {};
      if (startKey) dailyMatch.date = { $gte: startKey, $lte: endKey };

      const [
        sessionAgg,
        uniqueListenersAgg,
        dailyRows,
        songLifetimeAgg,
        mostPlayedSongs,
        mostLikedSongs,
        mostDownloadedSongs,
        mostPlaylistedSongs,
        mostEngagedSongsRaw,
        popularFolders,
        popularPlaylists,
      ] = await Promise.all([
        PlaySession.aggregate([
          { $match: sessionMatch },
          {
            $group: {
              _id: null,
              playEvents: { $sum: 1 },
              qualifiedPlays: { $sum: { $cond: ["$isQualified", 1, 0] } },
              fullPlays: { $sum: { $cond: ["$isFullPlay", 1, 0] } },
              totalListenSeconds: { $sum: "$accumulatedSeconds" },
            },
          },
        ]),
        PlaySession.aggregate([
          { $match: sessionMatch },
          { $group: { _id: "$listenerKey" } },
          { $count: "total" },
        ]),
        DailyMusicStat.find(dailyMatch).sort({ date: 1 }).lean(),
        Song.aggregate([
          {
            $group: {
              _id: null,
              totalPlayCount: { $sum: "$playCount" },
              totalQualified: { $sum: { $ifNull: ["$qualifiedPlayCount", 0] } },
              totalFull: { $sum: { $ifNull: ["$fullPlayCount", 0] } },
              totalListenSeconds: { $sum: { $ifNull: ["$totalListenSeconds", 0] } },
              totalLikes: { $sum: { $ifNull: ["$likeCount", 0] } },
              totalDownloads: { $sum: { $ifNull: ["$downloadCount", 0] } },
              totalPlaylistAdds: { $sum: { $ifNull: ["$playlistAddCount", 0] } },
              totalFolderAdds: { $sum: { $ifNull: ["$folderAddCount", 0] } },
            },
          },
        ]),
        Song.find()
          .sort({ playCount: -1, qualifiedPlayCount: -1 })
          .limit(10)
          .select("_id title artist album genre duration playCount qualifiedPlayCount fullPlayCount totalListenSeconds likeCount downloadCount playlistAddCount folderAddCount coverArtKey visibility")
          .lean(),
        Song.find()
          .sort({ likeCount: -1, playCount: -1 })
          .limit(10)
          .select("_id title artist likeCount playCount duration coverArtKey")
          .lean(),
        Song.find()
          .sort({ downloadCount: -1, playCount: -1 })
          .limit(10)
          .select("_id title artist downloadCount fileSize allowDownload coverArtKey")
          .lean(),
        Song.find()
          .sort({ playlistAddCount: -1, folderAddCount: -1 })
          .limit(10)
          .select("_id title artist playlistAddCount folderAddCount playCount coverArtKey")
          .lean(),
        Song.find({ playCount: { $gt: 0 } })
          .sort({ fullPlayCount: -1, totalListenSeconds: -1 })
          .limit(20)
          .select("_id title artist duration playCount qualifiedPlayCount fullPlayCount totalListenSeconds coverArtKey")
          .lean(),
        MusicFolder.find()
          .sort({ playCount: -1, songCount: -1 })
          .limit(8)
          .select("shareId name ownerName visibility songCount totalDuration playCount updatedAt")
          .lean(),
        Playlist.find()
          .sort({ playCount: -1, createdAt: -1 })
          .limit(8)
          .select("shareId name ownerType ownerName visibility songs totalDuration playCount createdAt")
          .lean(),
      ]);

      const sAgg = sessionAgg[0] || {
        playEvents: 0,
        qualifiedPlays: 0,
        fullPlays: 0,
        totalListenSeconds: 0,
      };
      const lifetime = songLifetimeAgg[0] || {
        totalPlayCount: 0,
        totalQualified: 0,
        totalFull: 0,
        totalListenSeconds: 0,
        totalLikes: 0,
        totalDownloads: 0,
        totalPlaylistAdds: 0,
        totalFolderAdds: 0,
      };

      const isAllTime = !start;
      const playEvents = isAllTime
        ? Math.max(sAgg.playEvents, lifetime.totalPlayCount)
        : sAgg.playEvents;
      const qualifiedPlays = isAllTime
        ? Math.max(sAgg.qualifiedPlays, lifetime.totalQualified)
        : sAgg.qualifiedPlays;
      const fullPlays = isAllTime
        ? Math.max(sAgg.fullPlays, lifetime.totalFull)
        : sAgg.fullPlays;
      const partialPlays = Math.max(0, playEvents - fullPlays);
      const totalListenSeconds = isAllTime
        ? Math.max(sAgg.totalListenSeconds, lifetime.totalListenSeconds)
        : sAgg.totalListenSeconds;

      const avgListenSeconds =
        playEvents > 0 ? Math.round((totalListenSeconds / playEvents) * 10) / 10 : 0;
      const completionRate =
        playEvents > 0 ? Math.round((fullPlays / playEvents) * 1000) / 10 : 0;

      // Sum engagement metrics within range cleanly
      const rangeLikes = isAllTime
        ? lifetime.totalLikes
        : dailyRows.reduce((acc, r) => acc + (r.likes || 0), 0);
      const rangeDownloads = isAllTime
        ? lifetime.totalDownloads
        : dailyRows.reduce((acc, r) => acc + (r.downloads || 0), 0);
      const rangePlaylistAdds = isAllTime
        ? lifetime.totalPlaylistAdds
        : dailyRows.reduce((acc, r) => acc + (r.playlistAdditions || 0), 0);
      const rangeFolderAdds = isAllTime
        ? lifetime.totalFolderAdds
        : dailyRows.reduce((acc, r) => acc + (r.folderAdditions || 0), 0);

      // Bucket trend series by day / week / month
      const bucketMap = new Map();
      for (const row of dailyRows) {
        let bucketKey = row.date;
        if (granularity === "month") {
          bucketKey = row.date.slice(0, 7); // YYYY-MM
        } else if (granularity === "week") {
          const d = new Date(`${row.date}T00:00:00Z`);
          const dayNum = d.getUTCDay() || 7;
          d.setUTCDate(d.getUTCDate() - dayNum + 1); // Monday start of week
          bucketKey = d.toISOString().slice(0, 10);
        }

        if (!bucketMap.has(bucketKey)) {
          bucketMap.set(bucketKey, {
            period: bucketKey,
            playEvents: 0,
            qualifiedPlays: 0,
            fullPlays: 0,
            listenSeconds: 0,
            likes: 0,
            downloads: 0,
          });
        }
        const b = bucketMap.get(bucketKey);
        b.playEvents += row.playEvents || 0;
        b.qualifiedPlays += row.qualifiedPlays || 0;
        b.fullPlays += row.fullPlays || 0;
        b.listenSeconds += Math.round(row.listenSeconds || 0);
        b.likes += row.likes || 0;
        b.downloads += row.downloads || 0;
      }

      const mostEngagedSongs = mostEngagedSongsRaw
        .map((s) => {
          const plays = s.playCount || 0;
          const comp = plays > 0 ? Math.round(((s.fullPlayCount || 0) / plays) * 1000) / 10 : 0;
          const avgSec = plays > 0 ? Math.round(((s.totalListenSeconds || 0) / plays) * 10) / 10 : 0;
          return { ...s, completionRate: comp, avgListenSeconds: avgSec };
        })
        .sort((a, b) => b.completionRate - a.completionRate || b.avgListenSeconds - a.avgListenSeconds)
        .slice(0, 10);

      return response.json({
        range: request.query.range || "30d",
        granularity,
        summary: {
          playEvents,
          uniqueListeners: uniqueListenersAgg[0]?.total || 0,
          qualifiedPlays,
          fullPlays,
          partialPlays,
          totalListenSeconds: Math.round(totalListenSeconds),
          totalListenHours: Math.round((totalListenSeconds / 3600) * 100) / 100,
          avgListenSeconds,
          completionRate,
          likes: rangeLikes,
          downloads: rangeDownloads,
          playlistAdditions: rangePlaylistAdds,
          folderAdditions: rangeFolderAdds,
        },
        trends: Array.from(bucketMap.values()),
        rankings: {
          mostPlayedSongs,
          mostEngagedSongs,
          mostLikedSongs,
          mostDownloadedSongs,
          mostPlaylistedSongs,
          popularFolders,
          popularPlaylists: popularPlaylists.map((pl) => ({
            ...pl,
            songCount: Array.isArray(pl.songs) ? pl.songs.length : 0,
          })),
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * GET /api/admin/music/analytics/songs/:id
   * Detailed individual song analytics breakdown
   */
  router.get("/analytics/songs/:id", async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Song not found." });
      }

      const song = await Song.findById(request.params.id).lean();
      if (!song) {
        return response.status(404).json({ message: "Song not found." });
      }

      const { start, end, startKey, endKey } = parseDateRange({
        range: request.query.range || "30d",
        startDate: request.query.startDate,
        endDate: request.query.endDate,
      });

      const sessionMatch = { songId: song._id };
      if (start) sessionMatch.startedAt = { $gte: start, $lte: end };

      const dailyMatch = { songId: song._id };
      if (startKey) dailyMatch.date = { $gte: startKey, $lte: endKey };

      const [dailyStats, sessionAgg, uniqueListeners, playlistsCount, foldersCount, likesCount] =
        await Promise.all([
          SongDailyStat.find(dailyMatch).sort({ date: 1 }).lean(),
          PlaySession.aggregate([
            { $match: sessionMatch },
            {
              $group: {
                _id: null,
                playEvents: { $sum: 1 },
                qualifiedPlays: { $sum: { $cond: ["$isQualified", 1, 0] } },
                fullPlays: { $sum: { $cond: ["$isFullPlay", 1, 0] } },
                totalListenSeconds: { $sum: "$accumulatedSeconds" },
              },
            },
          ]),
          SongListener.countDocuments({ songId: song._id }),
          Playlist.countDocuments({ songs: song._id }),
          MusicFolder.countDocuments({ songs: song._id }),
          SongLike.countDocuments({ songId: song._id }),
        ]);

      const totalPlays = Number(song.playCount || 0);
      const totalFull = Number(song.fullPlayCount || 0);
      const totalQualified = Number(song.qualifiedPlayCount || 0);
      const totalListenSeconds = Number(song.totalListenSeconds || 0);
      const avgListenSeconds =
        totalPlays > 0 ? Math.round((totalListenSeconds / totalPlays) * 10) / 10 : 0;
      const completionRate =
        totalPlays > 0 ? Math.round((totalFull / totalPlays) * 1000) / 10 : 0;

      return response.json({
        song,
        lifetime: {
          playEvents: totalPlays,
          uniqueListeners,
          qualifiedPlays: totalQualified,
          fullPlays: totalFull,
          partialPlays: Math.max(0, totalPlays - totalFull),
          totalListenSeconds: Math.round(totalListenSeconds),
          avgListenSeconds,
          completionRate,
          likes: likesCount,
          downloads: Number(song.downloadCount || 0),
          playlistAdditions: Number(song.playlistAddCount || 0),
          folderAdditions: Number(song.folderAddCount || 0),
          inPlaylistsCount: playlistsCount,
          inFoldersCount: foldersCount,
        },
        rangeSummary: sessionAgg[0] || {
          playEvents: 0,
          qualifiedPlays: 0,
          fullPlays: 0,
          totalListenSeconds: 0,
        },
        dailyTrend: dailyStats,
      });
    } catch (error) {
      return next(error);
    }
  });

  // =========================================================================
  // ADMIN SONG REQUEST MANAGEMENT
  // =========================================================================

  /**
   * GET /api/admin/music/requests
   */
  router.get("/requests", async (request, response, next) => {
    try {
      const { search = "", status = "all", sort = "newest", page = 1, limit = 50 } = request.query;
      const query = {};

      if (["pending", "reviewing", "accepted", "rejected", "added"].includes(status)) {
        query.status = status;
      }

      if (search && String(search).trim()) {
        const rx = new RegExp(escapeRegex(String(search).trim().slice(0, 100)), "i");
        query.$or = [
          { songName: rx },
          { artistName: rx },
          { albumName: rx },
          { message: rx },
        ];
      }

      const sortObj =
        sort === "top" ? { upvoteCount: -1, createdAt: -1 } : { createdAt: -1 };
      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 50));

      const [requests, total, statusCounts] = await Promise.all([
        SongRequest.find(query)
          .select("+adminNotes")
          .sort(sortObj)
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .lean(),
        SongRequest.countDocuments(query),
        SongRequest.aggregate([
          { $group: { _id: "$status", count: { $sum: 1 } } },
        ]),
      ]);

      const counts = { pending: 0, reviewing: 0, accepted: 0, rejected: 0, added: 0 };
      for (const c of statusCounts) {
        if (c._id in counts) counts[c._id] = c.count;
      }

      return response.json({
        requests,
        counts,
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
   * PATCH /api/admin/music/requests/:id
   */
  router.patch("/requests/:id", async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Request not found." });
      }

      const { status, adminNotes, linkedSongId } = request.body || {};
      const updates = {};

      if (["pending", "reviewing", "accepted", "rejected", "added"].includes(status)) {
        updates.status = status;
      }
      if (adminNotes !== undefined) {
        updates.adminNotes = String(adminNotes).trim().slice(0, 2000);
      }
      if (linkedSongId !== undefined) {
        updates.linkedSongId = isValidObjectId(linkedSongId) ? linkedSongId : null;
      }

      const updated = await SongRequest.findByIdAndUpdate(
        request.params.id,
        { $set: updates },
        { new: true }
      ).select("+adminNotes");

      if (!updated) {
        return response.status(404).json({ message: "Song request not found." });
      }

      return response.json({ message: "Song request updated.", request: updated });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * DELETE /api/admin/music/requests/:id
   */
  router.delete("/requests/:id", async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Request not found." });
      }
      const deleted = await SongRequest.findByIdAndDelete(request.params.id);
      if (!deleted) {
        return response.status(404).json({ message: "Song request not found." });
      }
      return response.json({ message: "Song request deleted permanently." });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
