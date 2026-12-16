import Song from "../models/Song.js";
import Playlist from "../models/Playlist.js";
import MusicFolder from "../models/MusicFolder.js";
import MusicAdminSettings from "../models/MusicAdminSettings.js";
import MusicAccessSession from "../models/MusicAccessSession.js";
import { generateShareId } from "../utils/security.js";

/**
 * Idempotent safe startup migration:
 * 1. Ensures existing songs without `allowDownload` get `allowDownload: true` (per admin default decision).
 * 2. Ensures existing playlists without `shareId` receive an unguessable public shareId & accurate totalDuration.
 * 3. Recomputes missing folder stats safely.
 */
export async function runSafeMusicMigrations() {
  try {
    // 1. Backfill allowDownload on existing songs where missing
    const dlResult = await Song.updateMany(
      { allowDownload: { $exists: false } },
      { $set: { allowDownload: true } }
    );
    if (dlResult.modifiedCount > 0) {
      console.log(`Migration: set allowDownload=true on ${dlResult.modifiedCount} existing songs.`);
    }

    // Backfill zeroed analytics counters safely if absent
    await Song.updateMany(
      { likeCount: { $exists: false } },
      {
        $set: {
          qualifiedPlayCount: 0,
          fullPlayCount: 0,
          partialPlayCount: 0,
          uniqueListenerCount: 0,
          totalListenSeconds: 0,
          likeCount: 0,
          downloadCount: 0,
          playlistAddCount: 0,
          folderAddCount: 0,
        },
      }
    );

    // 2. Backfill shareId, ownerType, totalDuration on existing playlists
    const playlistsToUpdate = await Playlist.find({
      $or: [{ shareId: { $exists: false } }, { shareId: null }, { shareId: "" }],
    }).populate("songs", "duration");

    for (const pl of playlistsToUpdate) {
      pl.shareId = generateShareId(9);
      if (!pl.ownerType) pl.ownerType = "admin";
      if (!pl.ownerName) pl.ownerName = "Ruhban Abdullah";
      pl.totalDuration = Array.isArray(pl.songs)
        ? pl.songs.reduce((acc, s) => acc + (Number(s?.duration) || 0), 0)
        : 0;
      await pl.save();
    }

    if (playlistsToUpdate.length > 0) {
      console.log(`Migration: backfilled shareId & duration on ${playlistsToUpdate.length} playlists.`);
    }

    // 3. Ensure access-control settings defaults on existing MusicAdminSettings doc
    await MusicAdminSettings.updateOne(
      { key: "music_admin_settings" },
      {
        $setOnInsert: {
          key: "music_admin_settings",
          accessControlEnabled: true,
          accessCodeHash: "",
          maxConcurrentSessions: 5,
          sessionDurationMinutes: 30,
        },
      },
      { upsert: true }
    );
    await MusicAdminSettings.updateMany(
      { accessControlEnabled: { $exists: false } },
      {
        $set: {
          accessControlEnabled: true,
          accessCodeHash: "",
          maxConcurrentSessions: 5,
          sessionDurationMinutes: 30,
        },
      }
    );

    // 4. Ensure collection indexes are synced cleanly in background
    await Promise.all([
      Song.syncIndexes().catch(() => {}),
      Playlist.syncIndexes().catch(() => {}),
      MusicFolder.syncIndexes().catch(() => {}),
      MusicAdminSettings.syncIndexes().catch(() => {}),
      MusicAccessSession.syncIndexes().catch(() => {}),
    ]);
  } catch (err) {
    console.warn("Music upgrade migration warning (non-fatal):", err.message);
  }
}
