import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";

const require = createRequire(import.meta.url);
let cachedBins = null;

function isExecutableFile(p) {
  try {
    return Boolean(p && fs.existsSync(p) && fs.statSync(p).isFile());
  } catch (_e) {
    return false;
  }
}

function findWingetFfmpeg(binaryName) {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return null;
  const packagesDir = path.join(localAppData, "Microsoft", "WinGet", "Packages");
  if (!fs.existsSync(packagesDir)) return null;

  try {
    const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.toLowerCase().includes("ffmpeg")) continue;
      const pkgRoot = path.join(packagesDir, ent.name);
      const stack = [pkgRoot];
      while (stack.length > 0) {
        const dir = stack.pop();
        const children = fs.readdirSync(dir, { withFileTypes: true });
        for (const c of children) {
          const full = path.join(dir, c.name);
          if (c.isFile() && c.name.toLowerCase() === binaryName.toLowerCase()) {
            return full;
          }
          if (c.isDirectory()) stack.push(full);
        }
      }
    }
  } catch (_e) {}
  return null;
}

function findInPath(binaryName) {
  const pathEnv = process.env.PATH || "";
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binaryName.endsWith(ext) ? binaryName : `${binaryName}${ext}`);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function getNpmFfmpegPath() {
  try {
    const p = require("ffmpeg-static");
    return isExecutableFile(p) ? p : null;
  } catch (_e) {
    return null;
  }
}

function getNpmFfprobePath() {
  try {
    const mod = require("ffprobe-static");
    const p = mod?.path || mod;
    return isExecutableFile(p) ? p : null;
  } catch (_e) {
    return null;
  }
}

/**
 * Resolves FFmpeg and FFprobe executable paths cleanly without shell reliance.
 */
export function resolveFfmpegBinaries() {
  if (cachedBins) return cachedBins;

  const isWin = process.platform === "win32";
  const ffmpegName = isWin ? "ffmpeg.exe" : "ffmpeg";
  const ffprobeName = isWin ? "ffprobe.exe" : "ffprobe";

  const ffmpeg =
    (isExecutableFile(process.env.FFMPEG_PATH) && process.env.FFMPEG_PATH) ||
    findInPath(ffmpegName) ||
    findWingetFfmpeg(ffmpegName) ||
    (isExecutableFile("/usr/bin/ffmpeg") && "/usr/bin/ffmpeg") ||
    getNpmFfmpegPath() ||
    null;

  const ffprobe =
    (isExecutableFile(process.env.FFPROBE_PATH) && process.env.FFPROBE_PATH) ||
    findInPath(ffprobeName) ||
    findWingetFfmpeg(ffprobeName) ||
    (isExecutableFile("/usr/bin/ffprobe") && "/usr/bin/ffprobe") ||
    (ffmpeg && isExecutableFile(path.join(path.dirname(ffmpeg), ffprobeName)) && path.join(path.dirname(ffmpeg), ffprobeName)) ||
    getNpmFfprobePath() ||
    null;

  cachedBins = { ffmpeg, ffprobe };
  return cachedBins;
}

export function resolveYtDlpBinary() {
  const isWin = process.platform === "win32";
  const binName = isWin ? "yt-dlp.exe" : "yt-dlp";
  return (
    (isExecutableFile(process.env.YTDLP_PATH) && process.env.YTDLP_PATH) ||
    findInPath(binName) ||
    null
  );
}

/**
 * Picks non-inflating MP3 bitrate: defaults to targetBitrateKbps (e.g. 320) when lossless or >= target,
 * and caps lossy transcodes so lower-bitrate sources are not artificially inflated.
 */
export function selectNonInflatingBitrate({
  requestedBitrateKbps = 320,
  sourceBitrateKbps = 0,
  sourceCodecName = "",
}) {
  const allowedTiers = [320, 256, 192, 160, 128, 96, 64];
  const req = allowedTiers.includes(Number(requestedBitrateKbps)) ? Number(requestedBitrateKbps) : 320;
  const codec = String(sourceCodecName || "").toLowerCase();

  const isLossless =
    codec.startsWith("pcm_") ||
    codec === "flac" ||
    codec === "alac" ||
    codec === "wavpack" ||
    codec === "ape" ||
    codec === "tta";

  if (isLossless || !sourceBitrateKbps || sourceBitrateKbps <= 0) {
    return req;
  }

  const effectiveMax = Math.min(req, Math.round(sourceBitrateKbps));
  for (const tier of allowedTiers) {
    if (tier <= effectiveMax) return tier;
  }
  return 64;
}

