import mongoose from "mongoose";

const dailyMusicStatSchema = new mongoose.Schema(
  {
    date: {
      type: String, // YYYY-MM-DD (UTC)
      required: true,
      unique: true,
      index: true,
    },
    playEvents: { type: Number, default: 0 },
    qualifiedPlays: { type: Number, default: 0 },
    fullPlays: { type: Number, default: 0 },
    listenSeconds: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    downloads: { type: Number, default: 0 },
    playlistAdditions: { type: Number, default: 0 },
    folderAdditions: { type: Number, default: 0 },
    uniqueListeners: { type: Number, default: 0 },
  },
  { timestamps: true }
);

const songDailyStatSchema = new mongoose.Schema(
  {
    songId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
      required: true,
      index: true,
    },
    date: {
      type: String, // YYYY-MM-DD (UTC)
      required: true,
      index: true,
    },
    playEvents: { type: Number, default: 0 },
    qualifiedPlays: { type: Number, default: 0 },
    fullPlays: { type: Number, default: 0 },
    listenSeconds: { type: Number, default: 0 },
    likes: { type: Number, default: 0 },
    downloads: { type: Number, default: 0 },
    playlistAdditions: { type: Number, default: 0 },
    folderAdditions: { type: Number, default: 0 },
  },
  { timestamps: false }
);

songDailyStatSchema.index({ songId: 1, date: 1 }, { unique: true });
songDailyStatSchema.index({ date: -1, qualifiedPlays: -1 });

export const DailyMusicStat =
  mongoose.models.DailyMusicStat ||
  mongoose.model("DailyMusicStat", dailyMusicStatSchema);

export const SongDailyStat =
  mongoose.models.SongDailyStat ||
  mongoose.model("SongDailyStat", songDailyStatSchema);
