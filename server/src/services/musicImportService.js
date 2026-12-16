import crypto from "node:crypto";
import EventEmitter from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseBuffer, parseFile } from "music-metadata";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { Upload } from "@aws-sdk/lib-storage";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import Song from "../models/Song.js";
import MusicImportJob from "../models/MusicImportJob.js";
import MusicAdminSettings from "../models/MusicAdminSettings.js";
import { getAudioMimeType } from "../routes/music.js";
import { generateShareId, sha256Hex } from "../utils/security.js";
import {
  classifyAndCanonicalizeUrl,
  isYoutubeHostname,
  sniffAudioBuffer,
  sniffImageBuffer,
  ssrfSafeDownloadToFile,
  ssrfSafeFetchBuffer,
  ssrfSafeRequest,
  validateAndResolvePublicUrl,
} from "../utils/urlSecurity.js";
import {
  convertAudioWithFfmpeg,
  decideConversionPlan,
  probeMediaFile,
  resolveFfmpegBinaries,
  resolveYtDlpBinary,
  runAuthorizedYoutubeDownload,
} from "../utils/ffmpegHelper.js";
import {
  expandAnyYoutubeUrl,
  fetchYoutubeMetadata,
} from "../utils/youtubeHelper.js";

const TEMP_BASE_DIR = path.join(os.tmpdir(), "ruhban-music-imports");
const MAX_AUDIO_SIZE = Number(process.env.MAX_MUSIC_FILE_SIZE_BYTES || 200 * 1024 * 1024);
const MAX_IMPORT_DURATION_SECONDS = Number(process.env.MAX_IMPORT_DURATION_SECONDS || 3600);
const MAX_COVER_SIZE = 10 * 1024 * 1024;
const MAX_BATCH_ITEMS = 50;
const MAX_GLOBAL_ACTIVE_WORKERS = 4;

async function computeFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

function deriveTitleFromUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (isYoutubeHostname(u.hostname)) {
      const vid = u.searchParams.get("v");
      return vid ? `YouTube Video (${vid})` : "YouTube Track";
    }
    const base = path.basename(u.pathname || "", path.extname(u.pathname || ""));
    const decoded = decodeURIComponent(base || "").replace(/[_-]+/g, " ").trim();
    return decoded.slice(0, 180) || "Imported Audio";
  } catch (_e) {
    return "Imported Audio";
  }
}

function parseFilenameFromDisposition(headerVal = "") {
  if (!headerVal) return "";
  const utf8Match = headerVal.match(/filename\*=UTF-8''([^;\s]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1]).replace(/\.[^.]+$/, "");
    } catch (_e) {}
  }
  const plainMatch = headerVal.match(/filename="?([^";]+)"?/i);
  if (plainMatch) {
    return plainMatch[1].replace(/\.[^.]+$/, "");
  }
  return "";
}

export class MusicImportManager extends EventEmitter {
  constructor(s3, deps = {}) {
    super();
    this.s3 = s3;
    this.requestImpl = deps.requestImpl || null; // Optional hook ONLY when constructed directly in unit tests
    this.validateUrlImpl = deps.validateUrlImpl || validateAndResolvePublicUrl;
    this.SongModel = deps.SongModel || Song;
    this.JobModel = deps.JobModel || MusicImportJob;
    this.SettingsModel = deps.SettingsModel || MusicAdminSettings;
    this.activeControllers = new Map(); // jobId -> AbortController
    this.globalActiveCount = 0;
    this.waiters = [];
  }

  async validateWorkerUrl(rawUrl, allowLocalDevOverride = false) {
    const clean = String(rawUrl || "").trim().replace(/\/+$/, "");
    if (!clean) return "";

    let parsed;
    try {
      parsed = new URL(clean);
    } catch (_e) {
      throw Object.assign(new Error("Invalid YouTube Python Worker URL."), { status: 400 });
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      throw Object.assign(new Error("Worker URL must be clean http(s) without embedded credentials."), { status: 400 });
    }
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
    if (isLoopback) {
      if (!allowLocalDevOverride || process.env.NODE_ENV === "production") {
        throw Object.assign(new Error("Localhost worker URLs are not permitted in production."), { status: 400 });
      }
    } else {
      if (parsed.protocol !== "https:") {
        throw Object.assign(new Error("Remote YouTube Python Worker URL must use https://."), { status: 400 });
      }
      try {
        await validateAndResolvePublicUrl(parsed.origin);
      } catch (err) {
        throw Object.assign(new Error(err?.message || "Worker URL blocked by security policy."), {
          status: 400,
          code: err?.code || "SSRF_BLOCKED",
        });
      }
    }
    return parsed.origin;
  }

  async getSettings() {
    const doc = await this.SettingsModel.findOne({ key: "music_admin_settings" }).lean();
    return {
      youtubeWorkerUrl: doc?.youtubeWorkerUrl || "",
      defaultConversionMode: doc?.defaultConversionMode || "smart_auto",
      defaultBitrateKbps: doc?.defaultBitrateKbps || 320,
      defaultConcurrency: doc?.defaultConcurrency || 2,
      defaultVisibility: doc?.defaultVisibility || "public",
      defaultAllowDownload: doc?.defaultAllowDownload !== false,
      envWorkerConfigured: Boolean((process.env.DOWNLOAD_SERVER_URL || "").trim()),
      accessControlEnabled: doc?.accessControlEnabled !== false,
      accessCodeConfigured: Boolean(doc?.accessCodeHash || process.env.MUSIC_ACCESS_CODE),
      accessCodeSource: doc?.accessCodeHash ? "admin_settings" : "env",
      maxConcurrentSessions: Math.min(500, Math.max(1, Number(doc?.maxConcurrentSessions) || 5)),
      sessionDurationMinutes: Math.min(1440, Math.max(1, Number(doc?.sessionDurationMinutes) || 30)),
      updatedByAdminAt: doc?.updatedByAdminAt || null,
    };
  }

  async checkWorkerHealth(workerOrigin) {
    if (!workerOrigin) return null;
    try {
      const res = await fetch(`${workerOrigin}/api/health`, { signal: AbortSignal.timeout(3500) });
      if (res.ok) {
        const data = await res.json();
        return {
          url: workerOrigin,
          connected: true,
          ytdlpVersion: data.ytdlpVersion || "",
          authConfigured: Boolean(data.authConfigured),
        };
      }
      return { url: workerOrigin, connected: false, error: `HTTP ${res.status}` };
    } catch (err) {
      return { url: workerOrigin, connected: false, error: err.message };
    }
  }

  async updateSettings(payload = {}, allowLocalDevOverride = false) {
    const updateFields = { updatedByAdminAt: new Date() };

    if (payload.youtubeWorkerUrl !== undefined) {
      const raw = String(payload.youtubeWorkerUrl || "").trim();
      updateFields.youtubeWorkerUrl = raw
        ? await this.validateWorkerUrl(raw, allowLocalDevOverride)
        : "";
    }
    if (
      payload.defaultConversionMode &&
      ["smart_auto", "optimize_mp3", "force_mp3", "keep_original"].includes(payload.defaultConversionMode)
    ) {
      updateFields.defaultConversionMode = payload.defaultConversionMode;
    }
    if (payload.defaultBitrateKbps !== undefined) {
      const br = Number(payload.defaultBitrateKbps);
      if ([320, 256, 192, 128].includes(br)) updateFields.defaultBitrateKbps = br;
    }
    if (payload.defaultConcurrency !== undefined) {
      const cc = Math.min(3, Math.max(1, Number(payload.defaultConcurrency) || 2));
      updateFields.defaultConcurrency = cc;
    }
    if (payload.defaultVisibility && ["public", "private"].includes(payload.defaultVisibility)) {
      updateFields.defaultVisibility = payload.defaultVisibility;
    }
    if (typeof payload.defaultAllowDownload === "boolean") {
      updateFields.defaultAllowDownload = payload.defaultAllowDownload;
    }
    if (typeof payload.accessControlEnabled === "boolean") {
      updateFields.accessControlEnabled = payload.accessControlEnabled;
    }
    if (payload.maxConcurrentSessions !== undefined) {
      const maxSess = Number(payload.maxConcurrentSessions);
      if (!Number.isInteger(maxSess) || maxSess < 1 || maxSess > 500) {
        throw Object.assign(new Error("Maximum concurrent sessions must be an integer between 1 and 500."), {
          status: 400,
        });
      }
      updateFields.maxConcurrentSessions = maxSess;
    }
    if (payload.sessionDurationMinutes !== undefined) {
      const durMin = Number(payload.sessionDurationMinutes);
      if (!Number.isInteger(durMin) || durMin < 1 || durMin > 1440) {
        throw Object.assign(new Error("Session duration must be an integer between 1 and 1440 minutes."), {
          status: 400,
        });
      }
      updateFields.sessionDurationMinutes = durMin;
    }
    if (payload.resetAccessCodeToEnv === true) {
      updateFields.accessCodeHash = "";
    } else if (payload.accessCode !== undefined && String(payload.accessCode).trim() !== "") {
      const cleanCode = String(payload.accessCode).trim();
      if (cleanCode.length < 3 || cleanCode.length > 64) {
        throw Object.assign(new Error("Access code must be between 3 and 64 characters."), { status: 400 });
      }
      updateFields.accessCodeHash = sha256Hex(cleanCode);
    }

    await this.SettingsModel.findOneAndUpdate(
      { key: "music_admin_settings" },
      { $set: updateFields, $setOnInsert: { key: "music_admin_settings" } },
      { upsert: true, new: true }
    );

    const saved = await this.getSettings();
    const workerHealth = saved.youtubeWorkerUrl
      ? await this.checkWorkerHealth(saved.youtubeWorkerUrl)
      : null;

    return { settings: saved, workerHealth };
  }