/**
 * Decides whether FFmpeg conversion is required based on detected codec, container & user policy.
 */
export function decideConversionPlan({
  conversionMode = "smart_auto",
  requestedBitrateKbps = 320,
  detectedCodec = "",
  detectedFormat = "",
  detectedBitrateKbps = 0,
  majorBrand = "",
}) {
  const codec = String(detectedCodec || "").toLowerCase();
  const fmt = String(detectedFormat || "").toLowerCase();
  const brand = String(majorBrand || "").trim().toLowerCase();

  // Fragmented DASH MP4 (e.g. YouTube adaptive AAC streams) must be transcoded in auto modes for reliable cross-browser Range seeking
  const isFragmentedDash = brand === "dash";

  // Browsers natively stream MP3, non-DASH AAC (in m4a/aac), Vorbis/Opus (in ogg/opus), FLAC, WAV
  const isLossyBrowserCompatible =
    codec === "mp3" ||
    (!isFragmentedDash && codec === "aac" && (fmt === "m4a" || fmt === "mp4" || fmt === "mov,mp4,m4a,3gp,3g2,mj2" || fmt === "aac")) ||
    ((codec === "vorbis" || codec === "opus") && (fmt === "ogg" || fmt === "opus"));

  const isLosslessBrowserCompatible =
    codec === "flac" ||
    (codec.startsWith("pcm_") && (fmt === "wav" || fmt === "wave"));

  if (conversionMode === "keep_original") {
    if (isLossyBrowserCompatible || isLosslessBrowserCompatible) {
      return { convert: false, targetFormat: normalizeExt(fmt, codec), reason: "Already stream-compatible; kept original." };
    }
    return {
      convert: true,
      targetFormat: "mp3",
      targetBitrateKbps: selectNonInflatingBitrate({
        requestedBitrateKbps,
        sourceBitrateKbps: detectedBitrateKbps,
        sourceCodecName: codec,
      }),
      reason: `Source codec ${codec || fmt} converted to MP3 for browser playback compatibility.`,
    };
  }

  if (conversionMode === "force_mp3") {
    const capRate = selectNonInflatingBitrate({
      requestedBitrateKbps,
      sourceBitrateKbps: detectedBitrateKbps,
      sourceCodecName: codec,
    });
    if (codec === "mp3" && (!detectedBitrateKbps || detectedBitrateKbps <= reqOrMax(requestedBitrateKbps))) {
      return { convert: false, targetFormat: "mp3", reason: "Source is already MP3 at/below target bitrate; skipped conversion." };
    }
    return {
      convert: true,
      targetFormat: "mp3",
      targetBitrateKbps: capRate,
      reason: `Converted ${codec || fmt} to MP3 (${capRate} kbps).`,
    };
  }

  if (conversionMode === "optimize_mp3") {
    if (isLossyBrowserCompatible) {
      return { convert: false, targetFormat: normalizeExt(fmt, codec), reason: "Already compressed compatible audio; skipped conversion." };
    }
    const capRate = selectNonInflatingBitrate({
      requestedBitrateKbps,
      sourceBitrateKbps: detectedBitrateKbps,
      sourceCodecName: codec,
    });
    return {
      convert: true,
      targetFormat: "mp3",
      targetBitrateKbps: capRate,
      reason: `Optimized ${codec || fmt} to MP3 (${capRate} kbps).`,
    };
  }

  // Default: smart_auto -> Keep MP3/M4A(AAC)/AAC/OGG/OPUS/FLAC/WAV; convert incompatible containers (webm, aiff, wma, alac, ac3, etc.)
  if (isLossyBrowserCompatible || isLosslessBrowserCompatible) {
    return {
      convert: false,
      targetFormat: normalizeExt(fmt, codec),
      reason: "Already compatible for web HTTP Range streaming; avoided unnecessary conversion.",
    };
  }

  const capRate = selectNonInflatingBitrate({
    requestedBitrateKbps,
    sourceBitrateKbps: detectedBitrateKbps,
    sourceCodecName: codec,
  });
  return {
    convert: true,
    targetFormat: "mp3",
    targetBitrateKbps: capRate,
    reason: `Converted ${codec || fmt || "source"} to MP3 (${capRate} kbps).`,
  };
}

function reqOrMax(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 320;
}

