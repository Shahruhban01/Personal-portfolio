import express from "express";
import crypto from "node:crypto";
import { GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import Song from "../models/Song.js";
import Playlist from "../models/Playlist.js";
import SongLike from "../models/SongLike.js";
import DownloadTicket from "../models/DownloadTicket.js";
import { DailyMusicStat, SongDailyStat } from "../models/MusicDailyStat.js";
import { resolveListener } from "../middleware/listenerAuth.js";
import { createRateLimiter } from "../middleware/rateLimit.js";
import { StreamingZipWriter } from "../utils/streamingZip.js";
import {
  escapeRegex,
  getUtcDateKey,
  isValidObjectId,
  sanitizeDownloadFilename,
} from "../utils/security.js";

const MAX_BULK_DOWNLOAD_COUNT = 30;
const MAX_BULK_DOWNLOAD_BYTES = 1500 * 1024 * 1024; // 1.5 GB cap

export const getAudioMimeType = (format) => {
  const map = {
    mp3: "audio/mpeg",
    wav: "audio/wav",
    wave: "audio/wav",
    flac: "audio/flac",
    aac: "audio/aac",
    m4a: "audio/mp4",
    ogg: "audio/ogg",
    oga: "audio/ogg",
    opus: "audio/opus",
    weba: "audio/webm",
  };
  return map[String(format).toLowerCase()] || "audio/mpeg";
};

function isAdminRequest(request) {
  const authHeader = request.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ")
    ? authHeader.slice("Bearer ".length).trim()
    : request.get("x-admin-token") || request.query?.token || "";
  return Boolean(token && process.env.ADMIN_TOKEN && token === process.env.ADMIN_TOKEN);
}

async function recordDownloadStat(songIds) {
  if (!Array.isArray(songIds) || songIds.length === 0) return;
  const dateKey = getUtcDateKey();
  try {
    await Promise.all([
      Song.updateMany({ _id: { $in: songIds } }, { $inc: { downloadCount: 1 } }),
      DailyMusicStat.updateOne(
        { date: dateKey },
        { $inc: { downloads: songIds.length } },
        { upsert: true }
      ),
      ...songIds.map((sid) =>
        SongDailyStat.updateOne(
          { songId: sid, date: dateKey },
          { $inc: { downloads: 1 } },
          { upsert: true }
        )
      ),
    ]);
  } catch (err) {
    console.warn("Failed recording download metrics:", err.message);
  }
}

export const createMusicRouter = (s3) => {
  const router = express.Router();
  const downloadPrepareLimiter = createRateLimiter({
    prefix: "dl_prep",
    windowMs: 60 * 1000,
    max: 30,
    message: "Too many download requests. Please wait a minute and retry.",
  });

  /**
   * GET /api/music/songs
   * Public songs listing with multi-filter support, safe search regex, sorting, facets & pagination
   */
  router.get("/songs", resolveListener, async (request, response, next) => {
    try {
      const {
        search = "",
        genre = "",
        artist = "",
        album = "",
        minDuration = "",
        maxDuration = "",
        addedRange = "",
        addedAfter = "",
        addedBefore = "",
        downloadable = "",
        minPlays = "",
        maxPlays = "",
        favoritesOnly = "",
        sort = "newest",
        page = 1,
        limit = 40,
      } = request.query;

      const query = { visibility: "public" };

      if (genre && genre !== "All") {
        const genreList = String(genre)
          .split(",")
          .map((g) => g.trim())
          .filter(Boolean);
        if (genreList.length === 1) {
          query.genre = new RegExp(`^${escapeRegex(genreList[0])}$`, "i");
        } else if (genreList.length > 1) {
          query.genre = {
            $in: genreList.map((g) => new RegExp(`^${escapeRegex(g)}$`, "i")),
          };
        }
      }

      if (artist && artist !== "All") {
        query.artist = new RegExp(escapeRegex(String(artist).trim()), "i");
      }

      if (album && album !== "All") {
        query.album = new RegExp(escapeRegex(String(album).trim()), "i");
      }

      if (minDuration !== "" || maxDuration !== "") {
        query.duration = {};
        if (minDuration !== "" && !Number.isNaN(Number(minDuration))) {
          query.duration.$gte = Math.max(0, Number(minDuration));
        }
        if (maxDuration !== "" && !Number.isNaN(Number(maxDuration))) {
          query.duration.$lte = Math.max(0, Number(maxDuration));
        }
        if (Object.keys(query.duration).length === 0) delete query.duration;
      }

      if (downloadable === "true") {
        query.allowDownload = { $ne: false };
      } else if (downloadable === "false") {
        query.allowDownload = false;
      }

      if (minPlays !== "" || maxPlays !== "") {
        query.playCount = {};
        if (minPlays !== "" && !Number.isNaN(Number(minPlays))) {
          query.playCount.$gte = Math.max(0, Number(minPlays));
        }
        if (maxPlays !== "" && !Number.isNaN(Number(maxPlays))) {
          query.playCount.$lte = Math.max(0, Number(maxPlays));
        }
        if (Object.keys(query.playCount).length === 0) delete query.playCount;
      }

      if (addedRange || addedAfter || addedBefore) {
        query.createdAt = {};
        const now = Date.now();
        if (addedRange === "7d") query.createdAt.$gte = new Date(now - 7 * 86400000);
        else if (addedRange === "30d") query.createdAt.$gte = new Date(now - 30 * 86400000);
        else if (addedRange === "90d") query.createdAt.$gte = new Date(now - 90 * 86400000);
        else if (addedRange === "year") query.createdAt.$gte = new Date(now - 365 * 86400000);

        if (addedAfter) {
          const d = new Date(addedAfter);
          if (!Number.isNaN(d.getTime())) query.createdAt.$gte = d;
        }
        if (addedBefore) {
          const d = new Date(addedBefore);
          if (!Number.isNaN(d.getTime())) query.createdAt.$lte = d;
        }
        if (Object.keys(query.createdAt).length === 0) delete query.createdAt;
      }

      if (favoritesOnly === "true") {
        if (!request.listener) {
          return response.json({
            songs: [],
            pagination: { page: 1, limit: 40, total: 0, totalPages: 0 },
            genres: [],
            artists: [],
            albums: [],
            likedSongIds: [],
          });
        }
        const favDocs = await SongLike.find({ listenerId: request.listener._id })
          .select("songId")
          .lean();
        query._id = { $in: favDocs.map((f) => f.songId) };
      }

      if (search && String(search).trim()) {
        const safe = escapeRegex(String(search).trim().slice(0, 120));
        const rx = new RegExp(safe, "i");
        query.$or = [
          { title: rx },
          { artist: rx },
          { album: rx },
          { genre: rx },
          { tags: rx },
        ];
      }

      let sortOptions = { createdAt: -1 };
      switch (sort) {
        case "most_played":
        case "popular":
          sortOptions = { playCount: -1, qualifiedPlayCount: -1, createdAt: -1 };
          break;
        case "most_liked":
          sortOptions = { likeCount: -1, playCount: -1, createdAt: -1 };
          break;
        case "oldest":
          sortOptions = { createdAt: 1 };
          break;
        case "longest":
        case "duration":
          sortOptions = { duration: -1, createdAt: -1 };
          break;
        case "shortest":
          sortOptions = { duration: 1, createdAt: -1 };
          break;
        case "title_asc":
        case "title":
        case "az":
          sortOptions = { title: 1, createdAt: -1 };
          break;
        case "title_desc":
        case "za":
          sortOptions = { title: -1, createdAt: -1 };
          break;
        case "recent_added":
        case "newest":
        default:
          sortOptions = { createdAt: -1 };
          break;
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 40));
      const skip = (pageNum - 1) * limitNum;

      const [songs, total, genres, artists, albums, userLikes] = await Promise.all([
        Song.find(query).sort(sortOptions).skip(skip).limit(limitNum).lean(),
        Song.countDocuments(query),
        Song.distinct("genre", { visibility: "public" }),
        Song.distinct("artist", { visibility: "public" }),
        Song.distinct("album", { visibility: "public" }),
        request.listener
          ? SongLike.find({ listenerId: request.listener._id }).select("songId").lean()
          : Promise.resolve([]),
      ]);

      const likedSet = new Set(userLikes.map((l) => String(l.songId)));
      const normalizedSongs = songs.map((s) => ({
        ...s,
        allowDownload: s.allowDownload !== false,
        likeCount: Number(s.likeCount || 0),
        isLiked: likedSet.has(String(s._id)),
      }));

      return response.json({
        songs: normalizedSongs,
        pagination: {
          page: pageNum,
          limit: limitNum,
          total,
          totalPages: Math.ceil(total / limitNum),
        },
        genres: genres.filter(Boolean).sort((a, b) => a.localeCompare(b)),
        artists: artists.filter(Boolean).sort((a, b) => a.localeCompare(b)),
        albums: albums.filter(Boolean).sort((a, b) => a.localeCompare(b)),
        likedSongIds: Array.from(likedSet),
      });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * GET /api/music/artists
   * Browse aggregated artists for library discovery
   */
  router.get("/artists", async (_request, response, next) => {
    try {
      const artists = await Song.aggregate([
        { $match: { visibility: "public" } },
        {
          $group: {
            _id: "$artist",
            songCount: { $sum: 1 },
            totalDuration: { $sum: "$duration" },
            totalPlays: { $sum: "$playCount" },
            totalLikes: { $sum: { $ifNull: ["$likeCount", 0] } },
            sampleSongId: { $first: "$_id" },
            sampleCoverKey: { $first: "$coverArtKey" },
          },
        },
        { $sort: { songCount: -1, totalPlays: -1 } },
      ]);

      return response.json({
        artists: artists.map((a) => ({
          name: a._id || "Unknown Artist",
          songCount: a.songCount,
          totalDuration: a.totalDuration || 0,
          totalPlays: a.totalPlays || 0,
          totalLikes: a.totalLikes || 0,
          sampleSongId: a.sampleSongId,
          hasCover: Boolean(a.sampleCoverKey),
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * GET /api/music/albums
   * Browse aggregated albums for library discovery
   */
  router.get("/albums", async (_request, response, next) => {
    try {
      const albums = await Song.aggregate([
        { $match: { visibility: "public", album: { $ne: "" } } },
        {
          $group: {
            _id: { album: "$album", artist: "$artist" },
            songCount: { $sum: 1 },
            totalDuration: { $sum: "$duration" },
            totalPlays: { $sum: "$playCount" },
            sampleSongId: { $first: "$_id" },
            sampleCoverKey: { $first: "$coverArtKey" },
          },
        },
        { $sort: { totalPlays: -1, songCount: -1 } },
      ]);

      return response.json({
        albums: albums.map((a) => ({
          name: a._id.album,
          artist: a._id.artist || "Various Artists",
          songCount: a.songCount,
          totalDuration: a.totalDuration || 0,
          totalPlays: a.totalPlays || 0,
          sampleSongId: a.sampleSongId,
          hasCover: Boolean(a.sampleCoverKey),
        })),
      });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * GET /api/music/genres
   * Distinct genres list for public songs
   */
  router.get("/genres", async (_request, response, next) => {
    try {
      const genres = await Song.distinct("genre", { visibility: "public" });
      return response.json({ genres: genres.filter(Boolean).sort() });
    } catch (error) {
      return next(error);
    }
  });

  /**
   * GET /api/music/songs/:id
   * Single song details
   */
  router.get("/songs/:id", resolveListener, async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Song not found." });
      }
      const song = await Song.findById(request.params.id).lean();
      if (!song) {
        return response.status(404).json({ message: "Song not found." });
      }

      if (song.visibility === "private" && !isAdminRequest(request)) {
        return response.status(403).json({ message: "Song is private." });
      }

      let isLiked = false;
      if (request.listener) {
        isLiked = Boolean(
          await SongLike.exists({ songId: song._id, listenerId: request.listener._id })
        );
      }

      return response.json({
        song: {
          ...song,
          allowDownload: song.allowDownload !== false,
          likeCount: Number(song.likeCount || 0),
          isLiked,
        },
      });
    } catch (error) {
      return next(error);
    }
  });

  // =========================================================================
  // INDIVIDUAL & SERVER-SIDE STREAMING BULK ZIP DOWNLOADS
  // =========================================================================

  /**
   * POST /api/music/downloads/single/:id/prepare
   * Validates permission + generates short-lived ticket for zero-RAM browser download
   */
  router.post(
    "/downloads/single/:id/prepare",
    downloadPrepareLimiter,
    async (request, response, next) => {
      try {
        if (!isValidObjectId(request.params.id)) {
          return response.status(404).json({ message: "Song not found." });
        }

        const song = await Song.findById(request.params.id).lean();
        if (!song) {
          return response.status(404).json({ message: "Song not found." });
        }

        const adminAuthorized = isAdminRequest(request);
        if (song.visibility !== "public" && !adminAuthorized) {
          return response.status(403).json({ message: "Track is private." });
        }

        if (song.allowDownload === false && !adminAuthorized) {
          return response.status(403).json({
            message: "Downloads are disabled for this track.",
          });
        }

        const { filename } = sanitizeDownloadFilename(song.title, song.artist, song.format);
        const ticketId = crypto.randomBytes(16).toString("base64url");

        await DownloadTicket.create({
          ticketId,
          type: "single",
          songIds: [song._id],
          archiveName: filename,
          totalBytes: Number(song.fileSize || 0),
          expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        });

        await recordDownloadStat([song._id]);

        return response.json({
          ticketId,
          filename,
          fileSize: Number(song.fileSize || 0),
          downloadUrl: `/api/music/downloads/file/${encodeURIComponent(ticketId)}`,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  /**
   * GET /api/music/downloads/file/:ticketId
   * Streams single audio file directly from R2 as attachment
   */
  router.get("/downloads/file/:ticketId", async (request, response, next) => {
    try {
      const ticket = await DownloadTicket.findOne({
        ticketId: request.params.ticketId,
        type: "single",
        expiresAt: { $gt: new Date() },
      }).lean();

      if (!ticket || !ticket.songIds?.[0]) {
        return response.status(404).json({ message: "Download link expired or invalid." });
      }

      const song = await Song.findById(ticket.songIds[0]).lean();
      if (!song) {
        return response.status(404).json({ message: "Song not found." });
      }

      if (song.visibility !== "public" || song.allowDownload === false) {
        return response.status(403).json({ message: "Download not permitted for this track." });
      }

      const { header } = sanitizeDownloadFilename(song.title, song.artist, song.format);
      const s3Res = await s3.send(
        new GetObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: song.storageKey,
        })
      );

      response.status(200);
      response.set({
        "Content-Type": getAudioMimeType(song.format),
        "Content-Disposition": header,
        "Content-Length": song.fileSize || s3Res.ContentLength,
        "Cache-Control": "no-store",
      });

      s3Res.Body.pipe(response);
      response.on("close", () => {
        if (s3Res.Body && typeof s3Res.Body.destroy === "function") {
          s3Res.Body.destroy();
        }
      });
    } catch (error) {
      if (error.name === "NoSuchKey") {
        return response.status(404).json({ message: "Audio file missing from storage." });
      }
      return next(error);
    }
  });

  /**
   * POST /api/music/downloads/bulk/prepare
   * Validates selected songs for bulk ZIP download and issues short-lived ZIP ticket
   */
  router.post(
    "/downloads/bulk/prepare",
    downloadPrepareLimiter,
    async (request, response, next) => {
      try {
        const { songIds, archiveName = "music-selection" } = request.body || {};
        if (!Array.isArray(songIds) || songIds.length === 0) {
          return response.status(400).json({ message: "Select at least one song to download." });
        }

        const uniqueValidIds = Array.from(
          new Set(songIds.map(String).filter((id) => isValidObjectId(id)))
        );

        if (uniqueValidIds.length === 0) {
          return response.status(400).json({ message: "No valid song IDs provided." });
        }

        if (uniqueValidIds.length > MAX_BULK_DOWNLOAD_COUNT) {
          return response.status(400).json({
            message: `Bulk ZIP downloads support up to ${MAX_BULK_DOWNLOAD_COUNT} songs at once.`,
          });
        }

        const songs = await Song.find({
          _id: { $in: uniqueValidIds },
          visibility: "public",
        })
          .select("_id title artist format fileSize allowDownload visibility")
          .lean();

        const authorizedSongs = songs.filter((s) => s.allowDownload !== false);
        const skippedCount = uniqueValidIds.length - authorizedSongs.length;

        if (authorizedSongs.length === 0) {
          return response.status(403).json({
            message: "None of the selected tracks are authorized for public download.",
          });
        }

        const totalBytes = authorizedSongs.reduce((acc, s) => acc + Number(s.fileSize || 0), 0);
        if (totalBytes > MAX_BULK_DOWNLOAD_BYTES) {
          return response.status(400).json({
            message: "Selected tracks exceed the 1.5 GB maximum archive limit. Please select fewer tracks.",
          });
        }

        const safeArchiveBase =
          String(archiveName || "music-selection")
            .replace(/[^a-zA-Z0-9_\-\s]/g, "")
            .trim()
            .slice(0, 60) || "music-selection";
        const zipFilename = `${safeArchiveBase}.zip`;
        const ticketId = crypto.randomBytes(16).toString("base64url");

        await DownloadTicket.create({
          ticketId,
          type: "zip",
          songIds: authorizedSongs.map((s) => s._id),
          archiveName: zipFilename,
          totalBytes,
          expiresAt: new Date(Date.now() + 5 * 60 * 1000),
        });

        await recordDownloadStat(authorizedSongs.map((s) => s._id));

        return response.json({
          ticketId,
          filename: zipFilename,
          fileCount: authorizedSongs.length,
          skippedCount,
          totalBytes,
          downloadUrl: `/api/music/downloads/zip/${encodeURIComponent(ticketId)}`,
        });
      } catch (error) {
        return next(error);
      }
    }
  );

  /**
   * GET /api/music/downloads/zip/:ticketId
   * Server-side streaming ZIP generator (pipes R2 objects directly through STORE ZIP stream -> HTTP response)
   */
  router.get("/downloads/zip/:ticketId", async (request, response, next) => {
    let clientClosed = false;
    let activeStream = null;

    response.on("close", () => {
      clientClosed = true;
      if (activeStream && typeof activeStream.destroy === "function") {
        activeStream.destroy();
      }
    });

    try {
      const ticket = await DownloadTicket.findOne({
        ticketId: request.params.ticketId,
        type: "zip",
        expiresAt: { $gt: new Date() },
      }).lean();

      if (!ticket || !Array.isArray(ticket.songIds) || ticket.songIds.length === 0) {
        return response.status(404).json({ message: "Bulk download ticket invalid or expired." });
      }

      const songs = await Song.find({
        _id: { $in: ticket.songIds },
        visibility: "public",
        allowDownload: { $ne: false },
      }).lean();

      if (songs.length === 0) {
        return response.status(403).json({ message: "No downloadable tracks remain authorized." });
      }

      const zipName = ticket.archiveName || "music-collection.zip";
      const asciiFallback = zipName.replace(/[^\x20-\x7e]/g, "_").replace(/"/g, "");

      response.status(200);
      response.set({
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(zipName)}`,
        "X-Total-Bytes": String(ticket.totalBytes || 0),
        "X-Total-Files": String(songs.length),
        "Cache-Control": "no-store",
      });

      const zip = new StreamingZipWriter(response);
      const usedFilenames = new Set();

      for (const song of songs) {
        if (clientClosed) break;
        if (!song.storageKey) continue;

        let { filename } = sanitizeDownloadFilename(song.title, song.artist, song.format);
        // Ensure unique entry names inside ZIP archive
        if (usedFilenames.has(filename.toLowerCase())) {
          const dotIdx = filename.lastIndexOf(".");
          const base = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
          const ext = dotIdx > 0 ? filename.slice(dotIdx) : "";
          let counter = 2;
          while (usedFilenames.has(`${base} (${counter})${ext}`.toLowerCase())) {
            counter++;
          }
          filename = `${base} (${counter})${ext}`;
        }
        usedFilenames.add(filename.toLowerCase());

        try {
          const s3Res = await s3.send(
            new GetObjectCommand({
              Bucket: process.env.R2_BUCKET_NAME,
              Key: song.storageKey,
            })
          );
          activeStream = s3Res.Body;
          await zip.appendStream(filename, s3Res.Body, song.createdAt ? new Date(song.createdAt) : new Date());
          activeStream = null;
        } catch (songErr) {
          console.warn(`Skipping missing R2 object during ZIP (${song._id}):`, songErr.message);
        }
      }

      if (!clientClosed) {
        await zip.finalize();
      }
    } catch (error) {
      if (!response.headersSent) {
        return next(error);
      }
      console.error("Streaming ZIP error mid-transfer:", error.message);
      response.end();
    }
  });

  return router;
};

/**
 * GET /api/music/stream/:id
 * Dedicated HTTP Audio Streaming with HTTP Range requests (206 Partial Content)
 */
export const createStreamHandler = (s3) => {
  return async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        return response.status(404).json({ message: "Audio track not found." });
      }
      const song = await Song.findById(request.params.id).lean();
      if (!song) {
        return response.status(404).json({ message: "Audio track not found." });
      }

      // Private song authorization check
      if (song.visibility === "private" && !isAdminRequest(request)) {
        return response.status(403).json({ message: "Access denied to private track." });
      }

      let totalSize = Number(song.fileSize || 0);
      if (!totalSize) {
        try {
          const head = await s3.send(
            new HeadObjectCommand({
              Bucket: process.env.R2_BUCKET_NAME,
              Key: song.storageKey,
            })
          );
          totalSize = head.ContentLength || 0;
          if (totalSize > 0) {
            Song.findByIdAndUpdate(song._id, { fileSize: totalSize }).catch(() => {});
          }
        } catch (_headErr) {}
      }

      const mimeType = getAudioMimeType(song.format);
      const range = request.headers.range;

      if (range && totalSize > 0) {
        const match = range.match(/^bytes=(\d*)-(\d*)$/);
        if (!match) {
          response.status(416);
          response.set({ "Content-Range": `bytes */${totalSize}` });
          return response.end();
        }

        let start;
        let end;

        if (match[1] === "" && match[2] !== "") {
          const suffix = parseInt(match[2], 10);
          if (suffix <= 0) {
            response.status(416);
            response.set({ "Content-Range": `bytes */${totalSize}` });
            return response.end();
          }
          start = Math.max(0, totalSize - suffix);
          end = totalSize - 1;
        } else if (match[1] !== "") {
          start = parseInt(match[1], 10);
          end = match[2] !== "" ? parseInt(match[2], 10) : totalSize - 1;
          if (end >= totalSize) {
            end = totalSize - 1;
          }
        } else {
          response.status(416);
          response.set({ "Content-Range": `bytes */${totalSize}` });
          return response.end();
        }

        if (
          Number.isNaN(start) ||
          Number.isNaN(end) ||
          start >= totalSize ||
          start > end ||
          start < 0
        ) {
          response.status(416);
          response.set({ "Content-Range": `bytes */${totalSize}` });
          return response.end();
        }

        const chunkSize = end - start + 1;
        const s3Command = new GetObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: song.storageKey,
          Range: `bytes=${start}-${end}`,
        });

        const s3Response = await s3.send(s3Command);

        response.status(206);
        response.set({
          "Content-Range": `bytes ${start}-${end}/${totalSize}`,
          "Accept-Ranges": "bytes",
          "Content-Length": chunkSize,
          "Content-Type": mimeType,
          "Cache-Control":
            song.visibility === "public"
              ? "public, max-age=86400, stale-while-revalidate=604800"
              : "private, no-cache",
        });

        s3Response.Body.pipe(response);

        response.on("close", () => {
          if (s3Response.Body && typeof s3Response.Body.destroy === "function") {
            s3Response.Body.destroy();
          }
        });
      } else {
        const s3Command = new GetObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: song.storageKey,
        });

        const s3Response = await s3.send(s3Command);

        response.status(200);
        response.set({
          "Content-Length": totalSize || s3Response.ContentLength,
          "Content-Type": mimeType,
          "Accept-Ranges": "bytes",
          "Cache-Control":
            song.visibility === "public"
              ? "public, max-age=86400"
              : "private, no-cache",
        });

        s3Response.Body.pipe(response);

        response.on("close", () => {
          if (s3Response.Body && typeof s3Response.Body.destroy === "function") {
            s3Response.Body.destroy();
          }
        });
      }
    } catch (error) {
      if (error.name === "NoSuchKey") {
        return response.status(404).json({ message: "Audio file not found in storage." });
      }
      return next(error);
    }
  };
};

/**
 * GET /api/music/cover/:id
 * Streams cover artwork directly from Cloudflare R2
 */
export const createCoverHandler = (s3) => {
  return async (request, response, next) => {
    try {
      if (!isValidObjectId(request.params.id)) {
        response.setHeader("Content-Type", "image/svg+xml");
        return response.send(`
          <svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
            <rect width="100%" height="100%" fill="#161b26"/>
            <text x="50%" y="54%" font-family="sans-serif" font-size="72" fill="#38bdf8" text-anchor="middle" dominant-baseline="middle">🎵</text>
          </svg>
        `);
      }

      const song = await Song.findById(request.params.id).lean();
      if (!song || !song.coverArtKey) {
        response.setHeader("Content-Type", "image/svg+xml");
        response.setHeader("Cache-Control", "public, max-age=86400");
        return response.send(`
          <svg xmlns="http://www.w3.org/2000/svg" width="300" height="300" viewBox="0 0 300 300">
            <rect width="100%" height="100%" fill="#161b26"/>
            <text x="50%" y="54%" font-family="sans-serif" font-size="72" fill="#38bdf8" text-anchor="middle" dominant-baseline="middle">🎵</text>
          </svg>
        `);
      }

      const s3Command = new GetObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: song.coverArtKey,
      });

      const s3Response = await s3.send(s3Command);
      response.status(200);
      response.setHeader("Content-Type", s3Response.ContentType || "image/jpeg");
      response.setHeader("Cache-Control", "public, max-age=604800");
      if (s3Response.ContentLength) {
        response.setHeader("Content-Length", s3Response.ContentLength);
      }
      s3Response.Body.pipe(response);
    } catch (err) {
      if (err.name === "NoSuchKey") {
        return response.status(404).send("Cover not found");
      }
      return next(err);
    }
  };
};

export default createMusicRouter;