  async _resolveWorkerConfig(overrideUrl = "", allowLocalDevOverride = false) {
    const secret = (process.env.DOWNLOAD_SERVER_SECRET || process.env.ADMIN_TOKEN || "").trim();
    const cleanOverride = String(overrideUrl || "").trim().replace(/\/+$/, "");

    if (cleanOverride) {
      const baseUrl = await this.validateWorkerUrl(cleanOverride, allowLocalDevOverride);
      return { baseUrl, secret, source: "override" };
    }

    try {
      const saved = await this.SettingsModel.findOne({ key: "music_admin_settings" }).lean();
      if (saved?.youtubeWorkerUrl) {
        const allowSavedLocal = allowLocalDevOverride || process.env.NODE_ENV !== "production";
        const baseUrl = await this.validateWorkerUrl(saved.youtubeWorkerUrl, allowSavedLocal);
        if (baseUrl) return { baseUrl, secret, source: "saved_settings" };
      }
    } catch (_settingsErr) {}

    const envUrl = (process.env.DOWNLOAD_SERVER_URL || "").trim().replace(/\/+$/, "");
    if (envUrl) {
      return { baseUrl: envUrl, secret, source: "env" };
    }

    if (process.env.NODE_ENV !== "production") {
      try {
        const res = await fetch("http://127.0.0.1:5000/api/health", { signal: AbortSignal.timeout(800) });
        if (res.ok) return { baseUrl: "http://127.0.0.1:5000", secret, source: "local_dev_auto" };
      } catch (_e) {}
    }

    return { baseUrl: "", secret, source: "none" };
  }