function normalizeExt(fmt, codec) {
  if (codec === "mp3") return "mp3";
  if (codec === "flac") return "flac";
  if (codec.startsWith("pcm_")) return "wav";
  if (codec === "opus" && fmt === "opus") return "opus";
  if (codec === "vorbis" || codec === "opus") return "ogg";
  if (codec === "aac" && (fmt.includes("mp4") || fmt === "m4a")) return "m4a";
  if (codec === "aac") return "aac";
  return "mp3";
}

/**
 * Probes an audio file using ffprobe (strictly via argument array, zero shell).
 */
export function probeMediaFile(filePath, { timeoutMs = 20000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const { ffprobe } = resolveFfmpegBinaries();
    if (!ffprobe) {
      return reject(Object.assign(new Error("ffprobe binary is not installed on server."), { code: "FFMPEG_UNAVAILABLE" }));
    }

    const args = [
      "-v", "error",
      "-show_format",
      "-show_streams",
      "-of", "json",
      filePath,
    ];

    const child = spawn(ffprobe, args, { shell: false, windowsHide: true });
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      try { child.kill("SIGTERM"); } catch (_e) {}
      reject(err);
    };

    const onAbort = () => finishErr(new DOMException("Aborted", "AbortError"));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      finishErr(Object.assign(new Error("ffprobe timed out analyzing audio file."), { code: "FFPROBE_TIMEOUT" }));
    }, timeoutMs);

    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", (err) => finishErr(err));

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);

      if (code !== 0) {
        return reject(
          Object.assign(
            new Error(`Audio inspection failed: ${(stderr || `exit code ${code}`).trim().slice(0, 300)}`),
            { code: "INVALID_AUDIO_FILE" }
          )
        );
      }

      try {
        const parsed = JSON.parse(stdout);
        const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
        const format = parsed.format || {};
        const audioStream = streams.find((s) => s.codec_type === "audio");
        if (!audioStream) {
          return reject(Object.assign(new Error("No valid audio stream found in downloaded file."), { code: "NO_AUDIO_STREAM" }));
        }

        const durationSec = Math.round((Number(format.duration || audioStream.duration || 0)) * 100) / 100;
        const bitrateBps = Number(audioStream.bit_rate || format.bit_rate || 0);
        const rawTags = { ...(format.tags || {}), ...(audioStream.tags || {}) };
        const tags = {};
        for (const [k, v] of Object.entries(rawTags)) {
          tags[String(k).toLowerCase()] = String(v);
        }

        const hasEmbeddedCover = streams.some(
          (s) => s.codec_type === "video" && s.disposition && s.disposition.attached_pic === 1
        );

        resolve({
          formatName: String(format.format_name || "").split(",")[0].toLowerCase(),
          codecName: String(audioStream.codec_name || "").toLowerCase(),
          duration: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0,
          bitrateBps: Number.isFinite(bitrateBps) ? bitrateBps : 0,
          bitrateKbps: Number.isFinite(bitrateBps) && bitrateBps > 0 ? Math.round(bitrateBps / 1000) : 0,
          sampleRate: Number(audioStream.sample_rate || 0),
          channels: Number(audioStream.channels || 0),
          fileSize: Number(format.size || 0),
          majorBrand: String(tags.major_brand || "").trim().toLowerCase(),
          tags,
          hasEmbeddedCover,
        });
      } catch (_parseErr) {
        reject(Object.assign(new Error("Could not parse ffprobe metadata JSON output."), { code: "FFPROBE_PARSE_ERROR" }));
      }
    });
  });
}

/**
 * Converts audio cleanly using FFmpeg with real -progress pipe updates, safe metadata args, and cancellation support.
 */
