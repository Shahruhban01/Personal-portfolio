import mongoose from "mongoose";

const musicAdminSettingsSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      required: true,
      unique: true,
      default: "music_admin_settings",
    },
    youtubeWorkerUrl: {
      type: String,
      trim: true,
      maxlength: 512,
      default: "",
    },
    defaultConversionMode: {
      type: String,
      enum: ["smart_auto", "optimize_mp3", "force_mp3", "keep_original"],
      default: "smart_auto",
    },
    defaultBitrateKbps: {
      type: Number,
      default: 320,
    },
    defaultConcurrency: {
      type: Number,
      default: 2,
    },
    defaultVisibility: {
      type: String,
      enum: ["public", "private"],
      default: "public",
    },
    defaultAllowDownload: {
      type: Boolean,
      default: true,
    },
    accessControlEnabled: {
      type: Boolean,
      default: true,
    },
    accessCodeHash: {
      type: String,
      default: "",
    },
    maxConcurrentSessions: {
      type: Number,
      default: 5,
      min: 1,
      max: 500,
    },
    sessionDurationMinutes: {
      type: Number,
      default: 30,
      min: 1,
      max: 1440,
    },
    updatedByAdminAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

export default mongoose.models.MusicAdminSettings ||
  mongoose.model("MusicAdminSettings", musicAdminSettingsSchema);