  async getCapabilities(overrideWorkerUrl = "", allowLocalDevOverride = false) {
    const { ffmpeg, ffprobe } = resolveFfmpegBinaries();
    const ytdlp = resolveYtDlpBinary();

    let workerStatus = null;
    let resolvedSource = "none";
    try {
      const { baseUrl, source } = await this._resolveWorkerConfig(overrideWorkerUrl, allowLocalDevOverride);
      resolvedSource = source || "none";
      if (baseUrl) {
        workerStatus = await this.checkWorkerHealth(baseUrl);
      }
    } catch (err) {
      workerStatus = { url: overrideWorkerUrl || "", connected: false, error: err.message };
    }

    const youtubeReady = Boolean(workerStatus?.connected || ytdlp);
    return {
      ffmpegAvailable: Boolean(ffmpeg),
      ffprobeAvailable: Boolean(ffprobe),
      youtubeAdapterConfigured: youtubeReady,
      youtubeMetadataReady: true,
      youtubeWorker: workerStatus,
      youtubeWorkerSource: resolvedSource,
      youtubeEngine: workerStatus?.connected
        ? `Python Worker (yt-dlp ${workerStatus.ytdlpVersion || "ready"})`
        : ytdlp
          ? "Local yt-dlp binary"
          : "Configure Worker URL in Admin Settings or set DOWNLOAD_SERVER_URL",
      maxFileSizeBytes: MAX_AUDIO_SIZE,
      maxDurationSeconds: MAX_IMPORT_DURATION_SECONDS,
      maxBatchItems: MAX_BATCH_ITEMS,
      maxConcurrency: 3,
      defaultBitrateKbps: 320,
      allowedBitrates: [320, 256, 192, 128],
      allowedConversionModes: ["smart_auto", "optimize_mp3", "force_mp3", "keep_original"],
      allowedFormats: ["mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "webm"],
    };
  }

  /**
   * Marks orphaned mid-flight jobs from a previous crashed/restarted process as recoverable
   * and prunes leftover temporary directories cleanly.
   */
  async recoverInterruptedJobs() {
    try {
      const inFlightStatuses = ["metadata", "downloading", "converting", "uploading", "registering"];
      const res = await this.JobModel.updateMany(
        { status: { $in: inFlightStatuses } },
        {
          $set: {
            status: "failed",
            stageLabel: "Interrupted",
            recoverable: true,
            errorCode: "SERVER_RESTART_INTERRUPTED",
            errorMessage: "Import interrupted by server restart. Click Retry / Resume to restart cleanly.",
          },
        }
      );

      // Re-queue leftover queued jobs cleanly too? Leave them failed/recoverable so admin explicitly resumes!
      const queuedRes = await this.JobModel.updateMany(
        { status: "queued" },
        {
          $set: {
            status: "failed",
            stageLabel: "Interrupted (Queued)",
            recoverable: true,
            errorCode: "SERVER_RESTART_INTERRUPTED",
            errorMessage: "Batch queue interrupted by server restart. Click Resume Batch to continue.",
          },
        }
      );

      if (fs.existsSync(TEMP_BASE_DIR)) {
        await fs.promises.rm(TEMP_BASE_DIR, { recursive: true, force: true }).catch(() => {});
      }

      const modified = (res?.modifiedCount || 0) + (queuedRes?.modifiedCount || 0);
      if (modified > 0) {
        console.log(`Recovered ${modified} interrupted music import job(s) as resumable.`);
      }
    } catch (err) {
      console.warn("Music import recovery check warning:", err.message);
    }
  }

  async _acquireGlobalSlot() {
    if (this.globalActiveCount < MAX_GLOBAL_ACTIVE_WORKERS) {
      this.globalActiveCount += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    this.globalActiveCount += 1;
  }

  _releaseGlobalSlot() {
    this.globalActiveCount = Math.max(0, this.globalActiveCount - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async _deleteFromR2(key) {
    if (!key) return;
    try {
      await this.s3.send(
        new DeleteObjectCommand({
          Bucket: process.env.R2_BUCKET_NAME,
          Key: key,
        })
      );
    } catch (err) {
      console.warn(`Orphan R2 cleanup warning for ${key}:`, err.message);
    }
  }

  _emitBatchJob(job) {
    const plain = typeof job.toObject === "function" ? job.toObject() : { ...job };
    this.emit(`batch:${plain.batchId}`, {
      type: "job_update",
      batchId: plain.batchId,
      job: plain,
    });
  }

  async _emitBatchComplete(batchId) {
    const summary = await this.getBatchSnapshot(batchId);
    if (summary) {
      this.emit(`batch:${batchId}`, {
        type: "batch_complete",
        batchId,
        ...summary,
      });
    }
  }

  async getBatchSnapshot(batchId) {
    const jobs = await this.JobModel.find({ batchId }).sort({ createdAt: 1 }).lean();
    if (!jobs || jobs.length === 0) return null;

    const counts = {
      total: jobs.length,
      queued: 0,
      active: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
    };

    let progressSum = 0;
    let recoverableCount = 0;

    for (const j of jobs) {
      if (j.status === "queued") {
        counts.queued += 1;
      } else if (j.status === "completed") {
        counts.completed += 1;
        progressSum += 100;
      } else if (j.status === "failed") {
        counts.failed += 1;
        if (j.recoverable !== false) recoverableCount += 1;
      } else if (j.status === "cancelled") {
        counts.cancelled += 1;
      } else {
        counts.active += 1;
        progressSum += typeof j.progressPercent === "number" ? j.progressPercent : 15;
      }
    }

    const finishedCount = counts.completed + counts.failed + counts.cancelled;
    const isFinished = counts.queued === 0 && counts.active === 0;
    const overallPercent = counts.total > 0 ? Math.min(100, Math.round(progressSum / counts.total)) : 0;

    return {
      batchId,
      counts,
      finishedCount,
      recoverableCount,
      isFinished,
      overallPercent,
      jobs,
    };
  }

  async listRecentBatches(limit = 8) {
    const rows = await this.JobModel.aggregate([
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$batchId",
          latestAt: { $max: "$updatedAt" },
          createdAt: { $min: "$createdAt" },
          total: { $sum: 1 },
          completed: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
          failed: { $sum: { $cond: [{ $eq: ["$status", "failed"] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ["$status", "cancelled"] }, 1, 0] } },
          active: {
            $sum: {
              $cond: [
                { $in: ["$status", ["queued", "metadata", "downloading", "converting", "uploading", "registering"]] },
                1,
                0,
              ],
            },
          },
          recoverable: {
            $sum: {
              $cond: [{ $and: [{ $eq: ["$status", "failed"] }, { $ne: ["$recoverable", false] }] }, 1, 0],
            },
          },
        },
      },
      { $sort: { latestAt: -1 } },
      { $limit: Math.min(20, Math.max(1, Number(limit) || 8)) },
    ]);

    return rows.map((r) => ({
      batchId: r._id,
      createdAt: r.createdAt,
      latestAt: r.latestAt,
      counts: {
        total: r.total,
        completed: r.completed,
        failed: r.failed,
        cancelled: r.cancelled,
        active: r.active,
      },
      recoverableCount: r.recoverable,
    }));
  }

  /**
   * Validates URLs, expands YouTube playlists/channels/handles/shorts/music links,
   * checks SSRF safety & duplicates, and extracts lightweight metadata without full download.
   */
  async probeUrls(rawUrls = []) {
    const rawInputs = Array.isArray(rawUrls) ? rawUrls.slice(0, MAX_BATCH_ITEMS) : [];
    const seenCanonical = new Set();
    const expandedDescriptors = [];

    for (const rawInput of rawInputs) {
      const inputUrl = String(rawInput || "").trim();
      let classified;
      try {
        classified = classifyAndCanonicalizeUrl(inputUrl);
      } catch (err) {
        expandedDescriptors.push({
          preError: {
            inputUrl,
            valid: false,
            errorCode: err.code || "INVALID_URL",
            errorMessage: err.message,
          },
        });
        continue;
      }

      if (classified.sourceType === "youtube_collection" || classified.sourceType === "youtube_resolve") {
        try {
          const remainingBudget = Math.max(1, MAX_BATCH_ITEMS - expandedDescriptors.length);
          const expanded = await expandAnyYoutubeUrl(inputUrl, { maxItems: Math.min(25, remainingBudget) });
          for (const item of expanded) {
            if (expandedDescriptors.length >= MAX_BATCH_ITEMS) break;
            expandedDescriptors.push({
              inputUrl: item.cleanUrl,
              classified: {
                sourceType: "youtube_authorized",
                videoId: item.videoId,
                cleanUrl: item.cleanUrl,
                canonicalSourceId: item.canonicalSourceId,
                parsedUrl: new URL(item.cleanUrl),
                hintTitle: item.hintTitle,
                hintArtist: item.hintArtist,
                hintDuration: item.hintDuration,
              },
            });
          }
        } catch (expErr) {
          expandedDescriptors.push({
            preError: {
              inputUrl,
              cleanUrl: classified.cleanUrl,
              canonicalSourceId: classified.canonicalSourceId,
              sourceType: "youtube_authorized",
              valid: false,
              errorCode: expErr.code || "INVALID_YOUTUBE_URL",
              errorMessage: expErr.message,
            },
          });
        }
      } else {
        expandedDescriptors.push({ inputUrl, classified });
      }
    }

    const results = new Array(expandedDescriptors.length);
    let cursor = 0;
    const worker = async () => {
      while (cursor < expandedDescriptors.length) {
        const idx = cursor++;
        const entry = expandedDescriptors[idx];
        if (entry.preError) {
          results[idx] = entry.preError;
        } else {
          results[idx] = await this._probeSingleUrl(entry.inputUrl, seenCanonical, entry.classified);
        }
      }
    };

    const workers = Array.from({ length: Math.min(4, expandedDescriptors.length || 1) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  async _probeSingleUrl(rawUrl, seenCanonical, preClassified = null) {
    const inputUrl = String(rawUrl || "").trim();
    let classified = preClassified;
    if (!classified) {
      try {
        classified = classifyAndCanonicalizeUrl(inputUrl);
      } catch (err) {
        return {
          inputUrl,
          valid: false,
          errorCode: err.code || "INVALID_URL",
          errorMessage: err.message,
        };
      }
    }

    if (seenCanonical.has(classified.canonicalSourceId)) {
      return {
        inputUrl,
        cleanUrl: classified.cleanUrl,
        canonicalSourceId: classified.canonicalSourceId,
        sourceType: classified.sourceType,
        valid: false,
        errorCode: "DUPLICATE_IN_BATCH",
        errorMessage: "Duplicate URL already present in this list.",
      };
    }
    seenCanonical.add(classified.canonicalSourceId);

    // SSRF & DNS verification
    try {
      await validateAndResolvePublicUrl(classified.cleanUrl);
    } catch (err) {
      return {
        inputUrl,
        cleanUrl: classified.cleanUrl,
        canonicalSourceId: classified.canonicalSourceId,
        sourceType: classified.sourceType,
        valid: false,
        errorCode: err.code || "SSRF_BLOCKED",
        errorMessage: err.message,
      };
    }

    // DB duplicate check by canonicalSourceId or sourceUrl
    const existingSong = await this.SongModel.findOne({
      $or: [
        { canonicalSourceId: classified.canonicalSourceId },
        { sourceUrl: classified.cleanUrl },
      ],
    })
      .select("_id title artist format fileSize duration")
      .lean();

    const baseMeta = {
      title: deriveTitleFromUrl(classified.cleanUrl),
      artist: "Unknown Artist",
      album: "",
      genre: "General",
      artworkUrl: "",
      duration: 0,
      fileSize: 0,
      format: "",
    };

    if (classified.sourceType === "youtube_authorized") {
      if (classified.hintTitle) baseMeta.title = classified.hintTitle;
      if (classified.hintArtist) baseMeta.artist = classified.hintArtist;
      if (classified.hintDuration) baseMeta.duration = classified.hintDuration;

      const ytMeta = await fetchYoutubeMetadata(classified.videoId).catch(() => null);
      const hasArtist = Boolean(ytMeta?.artist && ytMeta.artist !== "Unknown Artist");
      if (ytMeta) {
        if (ytMeta.title) baseMeta.title = ytMeta.title;
        if (hasArtist) baseMeta.artist = ytMeta.artist;
        if (ytMeta.duration) baseMeta.duration = ytMeta.duration;
        if (ytMeta.artworkUrl) baseMeta.artworkUrl = ytMeta.artworkUrl;
        if (ytMeta.genre) baseMeta.genre = ytMeta.genre;
        if (ytMeta.tags?.length) baseMeta.tags = ytMeta.tags.join(", ");
        if (ytMeta.fileSize) baseMeta.fileSize = ytMeta.fileSize;
        if (ytMeta.format) baseMeta.format = ytMeta.format;
      }
      if (!ytMeta?.title || !hasArtist || !ytMeta?.artworkUrl) {
        try {
          const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(classified.cleanUrl)}&format=json`;
          const { buffer } = await ssrfSafeFetchBuffer(oembedUrl, {
            maxBytes: 256 * 1024,
            timeoutMs: 6000,
            requestImpl: this.requestImpl,
          });
          const data = JSON.parse(buffer.toString("utf8"));
          if (!ytMeta?.title && data.title) baseMeta.title = String(data.title).slice(0, 200);
          if (!hasArtist && data.author_name) baseMeta.artist = String(data.author_name).slice(0, 200);
          if (!baseMeta.artworkUrl && data.thumbnail_url) baseMeta.artworkUrl = String(data.thumbnail_url).slice(0, 2048);
        } catch (_oembedErr) {}
      }
      if (!baseMeta.artworkUrl && /^[\w-]{11}$/.test(classified.videoId)) {
        baseMeta.artworkUrl = `https://i.ytimg.com/vi/${classified.videoId}/hqdefault.jpg`;
      }

      return {
        inputUrl,
        cleanUrl: classified.cleanUrl,
        canonicalSourceId: classified.canonicalSourceId,
        sourceType: "youtube_authorized",
        videoId: classified.videoId,
        valid: true,
        requiresRightsConfirmation: true,
        youtubeAdapterConfigured: Boolean(resolveYtDlpBinary()),
        duplicateSong: existingSong || null,
        metadata: baseMeta,
      };
    }

    // Direct URL lightweight metadata peek via HEAD or bounded Range GET
    try {
      const requester = this.requestImpl || ssrfSafeRequest;
      let resObj = await requester(classified.cleanUrl, {
        method: "HEAD",
        timeoutMs: 8000,
      });

      if (resObj.response.statusCode === 405 || resObj.response.statusCode === 501) {
        resObj.response.resume();
        resObj = await requester(classified.cleanUrl, {
          method: "GET",
          headers: { Range: "bytes=0-65535" },
          timeoutMs: 8000,
        });
      }

      const res = resObj.response;
      const status = res.statusCode;
      const contentType = String(res.headers["content-type"] || "").toLowerCase();
      const contentLength = parseInt(res.headers["content-length"] || "0", 10);
      const dispName = parseFilenameFromDisposition(res.headers["content-disposition"] || "");

      let headerBuf = Buffer.alloc(0);
      if (resObj.response.req?.method === "GET" || contentLength > 0) {
        // Drain/read small preview only if this wasn't HEAD or if small range came back
        const chunks = [];
        let got = 0;
        await new Promise((resolve) => {
          const timer = setTimeout(() => {
            res.destroy();
            resolve();
          }, 2500);
          res.on("data", (c) => {
            chunks.push(c);
            got += c.length;
            if (got >= 65536) {
              res.destroy();
              clearTimeout(timer);
              resolve();
            }
          });
          res.on("end", () => {
            clearTimeout(timer);
            resolve();
          });
          res.on("error", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        headerBuf = Buffer.concat(chunks);
      } else {
        res.resume();
      }

      if (status >= 400) {
        return {
          inputUrl,
          cleanUrl: resObj.finalUrl || classified.cleanUrl,
          canonicalSourceId: classified.canonicalSourceId,
          sourceType: "url_import",
          valid: false,
          errorCode: "UPSTREAM_HTTP_ERROR",
          errorMessage: `Source URL returned HTTP ${status}.`,
        };
      }

      if (contentLength > MAX_AUDIO_SIZE) {
        return {
          inputUrl,
          cleanUrl: classified.cleanUrl,
          canonicalSourceId: classified.canonicalSourceId,
          sourceType: "url_import",
          valid: false,
          errorCode: "FILE_TOO_LARGE",
          errorMessage: `Remote file (${Math.round(contentLength / (1024 * 1024))} MB) exceeds ${Math.round(MAX_AUDIO_SIZE / (1024 * 1024))} MB limit.`,
        };
      }

      if (headerBuf.length >= 4) {
        const sniff = sniffAudioBuffer(headerBuf, contentType, new URL(resObj.finalUrl || classified.cleanUrl).pathname);
        if (!sniff.valid) {
          return {
            inputUrl,
            cleanUrl: classified.cleanUrl,
            canonicalSourceId: classified.canonicalSourceId,
            sourceType: "url_import",
            valid: false,
            errorCode: "INVALID_AUDIO_FORMAT",
            errorMessage: sniff.reason,
          };
        }
        baseMeta.format = sniff.format;

        try {
          const parsedMeta = await parseBuffer(headerBuf, {
            mimeType: contentType || getAudioMimeType(sniff.format),
            size: contentLength || undefined,
          });
          if (parsedMeta?.common?.title) baseMeta.title = parsedMeta.common.title;
          if (parsedMeta?.common?.artist) baseMeta.artist = parsedMeta.common.artist;
          if (parsedMeta?.common?.album) baseMeta.album = parsedMeta.common.album;
          if (parsedMeta?.common?.genre?.[0]) baseMeta.genre = parsedMeta.common.genre[0];
          if (parsedMeta?.format?.duration) baseMeta.duration = Math.round(parsedMeta.format.duration * 100) / 100;
        } catch (_parseErr) {}
      } else if (contentType && !contentType.startsWith("audio/") && !contentType.includes("octet-stream") && !contentType.includes("webm")) {
        if (contentType.includes("text/html") || contentType.includes("application/json")) {
          return {
            inputUrl,
            cleanUrl: classified.cleanUrl,
            canonicalSourceId: classified.canonicalSourceId,
            sourceType: "url_import",
            valid: false,
            errorCode: "INVALID_AUDIO_FORMAT",
            errorMessage: `URL serves ${contentType.split(";")[0]}, not audio.`,
          };
        }
      }

      if ((!baseMeta.title || baseMeta.title === "Imported Audio") && dispName) {
        baseMeta.title = dispName;
      }
      if (!baseMeta.format) {
        baseMeta.format = path.extname(new URL(classified.cleanUrl).pathname).replace(".", "").toLowerCase();
      }
      baseMeta.fileSize = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : 0;
    } catch (probeErr) {
      return {
        inputUrl,
        cleanUrl: classified.cleanUrl,
        canonicalSourceId: classified.canonicalSourceId,
        sourceType: "url_import",
        valid: false,
        errorCode: probeErr.code || "PROBE_FAILED",
        errorMessage: probeErr.message,
      };
    }

    return {
      inputUrl,
      cleanUrl: classified.cleanUrl,
      canonicalSourceId: classified.canonicalSourceId,
      sourceType: "url_import",
      valid: true,
      requiresRightsConfirmation: false,
      duplicateSong: existingSong || null,
      metadata: baseMeta,
    };
  }

  /**
   * Creates a persisted batch of import jobs and starts executing them within bounded concurrency.
   */
  async createAndStartBatch({ items = [], defaults = {}, concurrency = 2, workerUrl = "", allowLocalDevOverride = false } = {}) {
    if (!Array.isArray(items) || items.length === 0) {
      const err = new Error("Provide at least one URL item to import.");
      err.status = 400;
      throw err;
    }
    if (items.length > MAX_BATCH_ITEMS) {
      const err = new Error(`Maximum ${MAX_BATCH_ITEMS} URLs per batch.`);
      err.status = 400;
      throw err;
    }

    let resolvedWorkerUrl = "";
    if (workerUrl) {
      const wc = await this._resolveWorkerConfig(workerUrl, allowLocalDevOverride);
      resolvedWorkerUrl = wc.baseUrl;
    }

    const boundedConcurrency = Math.min(3, Math.max(1, Number(concurrency) || 2));
    const batchId = generateShareId(8);
    const seenCanonical = new Set();
    const docsToCreate = [];

    for (const rawItem of items) {
      const itemObj = typeof rawItem === "string" ? { url: rawItem } : (rawItem || {});
      const rawUrl = String(itemObj.url || "").trim();
      if (!rawUrl) continue;

      let classified;
      try {
        classified = classifyAndCanonicalizeUrl(rawUrl);
      } catch (urlErr) {
        docsToCreate.push({
          batchId,
          url: rawUrl.slice(0, 2048),
          canonicalSourceId: "",
          sourceType: "url_import",
          status: "failed",
          stageLabel: "Validation Failed",
          errorCode: urlErr.code || "INVALID_URL",
          errorMessage: urlErr.message,
          recoverable: false,
          conversionMode: defaults.conversionMode || "smart_auto",
          targetBitrateKbps: Number(defaults.targetBitrateKbps || 320),
          concurrencySetting: boundedConcurrency,
          workerUrl: resolvedWorkerUrl,
        });
        continue;
      }

      if (seenCanonical.has(classified.canonicalSourceId)) {
        docsToCreate.push({
          batchId,
          url: classified.cleanUrl,
          canonicalSourceId: classified.canonicalSourceId,
          sourceType: classified.sourceType === "url_import" ? "url_import" : "youtube_authorized",
          status: "failed",
          stageLabel: "Duplicate in Batch",
          errorCode: "DUPLICATE_IN_BATCH",
          errorMessage: "Duplicate URL skipped within the same import batch.",
          recoverable: false,
          conversionMode: defaults.conversionMode || "smart_auto",
          targetBitrateKbps: Number(defaults.targetBitrateKbps || 320),
          concurrencySetting: boundedConcurrency,
          workerUrl: resolvedWorkerUrl,
        });
        continue;
      }
      seenCanonical.add(classified.canonicalSourceId);

      const meta = itemObj.metadata || {};
      const conversionMode = itemObj.conversionMode || defaults.conversionMode || "smart_auto";
      const targetBitrateKbps = Number(itemObj.targetBitrateKbps || defaults.targetBitrateKbps || 320);
      const rightsConfirmed = Boolean(itemObj.rightsConfirmed || defaults.rightsConfirmed);
      const docSourceType = classified.sourceType === "url_import" ? "url_import" : "youtube_authorized";

      docsToCreate.push({
        batchId,
        url: classified.cleanUrl,
        canonicalSourceId: classified.canonicalSourceId,
        sourceType: docSourceType,
        status: "queued",
        stageLabel: "Queued",
        progressPercent: 0,
        conversionMode,
        targetBitrateKbps,
        concurrencySetting: boundedConcurrency,
        workerUrl: resolvedWorkerUrl,
        rightsConfirmed,
        rightsConfirmedAt: rightsConfirmed ? new Date() : null,
        metadata: {
          title: String(meta.title || deriveTitleFromUrl(classified.cleanUrl)).trim().slice(0, 200),
          artist: String(meta.artist || "Unknown Artist").trim().slice(0, 200),
          album: String(meta.album || "").trim().slice(0, 200),
          genre: String(meta.genre || defaults.genre || "General").trim().slice(0, 100),
          description: String(meta.description || "").trim().slice(0, 2000),
          tags: Array.isArray(meta.tags)
            ? meta.tags.map((t) => String(t).trim().slice(0, 50)).filter(Boolean)
            : typeof meta.tags === "string"
              ? meta.tags.split(",").map((t) => t.trim().slice(0, 50)).filter(Boolean)
              : [],
          visibility: (meta.visibility || defaults.visibility) === "private" ? "private" : "public",
          allowDownload:
            meta.allowDownload !== undefined
              ? meta.allowDownload !== false && meta.allowDownload !== "false"
              : defaults.allowDownload !== false,
          artworkUrl: String(meta.artworkUrl || "").trim().slice(0, 2048),
        },
        recoverable: true,
      });
    }

    if (docsToCreate.length === 0) {
      const err = new Error("No valid URL entries found.");
      err.status = 400;
      throw err;
    }

    const createdJobs = await this.JobModel.insertMany(docsToCreate);
    const snapshot = await this.getBatchSnapshot(batchId);

    // Run queued jobs asynchronously without blocking HTTP response
    setImmediate(() => {
      this._scheduleBatchExecution(batchId, boundedConcurrency).catch((err) => {
        console.error(`Batch ${batchId} runner error:`, err);
      });
    });

    return snapshot || { batchId, jobs: createdJobs };
  }

  async _scheduleBatchExecution(batchId, concurrency = 2) {
    const queuedJobs = await this.JobModel.find({ batchId, status: "queued" }).sort({ createdAt: 1 }).lean();
    if (queuedJobs.length === 0) {
      await this._emitBatchComplete(batchId);
      return;
    }

    let index = 0;
    const worker = async () => {
      while (index < queuedJobs.length) {
        const jobDoc = queuedJobs[index++];
        // Check fresh DB status in case cancelled while waiting in queue
        const fresh = await this.JobModel.findById(jobDoc._id).lean();
        if (!fresh || fresh.status !== "queued") continue;

        await this._acquireGlobalSlot();
        try {
          const againFresh = await this.JobModel.findById(jobDoc._id).lean();
          if (againFresh && againFresh.status === "queued") {
            await this._processJob(jobDoc._id);
          }
        } finally {
          this._releaseGlobalSlot();
        }
      }
    };

    const poolSize = Math.min(3, Math.max(1, concurrency), queuedJobs.length);
    await Promise.all(Array.from({ length: poolSize }, () => worker()));
    await this._emitBatchComplete(batchId);
  }

  async _updateJob(jobId, patch) {
    const updated = await this.JobModel.findByIdAndUpdate(
      jobId,
      { $set: patch },
      { new: true }
    );
    if (updated) this._emitBatchJob(updated);
    return updated;
  }

  async _processJob(jobId) {
    const idStr = String(jobId);
    const controller = new AbortController();
    this.activeControllers.set(idStr, controller);

    const jobTempDir = path.join(TEMP_BASE_DIR, `${idStr}_${Date.now()}`);
    await fs.promises.mkdir(jobTempDir, { recursive: true });

    const uploadedR2Keys = [];

    try {
      let job = await this.JobModel.findById(jobId);
      if (!job || job.status === "cancelled") return;

      const isAborted = () => controller.signal.aborted;

      // Stage 1: Validation, Rights Gate & Duplicate Check
      job = await this._updateJob(jobId, {
        status: "metadata",
        stageLabel: "Validating URL & Checking Duplicates",
        progressPercent: null,
        errorCode: "",
        errorMessage: "",
        startedAt: new Date(),
        attempts: (job.attempts || 0) + 1,
      });

      if (isAborted()) throw new DOMException("Aborted", "AbortError");

      let resolved = await this.validateUrlImpl(job.url);
      if (resolved.sourceType === "youtube_collection" || resolved.sourceType === "youtube_resolve") {
        const expanded = await expandAnyYoutubeUrl(resolved.cleanUrl, { maxItems: 1 });
        resolved = {
          ...expanded[0],
          parsedUrl: new URL(expanded[0].cleanUrl),
        };
      }

      if (resolved.sourceType === "youtube_authorized" && !job.rightsConfirmed) {
        const err = new Error(
          "YouTube URLs require explicit admin confirmation that you own the audio or have explicit permission to download."
        );
        err.code = "RIGHTS_CONFIRMATION_REQUIRED";
        err.recoverable = false;
        throw err;
      }

      const existingBySource = await this.SongModel.findOne({
        $or: [
          { canonicalSourceId: resolved.canonicalSourceId },
          { sourceUrl: resolved.cleanUrl },
        ],
      })
        .select("_id title artist")
        .lean();

      if (existingBySource) {
        const err = new Error(
          `Duplicate source already in library: "${existingBySource.title}" by ${existingBySource.artist}.`
        );
        err.code = "DUPLICATE_SONG";
        err.recoverable = false;
        throw err;
      }

      // Stage 2: Download / Ingestion
      job = await this._updateJob(jobId, {
        status: "downloading",
        stageLabel: resolved.sourceType === "youtube_authorized" ? "Downloading Authorized Audio" : "Downloading Audio Stream",
        progressPercent: null,
        downloadedBytes: 0,
        totalBytes: 0,
        downloadSpeedBps: 0,
      });

      let downloadedPath = "";
      let downloadedBytes = 0;
      let totalBytes = 0;
      let sourceChecksum = "";
      let sniffedFormat = "";

      let ytEnrichedMeta = null;
      if (resolved.sourceType === "youtube_authorized") {
        try {
          ytEnrichedMeta = await fetchYoutubeMetadata(resolved.videoId);
        } catch (_e) {}

        const allowLocalWorker = process.env.NODE_ENV !== "production";
        const workerCfg = await this._resolveWorkerConfig(job.workerUrl || "", allowLocalWorker);

        if (workerCfg.baseUrl) {
          await this._updateJob(jobId, {
            stageLabel: "Extracting Audio via Python YouTube Worker",
            progressPercent: null,
          });

          const stagingKey = `music/imports/tmp/${crypto.randomUUID()}.bin`;
          uploadedR2Keys.push(stagingKey);

          const uploadPutUrl = await getSignedUrl(
            this.s3,
            new PutObjectCommand({
              Bucket: process.env.R2_BUCKET_NAME,
              Key: stagingKey,
              ContentType: "application/octet-stream",
            }),
            { expiresIn: 900 }
          );

          const workerRes = await fetch(`${workerCfg.baseUrl}/api/extract`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${workerCfg.secret}`,
            },
            body: JSON.stringify({
              url: resolved.cleanUrl,
              uploadPutUrl,
              uploadContentType: "application/octet-stream",
              maxBytes: MAX_AUDIO_SIZE,
              maxDuration: MAX_IMPORT_DURATION_SECONDS,
            }),
            signal: controller.signal,
          });

          const workerJson = await workerRes.json().catch(() => null);
          if (!workerRes.ok || !workerJson?.ok) {
            const message = workerRes.status === 401 && workerJson?.errorCode === "UNAUTHORIZED"
              ? "Worker rejected the backend credential. Check the selected worker URL and set the same DOWNLOAD_SERVER_SECRET on the portfolio backend and Python worker, then redeploy both."
              : workerJson?.message || `Python Download Worker returned HTTP ${workerRes.status}`;
            const err = new Error(message);
            err.code = workerJson?.errorCode || "YOUTUBE_EXTRACTION_FAILED";
            if (["YOUTUBE_UNAVAILABLE", "DURATION_LIMIT_EXCEEDED", "FILE_TOO_LARGE"].includes(err.code)) {
              err.recoverable = false;
            }
            throw err;
          }

          ytEnrichedMeta = {
            ...(ytEnrichedMeta || {}),
            title: workerJson.title || ytEnrichedMeta?.title || "",
            artist: workerJson.artist || ytEnrichedMeta?.artist || "",
            album: workerJson.album || "",
            genre: workerJson.genre || ytEnrichedMeta?.genre || "Music",
            duration: workerJson.duration || ytEnrichedMeta?.duration || 0,
            artworkUrl: workerJson.artworkUrl || ytEnrichedMeta?.artworkUrl || "",
            tags: Array.isArray(workerJson.tags) && workerJson.tags.length ? workerJson.tags : (ytEnrichedMeta?.tags || []),
          };

          if (workerJson.sourceChecksum) {
            const dupByWorkerHash = await this.SongModel.findOne({
              $or: [{ sourceChecksum: workerJson.sourceChecksum }, { fileChecksum: workerJson.sourceChecksum }],
            })
              .select("_id title artist")
              .lean();
            if (dupByWorkerHash) {
              const err = new Error(
                `Identical audio content (checksum match) already exists in library: "${dupByWorkerHash.title}" by ${dupByWorkerHash.artist}.`
              );
              err.code = "DUPLICATE_SONG";
              err.recoverable = false;
              throw err;
            }
          }

          const ext = String(workerJson.format || "webm").replace(/[^a-z0-9]/gi, "").toLowerCase() || "webm";
          downloadedPath = path.join(jobTempDir, `source.${ext}`);
          await this._updateJob(jobId, {
            stageLabel: "Fetching Staged Audio from R2",
            totalBytes: Number(workerJson.fileSize || 0),
            downloadedBytes: 0,
            progressPercent: 0,
          });

          const stagedObj = await this.s3.send(
            new GetObjectCommand({
              Bucket: process.env.R2_BUCKET_NAME,
              Key: stagingKey,
            })
          );

          const hash = crypto.createHash("sha256");
          const outStream = fs.createWriteStream(downloadedPath);
          const expectedStagedSize = Number(workerJson.fileSize || stagedObj.ContentLength || 0);
          let fetchedBytes = 0;

          await new Promise((resolve, reject) => {
            const onAbort = () => {
              stagedObj.Body?.destroy?.();
              outStream.destroy();
              reject(new DOMException("Aborted", "AbortError"));
            };
            if (controller.signal.aborted) return onAbort();
            controller.signal.addEventListener("abort", onAbort, { once: true });

            stagedObj.Body.on("data", (chunk) => {
              fetchedBytes += chunk.length;
              hash.update(chunk);
              outStream.write(chunk);
              if (expectedStagedSize > 0) {
                this._updateJob(jobId, {
                  downloadedBytes: fetchedBytes,
                  totalBytes: expectedStagedSize,
                  progressPercent: Math.min(100, Math.round((fetchedBytes / expectedStagedSize) * 100)),
                }).catch(() => {});
              }
            });
            stagedObj.Body.on("end", () => outStream.end());
            stagedObj.Body.on("error", (e) => {
              controller.signal.removeEventListener("abort", onAbort);
              reject(e);
            });
            outStream.on("finish", () => {
              controller.signal.removeEventListener("abort", onAbort);
              resolve();
            });
            outStream.on("error", (e) => {
              controller.signal.removeEventListener("abort", onAbort);
              reject(e);
            });
          });

          downloadedBytes = fetchedBytes;
          totalBytes = expectedStagedSize || fetchedBytes;
          sourceChecksum = hash.digest("hex");
          sniffedFormat = ext;

          // Delete temporary staged R2 object cleanly right after local copy finishes
          await this._deleteFromR2(stagingKey);
          const idxKey = uploadedR2Keys.indexOf(stagingKey);
          if (idxKey >= 0) uploadedR2Keys.splice(idxKey, 1);
        } else {
          const template = path.join(jobTempDir, "source.%(ext)s");
          await runAuthorizedYoutubeDownload({
            youtubeUrl: resolved.cleanUrl,
            outputTemplate: template,
            maxBytes: MAX_AUDIO_SIZE,
            signal: controller.signal,
            onProgress: ({ percent }) => {
              this._updateJob(jobId, {
                progressPercent: percent,
              }).catch(() => {});
            },
          });
          const files = await fs.promises.readdir(jobTempDir);
          const target = files.find((f) => f.startsWith("source."));
          if (!target) {
            const err = new Error("Authorized YouTube download completed without producing an audio file.");
            err.code = "YOUTUBE_EMPTY_OUTPUT";
            throw err;
          }
          downloadedPath = path.join(jobTempDir, target);
          const st = await fs.promises.stat(downloadedPath);
          downloadedBytes = st.size;
          totalBytes = st.size;
          sourceChecksum = await computeFileSha256(downloadedPath);
        }
      } else {
        const urlExt = path.extname(resolved.parsedUrl.pathname).replace(/[^a-z0-9]/gi, "").toLowerCase() || "bin";
        downloadedPath = path.join(jobTempDir, `source.${urlExt}`);

        const dl = await ssrfSafeDownloadToFile({
          url: resolved.cleanUrl,
          destPath: downloadedPath,
          maxBytes: MAX_AUDIO_SIZE,
          signal: controller.signal,
          requestImpl: this.requestImpl,
          onProgress: (p) => {
            this._updateJob(jobId, {
              downloadedBytes: p.downloadedBytes,
              totalBytes: p.totalBytes,
              progressPercent: p.percent,
              downloadSpeedBps: p.speedBps,
            }).catch(() => {});
          },
        });
        downloadedBytes = dl.downloadedBytes;
        totalBytes = dl.totalBytes;
        sourceChecksum = dl.sha256;
        sniffedFormat = dl.sniffedFormat;
      }

      if (isAborted()) throw new DOMException("Aborted", "AbortError");

      // Source binary checksum deduplication BEFORE conversion/upload
      const existingBySourceHash = await this.SongModel.findOne({
        $or: [{ sourceChecksum }, { fileChecksum: sourceChecksum }],
      })
        .select("_id title artist")
        .lean();

      if (existingBySourceHash) {
        const err = new Error(
          `Identical audio content (checksum match) already exists in library: "${existingBySourceHash.title}" by ${existingBySourceHash.artist}.`
        );
        err.code = "DUPLICATE_SONG";
        err.recoverable = false;
        throw err;
      }

      // Stage 3: Inspect Audio & Extract Metadata + Embedded Artwork
      await this._updateJob(jobId, {
        status: "metadata",
        stageLabel: "Analyzing Audio & Extracting Metadata",
        progressPercent: null,
        downloadedBytes,
        totalBytes: totalBytes || downloadedBytes,
        sourceChecksum,
      });

      const probe = await probeMediaFile(downloadedPath, { signal: controller.signal });
      if (probe.duration > MAX_IMPORT_DURATION_SECONDS) {
        const err = new Error(
          `Track duration (${Math.round(probe.duration / 60)} min) exceeds limit (${Math.round(MAX_IMPORT_DURATION_SECONDS / 60)} min).`
        );
        err.code = "DURATION_LIMIT_EXCEEDED";
        err.recoverable = false;
        throw err;
      }

      let mmMeta = null;
      try {
        mmMeta = await parseFile(downloadedPath, { duration: true });
      } catch (_e) {}

      const detectedDuration = probe.duration || mmMeta?.format?.duration || 0;
      const detectedBitrateKbps = probe.bitrateKbps || (mmMeta?.format?.bitrate ? Math.round(mmMeta.format.bitrate / 1000) : 0);
      const detectedSampleRate = probe.sampleRate || mmMeta?.format?.sampleRate || 0;

      // Merge extracted tags (ID3/MP4/YouTube) only where admin didn't customize
      const currentMeta = job.metadata ? { ...job.metadata.toObject?.() || job.metadata } : {};
      const extractedTitle = ytEnrichedMeta?.title || mmMeta?.common?.title || probe.tags?.title || "";
      const extractedArtist = ytEnrichedMeta?.artist || mmMeta?.common?.artist || probe.tags?.artist || "";
      const extractedAlbum = mmMeta?.common?.album || probe.tags?.album || "";
      const extractedGenre = ytEnrichedMeta?.genre || mmMeta?.common?.genre?.[0] || probe.tags?.genre || "";

      const defaultDerivedTitle = deriveTitleFromUrl(job.url);
      if (
        (
          !currentMeta.title ||
          currentMeta.title === defaultDerivedTitle ||
          currentMeta.title === "Imported Audio" ||
          currentMeta.title === "watch" ||
          currentMeta.title === "YouTube Track"
        ) &&
        extractedTitle
      ) {
        currentMeta.title = String(extractedTitle).trim().slice(0, 200);
      }
      if ((!currentMeta.artist || currentMeta.artist === "Unknown Artist") && extractedArtist) {
        currentMeta.artist = String(extractedArtist).trim().slice(0, 200);
      }
      if (!currentMeta.album && extractedAlbum) {
        currentMeta.album = String(extractedAlbum).trim().slice(0, 200);
      }
      if ((!currentMeta.genre || currentMeta.genre === "General") && extractedGenre) {
        currentMeta.genre = String(extractedGenre).trim().slice(0, 100);
      }
      if (!currentMeta.artworkUrl && ytEnrichedMeta?.artworkUrl) {
        currentMeta.artworkUrl = ytEnrichedMeta.artworkUrl;
      }
      if ((!currentMeta.tags || currentMeta.tags.length === 0) && ytEnrichedMeta?.tags?.length) {
        currentMeta.tags = ytEnrichedMeta.tags;
      }

      job = await this._updateJob(jobId, {
        detectedFormat: sniffedFormat || probe.formatName || "",
        detectedCodec: probe.codecName,
        detectedBitrateKbps,
        detectedDuration,
        metadata: currentMeta,
      });

      if (isAborted()) throw new DOMException("Aborted", "AbortError");

      // Stage 4: Intelligent Conversion via FFmpeg (only when necessary)
      const plan = decideConversionPlan({
        conversionMode: job.conversionMode || "smart_auto",
        requestedBitrateKbps: job.targetBitrateKbps || 320,
        detectedCodec: probe.codecName,
        detectedFormat: probe.formatName || sniffedFormat,
        detectedBitrateKbps,
        majorBrand: probe.majorBrand || "",
      });

      let finalFilePath = downloadedPath;
      let finalFormat = plan.targetFormat || "mp3";
      let finalBitrateBps = probe.bitrateBps || (detectedBitrateKbps * 1000);
      let finalBitrateKbps = detectedBitrateKbps;
      let wasConverted = false;

      if (plan.convert) {
        const convertedPath = path.join(jobTempDir, "converted.mp3");
        await this._updateJob(jobId, {
          status: "converting",
          stageLabel: `Converting to MP3 (${plan.targetBitrateKbps} kbps)`,
          progressPercent: 0,
        });

        await convertAudioWithFfmpeg({
          inputPath: downloadedPath,
          outputPath: convertedPath,
          bitrateKbps: plan.targetBitrateKbps,
          durationSec: detectedDuration,
          metadata: currentMeta,
          signal: controller.signal,
          onProgress: ({ percent }) => {
            this._updateJob(jobId, { progressPercent: percent }).catch(() => {});
          },
        });

        finalFilePath = convertedPath;
        finalFormat = "mp3";
        finalBitrateKbps = plan.targetBitrateKbps;
        finalBitrateBps = plan.targetBitrateKbps * 1000;
        wasConverted = true;
      }

      if (isAborted()) throw new DOMException("Aborted", "AbortError");

      const finalStat = await fs.promises.stat(finalFilePath);
      const finalFileSize = finalStat.size;
      const fileChecksum = wasConverted ? await computeFileSha256(finalFilePath) : sourceChecksum;

      // Re-check final binary checksum BEFORE uploading to R2
      if (wasConverted && fileChecksum !== sourceChecksum) {
        const dupConverted = await this.SongModel.findOne({ fileChecksum }).select("_id title artist").lean();
        if (dupConverted) {
          const err = new Error(
            `Converted audio checksum matches existing library song "${dupConverted.title}" by ${dupConverted.artist}.`
          );
          err.code = "DUPLICATE_SONG";
          err.recoverable = false;
          throw err;
        }
      }

      // Stage 5: Upload Audio + Artwork Directly to Cloudflare R2
      const year = new Date().getUTCFullYear();
      const storageKey = `music/songs/${year}/${crypto.randomUUID()}.${finalFormat}`;

      await this._updateJob(jobId, {
        status: "uploading",
        stageLabel: "Uploading Audio to Cloudflare R2",
        progressPercent: 0,
        uploadedBytes: 0,
        uploadTotalBytes: finalFileSize,
        finalFormat,
        finalBitrateKbps,
        finalFileSize,
        wasConverted,
        fileChecksum,
      });

      const uploader = new Upload({
        client: this.s3,
        params: {
          Bucket: process.env.R2_BUCKET_NAME,
          Key: storageKey,
          Body: fs.createReadStream(finalFilePath),
          ContentType: getAudioMimeType(finalFormat),
          ContentLength: finalFileSize,
        },
        partSize: 5 * 1024 * 1024,
        queueSize: 2,
        leavePartsOnError: false,
      });

      const onAbortUpload = () => {
        uploader.abort().catch(() => {});
      };
      controller.signal.addEventListener("abort", onAbortUpload, { once: true });

      let lastR2Emit = 0;
      uploader.on("httpUploadProgress", (prog) => {
        const loaded = Number(prog.loaded || 0);
        const tot = Number(prog.total || finalFileSize || 0);
        const now = Date.now();
        if (now - lastR2Emit >= 200 || loaded >= tot) {
          lastR2Emit = now;
          const pct = tot > 0 ? Math.min(100, Math.round((loaded / tot) * 100)) : null;
          this._updateJob(jobId, {
            uploadedBytes: loaded,
            uploadTotalBytes: tot,
            progressPercent: pct,
          }).catch(() => {});
        }
      });

      try {
        await uploader.done();
        uploadedR2Keys.push(storageKey);
      } finally {
        controller.signal.removeEventListener("abort", onAbortUpload);
      }

      if (isAborted()) throw new DOMException("Aborted", "AbortError");

      // Upload extracted embedded cover art or SSRF-safe artworkUrl if available
      let coverArtKey = "";
      try {
        let coverBuf = null;
        let coverSniff = null;

        const pic = mmMeta?.common?.picture?.[0];
        const rawPicData = pic?.data
          ? (Buffer.isBuffer(pic.data) ? pic.data : (pic.data instanceof Uint8Array ? Buffer.from(pic.data) : null))
          : null;
        if (rawPicData && rawPicData.length <= MAX_COVER_SIZE) {
          const check = sniffImageBuffer(rawPicData);
          if (check.valid) {
            coverBuf = rawPicData;
            coverSniff = check;
          }
        } else if (currentMeta.artworkUrl) {
          const fetchedArt = await ssrfSafeFetchBuffer(currentMeta.artworkUrl, {
            maxBytes: MAX_COVER_SIZE,
            timeoutMs: 12000,
            signal: controller.signal,
            requestImpl: this.requestImpl,
          });
          const check = sniffImageBuffer(fetchedArt.buffer);
          if (check.valid) {
            coverBuf = fetchedArt.buffer;
            coverSniff = check;
          }
        }

        if (coverBuf && coverSniff) {
          coverArtKey = `music/covers/${year}/${crypto.randomUUID()}.${coverSniff.ext}`;
          await this.s3.send(
            new PutObjectCommand({
              Bucket: process.env.R2_BUCKET_NAME,
              Key: coverArtKey,
              Body: coverBuf,
              ContentType: coverSniff.mime,
              ContentLength: coverBuf.length,
            })
          );
          uploadedR2Keys.push(coverArtKey);
        }
      } catch (_coverErr) {
        // Non-fatal: song still imports cleanly even if optional external artwork fails
        coverArtKey = "";
      }

      if (isAborted()) throw new DOMException("Aborted", "AbortError");

      // Stage 6: Register in existing MongoDB Song collection (with R2 rollback on DB error!)
      await this._updateJob(jobId, {
        status: "registering",
        stageLabel: "Saving Song Record in Database",
        progressPercent: 100,
      });

      const publicBase = (process.env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, "");
      const storageUrl = publicBase ? `${publicBase}/${storageKey}` : `/api/music/stream/${storageKey}`;
      const coverArtUrl = coverArtKey
        ? (publicBase ? `${publicBase}/${coverArtKey}` : `/api/music/cover/${coverArtKey}`)
        : "";

      const song = await this.SongModel.create({
        title: (currentMeta.title || "Imported Audio").trim().slice(0, 200),
        artist: (currentMeta.artist || "Unknown Artist").trim().slice(0, 200),
        album: (currentMeta.album || "").trim().slice(0, 200),
        genre: (currentMeta.genre || "General").trim().slice(0, 100),
        description: (currentMeta.description || "").trim().slice(0, 2000),
        tags: Array.isArray(currentMeta.tags) ? currentMeta.tags : [],
        duration: Math.round(detectedDuration * 100) / 100,
        format: finalFormat,
        bitrate: finalBitrateBps,
        sampleRate: detectedSampleRate,
        fileSize: finalFileSize,
        storageKey,
        storageUrl,
        coverArtKey,
        coverArtUrl,
        visibility: currentMeta.visibility === "private" ? "private" : "public",
        allowDownload: currentMeta.allowDownload !== false,
        sourceType: resolved.sourceType,
        sourceUrl: resolved.cleanUrl,
        canonicalSourceId: resolved.canonicalSourceId,
        sourceChecksum,
        fileChecksum,
        importedAt: new Date(),
      });

      // Stage 7: Complete!
      await this._updateJob(jobId, {
        status: "completed",
        stageLabel: wasConverted ? `Completed (Converted to MP3 ${finalBitrateKbps}k)` : "Completed",
        progressPercent: 100,
        songId: song._id,
        storageKey,
        coverArtKey,
        recoverable: false,
        completedAt: new Date(),
      });
    } catch (err) {
      // Clean up any R2 objects created during this failed or cancelled attempt!
      for (const r2Key of uploadedR2Keys) {
        await this._deleteFromR2(r2Key);
      }

      if (err?.name === "AbortError") {
        await this._updateJob(jobId, {
          status: "cancelled",
          stageLabel: "Cancelled",
          recoverable: true,
          errorCode: "CANCELLED_BY_ADMIN",
          errorMessage: "Cancelled by administrator.",
        });
      } else {
        const isRecoverable =
          err?.recoverable !== undefined
            ? Boolean(err.recoverable)
            : !["SSRF_BLOCKED", "INVALID_URL", "UNSUPPORTED_PROTOCOL", "INVALID_YOUTUBE_URL", "DUPLICATE_SONG", "DUPLICATE_IN_BATCH", "INVALID_AUDIO_FORMAT", "NO_AUDIO_STREAM", "DURATION_LIMIT_EXCEEDED", "FILE_TOO_LARGE"].includes(err?.code);

        await this._updateJob(jobId, {
          status: "failed",
          stageLabel: "Failed",
          recoverable: isRecoverable,
          errorCode: err?.code || "IMPORT_FAILED",
          errorMessage: (err?.message || "Import failed.").slice(0, 500),
        });
      }
    } finally {
      this.activeControllers.delete(idStr);
      // Always clean up temporary audio/conversion files after success, failure, or cancel!
      await fs.promises.rm(jobTempDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  async cancelJob(jobId) {
    const idStr = String(jobId);
    const ctrl = this.activeControllers.get(idStr);
    if (ctrl) {
      ctrl.abort();
      // Give in-flight handler a moment, then ensure DB returns updated job
      await new Promise((r) => setTimeout(r, 80));
    }

    const updated = await this.JobModel.findOneAndUpdate(
      { _id: jobId, status: { $in: ["queued", "metadata", "downloading", "converting", "uploading", "registering"] } },
      {
        $set: {
          status: "cancelled",
          stageLabel: "Cancelled",
          recoverable: true,
          errorCode: "CANCELLED_BY_ADMIN",
          errorMessage: "Cancelled by administrator.",
        },
      },
      { new: true }
    );
    if (updated) {
      this._emitBatchJob(updated);
      await this._emitBatchComplete(updated.batchId);
      return updated;
    }
    return this.JobModel.findById(jobId).lean();
  }

  async cancelRemainingInBatch(batchId) {
    const activeJobs = await this.JobModel.find({
      batchId,
      status: { $in: ["queued", "metadata", "downloading", "converting", "uploading", "registering"] },
    }).lean();

    for (const j of activeJobs) {
      const ctrl = this.activeControllers.get(String(j._id));
      if (ctrl) ctrl.abort();
    }

    await this.JobModel.updateMany(
      { batchId, status: { $in: ["queued", "metadata", "downloading", "converting", "uploading", "registering"] } },
      {
        $set: {
          status: "cancelled",
          stageLabel: "Cancelled",
          recoverable: true,
          errorCode: "CANCELLED_BY_ADMIN",
          errorMessage: "Batch cancelled by administrator.",
        },
      }
    );

    const snap = await this.getBatchSnapshot(batchId);
    if (snap) {
      this.emit(`batch:${batchId}`, { type: "batch_complete", ...snap });
    }
    return snap;
  }

  async retryJob(jobId) {
    const existing = await this.JobModel.findById(jobId);
    if (!existing) {
      const err = new Error("Import job not found.");
      err.status = 404;
      throw err;
    }
    if (existing.status === "completed") {
      const err = new Error("Job is already completed.");
      err.status = 400;
      throw err;
    }
    if (!["failed", "cancelled"].includes(existing.status)) {
      const err = new Error("Job is currently active.");
      err.status = 409;
      throw err;
    }

    const updated = await this._updateJob(jobId, {
      status: "queued",
      stageLabel: "Queued for Retry",
      progressPercent: 0,
      downloadedBytes: 0,
      uploadedBytes: 0,
      downloadSpeedBps: 0,
      errorCode: "",
      errorMessage: "",
      recoverable: true,
    });

    setImmediate(() => {
      this._scheduleBatchExecution(updated.batchId, updated.concurrencySetting || 2).catch((err) => {
        console.error("Retry execution error:", err);
      });
    });

    return updated;
  }

  async resumeBatch(batchId) {
    const candidates = await this.JobModel.find({
      batchId,
      status: { $in: ["failed", "cancelled"] },
      recoverable: { $ne: false },
    });

    if (!candidates || candidates.length === 0) {
      return this.getBatchSnapshot(batchId);
    }

    const concurrency = candidates[0]?.concurrencySetting || 2;
    await this.JobModel.updateMany(
      { _id: { $in: candidates.map((c) => c._id) } },
      {
        $set: {
          status: "queued",
          stageLabel: "Resumed in Queue",
          progressPercent: 0,
          downloadedBytes: 0,
          uploadedBytes: 0,
          downloadSpeedBps: 0,
          errorCode: "",
          errorMessage: "",
        },
      }
    );

    const snap = await this.getBatchSnapshot(batchId);
    setImmediate(() => {
      this._scheduleBatchExecution(batchId, concurrency).catch((err) => {
        console.error("Batch resume error:", err);
      });
    });
    return snap;
  }

  async updateJobMetadata(jobId, updates = {}) {
    const job = await this.JobModel.findById(jobId);
    if (!job) {
      const err = new Error("Import job not found.");
      err.status = 404;
      throw err;
    }
    if (!["queued", "failed", "cancelled"].includes(job.status)) {
      const err = new Error("Cannot edit job metadata while actively processing.");
      err.status = 409;
      throw err;
    }

    const meta = job.metadata ? { ...job.metadata.toObject() } : {};
    if (updates.title !== undefined) meta.title = String(updates.title).trim().slice(0, 200);
    if (updates.artist !== undefined) meta.artist = String(updates.artist).trim().slice(0, 200);
    if (updates.album !== undefined) meta.album = String(updates.album).trim().slice(0, 200);
    if (updates.genre !== undefined) meta.genre = String(updates.genre).trim().slice(0, 100);
    if (updates.visibility && ["public", "private"].includes(updates.visibility)) meta.visibility = updates.visibility;
    if (typeof updates.allowDownload === "boolean") meta.allowDownload = updates.allowDownload;
    if (Array.isArray(updates.tags)) meta.tags = updates.tags.map((t) => String(t).trim().slice(0, 50)).filter(Boolean);

    const topSet = { metadata: meta };
    if (typeof updates.rightsConfirmed === "boolean") {
      topSet.rightsConfirmed = updates.rightsConfirmed;
      if (updates.rightsConfirmed) topSet.rightsConfirmedAt = new Date();
    }
    if (updates.conversionMode) topSet.conversionMode = updates.conversionMode;
    if (updates.targetBitrateKbps) topSet.targetBitrateKbps = Number(updates.targetBitrateKbps);

    return this._updateJob(jobId, topSet);
  }
}

let singletonManager = null;

export function getMusicImportManager(s3) {
  if (!singletonManager && s3) {
    singletonManager = new MusicImportManager(s3);
  }
  return singletonManager;
}