export function convertAudioWithFfmpeg({
  inputPath,
  outputPath,
  bitrateKbps = 320,
  durationSec = 0,
  metadata = {},
  timeoutMs = 10 * 60 * 1000,
  signal,
  onProgress,
}) {
  return new Promise((resolve, reject) => {
    const { ffmpeg } = resolveFfmpegBinaries();
    if (!ffmpeg) {
      return reject(Object.assign(new Error("FFmpeg binary is not available on the server."), { code: "FFMPEG_UNAVAILABLE" }));
    }

    const cleanMeta = (val) => String(val || "").replace(/[\x00-\x1f]/g, " ").trim().slice(0, 200);
    const args = [
      "-y",
      "-hide_banner",
      "-loglevel", "error",
      "-i", inputPath,
      "-vn",
      "-map", "0:a:0",
      "-c:a", "libmp3lame",
      "-b:a", `${bitrateKbps}k`,
      "-id3v2_version", "3",
    ];

    if (metadata.title) args.push("-metadata", `title=${cleanMeta(metadata.title)}`);
    if (metadata.artist) args.push("-metadata", `artist=${cleanMeta(metadata.artist)}`);
    if (metadata.album) args.push("-metadata", `album=${cleanMeta(metadata.album)}`);
    if (metadata.genre) args.push("-metadata", `genre=${cleanMeta(metadata.genre)}`);

    args.push("-progress", "pipe:1", "-nostats", outputPath);

    const child = spawn(ffmpeg, args, { shell: false, windowsHide: true });
    let stderr = "";
    let stdoutBuf = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill("SIGTERM"); } catch (_e) {}
      reject(err);
    };

    const onAbort = () => fail(new DOMException("Aborted", "AbortError"));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      fail(Object.assign(new Error("FFmpeg audio conversion timed out."), { code: "FFMPEG_TIMEOUT" }));
    }, timeoutMs);

    child.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || "";

      for (const line of lines) {
        if (line.startsWith("out_time_us=")) {
          const us = Number(line.split("=")[1]);
          if (Number.isFinite(us) && us >= 0 && durationSec > 0 && onProgress) {
            const secDone = us / 1_000_000;
            const pct = Math.min(99, Math.max(0, Math.round((secDone / durationSec) * 100)));
            onProgress({ percent: pct, processedSeconds: secDone });
          }
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });

    child.on("error", (err) => fail(err));

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (code !== 0) {
        return reject(
          Object.assign(
            new Error(`FFmpeg conversion failed: ${(stderr || `exit code ${code}`).trim().slice(0, 300)}`),
            { code: "FFMPEG_CONVERSION_FAILED" }
          )
        );
      }

      if (onProgress && durationSec > 0) {
        onProgress({ percent: 100, processedSeconds: durationSec });
      }
      resolve({ outputPath, bitrateKbps });
    });
  });
}

/**
 * Authorized YouTube ingestion adapter using server-configured yt-dlp (if installed & enabled) after rights verification.
 * Strictly prohibits anti-bot/CAPTCHA bypasses and executes without shell interpolation.
 */
export function runAuthorizedYoutubeDownload({
  youtubeUrl,
  outputTemplate,
  maxBytes = 200 * 1024 * 1024,
  signal,
  onProgress,
}) {
  return new Promise((resolve, reject) => {
    const ytDlpBin = resolveYtDlpBinary();
    if (!ytDlpBin) {
      return reject(
        Object.assign(
          new Error(
            "YouTube audio extraction requires yt-dlp installed/configured on the backend server (set YTDLP_PATH), or export your owned audio via YouTube Studio and import as a Direct URL or Manual Upload."
          ),
          { code: "YOUTUBE_EXTRACTOR_NOT_CONFIGURED" }
        )
      );
    }

    const { ffmpeg } = resolveFfmpegBinaries();
    const args = [
      "--no-playlist",
      "--no-warnings",
      "--newline",
      "--max-filesize", String(maxBytes),
      "-f", "bestaudio/best",
      "-o", outputTemplate,
    ];

    if (ffmpeg) {
      args.push("--ffmpeg-location", path.dirname(ffmpeg));
    }
    args.push("--", youtubeUrl);

    const child = spawn(ytDlpBin, args, { shell: false, windowsHide: true });
    let stderr = "";
    let stdoutBuf = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      try { child.kill("SIGTERM"); } catch (_e) {}
      reject(err);
    };

    const onAbort = () => fail(new DOMException("Aborted", "AbortError"));
    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      fail(Object.assign(new Error("Authorized YouTube ingestion timed out."), { code: "YOUTUBE_TIMEOUT" }));
    }, 10 * 60 * 1000);

    child.stdout.on("data", (d) => {
      stdoutBuf += d.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || "";
      for (const line of lines) {
        const pctMatch = line.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (pctMatch && onProgress) {
          onProgress({ percent: Math.min(100, Math.round(Number(pctMatch[1]))) });
        }
      }
    });

    child.stderr.on("data", (d) => {
      if (stderr.length < 4000) stderr += d.toString("utf8");
    });

    child.on("error", fail);
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        return reject(
          Object.assign(
            new Error(`YouTube ingestion failed: ${(stderr || `exit code ${code}`).trim().slice(0, 300)}`),
            { code: "YOUTUBE_INGESTION_FAILED" }
          )
        );
      }
      resolve();
    });
  });
}
