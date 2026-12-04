import { Innertube } from "youtubei.js";
import { classifyAndCanonicalizeUrl, isYoutubeHostname } from "./urlSecurity.js";

let ytClientPromise = null;

async function getInnertubeClient() {
  if (!ytClientPromise) {
    ytClientPromise = Innertube.create({ retrieve_player: false }).catch((err) => {
      ytClientPromise = null;
      throw err;
    });
  }
  return ytClientPromise;
}

function cleanAuthorName(name = "") {
  return String(name || "")
    .replace(/\s*-\s*Topic$/i, "")
    .trim()
    .slice(0, 200);
}

function pickBestThumbnailUrl(thumbnails = []) {
  if (!Array.isArray(thumbnails) || thumbnails.length === 0) return "";
  const sorted = [...thumbnails]
    .filter((t) => t?.url && /^https?:\/\//i.test(t.url))
    .sort((a, b) => (Number(b.width || 0) * Number(b.height || 0)) - (Number(a.width || 0) * Number(a.height || 0)));
  return sorted[0]?.url || "";
}

/**
 * Expands any supported YouTube URL (watch, youtu.be, shorts, live, music, embed, playlist, handle/channel)
 * into concrete YouTube video targets cleanly without failing on non-watch formats.
 */
export async function expandAnyYoutubeUrl(rawUrl, { maxItems = 25 } = {}) {
  const classified = classifyAndCanonicalizeUrl(rawUrl);
  if (!isYoutubeHostname(classified.parsedUrl.hostname)) {
    return [{ ...classified }];
  }

  if (classified.videoId) {
    return [{
      sourceType: "youtube_authorized",
      videoId: classified.videoId,
      cleanUrl: `https://www.youtube.com/watch?v=${classified.videoId}`,
      canonicalSourceId: `youtube:${classified.videoId}`,
    }];
  }

  const yt = await getInnertubeClient();

  let listId = classified.collectionKind === "playlist" ? classified.collectionId : "";
  if (!listId && classified.sourceType === "youtube_resolve") {
    try {
      const resolved = await yt.resolveURL(classified.cleanUrl);
      const vid = resolved?.payload?.videoId;
      if (vid && /^[a-zA-Z0-9_-]{11}$/.test(vid)) {
        return [{
          sourceType: "youtube_authorized",
          videoId: vid,
          cleanUrl: `https://www.youtube.com/watch?v=${vid}`,
          canonicalSourceId: `youtube:${vid}`,
        }];
      }
      const browseId = resolved?.payload?.browseId || "";
      if (browseId.startsWith("VL")) listId = browseId.slice(2);
      else if (browseId.startsWith("PL") || browseId.startsWith("OL")) listId = browseId;
      else if (browseId.startsWith("UC")) {
        return await expandChannelVideos(yt, browseId, maxItems);
      }
    } catch (_resolveErr) {}
  }

  if (!listId && classified.collectionKind === "browse") {
    listId = classified.collectionId.startsWith("VL")
      ? classified.collectionId.slice(2)
      : classified.collectionId;
  }

  if (listId) {
    const playlist = await yt.getPlaylist(listId);
    const items = mapYoutubeVideoItems(playlist?.videos || [], maxItems);
    if (items.length === 0) {
      const err = new Error("No downloadable video entries found in this YouTube playlist.");
      err.code = "EMPTY_YOUTUBE_PLAYLIST";
      throw err;
    }
    return items;
  }

  if (classified.collectionKind === "channel") {
    const resolved = await yt.resolveURL(classified.cleanUrl);
    const channelId = resolved?.payload?.browseId;
    if (channelId) {
      return await expandChannelVideos(yt, channelId, maxItems);
    }
  }

  const err = new Error("Could not extract any YouTube video or playlist tracks from this URL.");
  err.code = "INVALID_YOUTUBE_URL";
  throw err;
}

function mapYoutubeVideoItems(rawVideos, maxItems) {
  const out = [];
  for (const v of rawVideos || []) {
    const vid = v?.content_id || v?.id || v?.video_id || "";
    if (!vid || !/^[a-zA-Z0-9_-]{11}$/.test(vid)) continue;
    const rawTitle =
      v?.metadata?.title?.text ||
      v?.metadata?.title?.toString?.() ||
      v?.title?.text ||
      v?.title?.toString?.() ||
      "";
    out.push({
      sourceType: "youtube_authorized",
      videoId: vid,
      cleanUrl: `https://www.youtube.com/watch?v=${vid}`,
      canonicalSourceId: `youtube:${vid}`,
      hintTitle: String(rawTitle || "").trim().slice(0, 200),
      hintArtist: cleanAuthorName(v?.author?.name || ""),
      hintDuration: Number(v?.duration?.seconds || 0),
    });
    if (out.length >= maxItems) break;
  }
  return out;
}

async function expandChannelVideos(yt, channelId, maxItems) {
  const ch = await yt.getChannel(channelId);
  const videosTab = await ch.getVideos();
  const items = mapYoutubeVideoItems(videosTab?.videos || [], maxItems);
  if (items.length === 0) {
    const err = new Error("No videos found on this YouTube channel URL.");
    err.code = "EMPTY_YOUTUBE_CHANNEL";
    throw err;
  }
  return items;
}

/**
 * Retrieves real metadata for a YouTube video using Innertube API (works even when embedding/oEmbed is disabled).
 */
export async function fetchYoutubeMetadata(videoId) {
  const yt = await getInnertubeClient();
  const info = await yt.getBasicInfo(videoId, { client: "IOS" });
  const bi = info?.basic_info || {};
  const audioFormats = (info?.streaming_data?.adaptive_formats || [])
    .filter((f) => f.has_audio)
    .sort((a, b) => Number(b.bitrate || 0) - Number(a.bitrate || 0));

  const best = audioFormats[0] || null;
  const mimeLower = String(best?.mime_type || "").toLowerCase();
  const formatExt = mimeLower.includes("webm") || mimeLower.includes("opus") ? "webm" : "m4a";

  return {
    videoId,
    title: String(bi.title || "").trim().slice(0, 200),
    artist: cleanAuthorName(bi.author || bi.channel?.name || "Unknown Artist") || "Unknown Artist",
    duration: Number(bi.duration || 0),
    artworkUrl: pickBestThumbnailUrl(bi.thumbnail),
    genre: String(bi.category || "Music").trim().slice(0, 100),
    tags: Array.isArray(bi.keywords) ? bi.keywords.slice(0, 8).map((k) => String(k).slice(0, 40)) : [],
    playabilityStatus: info?.playability_status?.status || "UNKNOWN",
    playabilityReason: info?.playability_status?.reason || "",
    fileSize: Number(best?.content_length || 0),
    bitrateKbps: best?.bitrate ? Math.round(Number(best.bitrate) / 1000) : 0,
    format: best ? formatExt : "m4a",
  };
}
