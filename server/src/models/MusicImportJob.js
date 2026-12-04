import mongoose from "mongoose";

const musicImportJobSchema = new mongoose.Schema(
  {
    batchId: {
      type: String,
      required: true,
      index: true,
    },
    url: {
      type: String,
      required: true,
      trim: true,
      maxlength: 2048,
    },
    canonicalSourceId: {
      type: String,
      trim: true,
      maxlength: 2048,
      default: "",
    },
    sourceType: {
      type: String,
      enum: ["url_import", "youtube_authorized"],
      default: "url_import",
    },
    status: {
      type: String,
      enum: [
        "queued",
        "metadata",
        "downloading",
        "converting",
        "uploading",
        "registering",
        "completed",
        "failed",
        "cancelled",
      ],
      default: "queued",
      index: true,
    },
    stageLabel: {
      type: String,
      default: "Queued",
    },
    progressPercent: {
      type: Number,
      default: null, // null when total size / duration is not measurable
    },
    downloadedBytes: {
      type: Number,
      default: 0,
    },
    totalBytes: {
      type: Number,
      default: 0,
    },
    uploadedBytes: {
      type: Number,
      default: 0,
    },
    uploadTotalBytes: {
      type: Number,
      default: 0,
    },
    downloadSpeedBps: {
      type: Number,
      default: 0,
    },
    detectedFormat: {
      type: String,
      default: "",
    },
    detectedCodec: {
      type: String,
      default: "",
    },
    detectedBitrateKbps: {
      type: Number,
      default: 0,
    },
    detectedDuration: {
      type: Number,
      default: 0,
    },
    finalFormat: {
      type: String,
      default: "",
    },
    finalBitrateKbps: {
      type: Number,
      default: 0,
    },
    finalFileSize: {
      type: Number,
      default: 0,
    },
    wasConverted: {
      type: Boolean,
      default: false,
    },
    sourceChecksum: {
      type: String,
      default: "",
    },
    fileChecksum: {
      type: String,
      default: "",
    },
    conversionMode: {
      type: String,
      enum: ["smart_auto", "optimize_mp3", "force_mp3", "keep_original"],
      default: "smart_auto",
    },
    targetBitrateKbps: {
      type: Number,
      default: 320,
    },
    concurrencySetting: {
      type: Number,
      default: 2,
    },
    workerUrl: {
      type: String,
      trim: true,
      maxlength: 512,
      default: "",
    },
    rightsConfirmed: {
      type: Boolean,
      default: false,
    },
    rightsConfirmedAt: {
      type: Date,
      default: null,
    },
    metadata: {
      title: { type: String, trim: true, maxlength: 200, default: "" },
      artist: { type: String, trim: true, maxlength: 200, default: "" },
      album: { type: String, trim: true, maxlength: 200, default: "" },
      genre: { type: String, trim: true, maxlength: 100, default: "General" },
      description: { type: String, trim: true, maxlength: 2000, default: "" },
      tags: [{ type: String, trim: true, maxlength: 50 }],
      visibility: { type: String, enum: ["public", "private"], default: "public" },
      allowDownload: { type: Boolean, default: true },
      artworkUrl: { type: String, trim: true, maxlength: 2048, default: "" },
    },
    songId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
      default: null,
    },
    storageKey: {
      type: String,
      default: "",
    },
    coverArtKey: {
      type: String,
      default: "",
    },
    errorCode: {
      type: String,
      default: "",
    },
    errorMessage: {
      type: String,
      default: "",
    },
    attempts: {
      type: Number,
      default: 0,
    },
    recoverable: {
      type: Boolean,
      default: false,
    },
    startedAt: {
      type: Date,
      default: null,
    },
    completedAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

musicImportJobSchema.index({ batchId: 1, createdAt: 1 });
musicImportJobSchema.index({ status: 1, updatedAt: -1 });
musicImportJobSchema.index({ batchId: 1, canonicalSourceId: 1 });

export default mongoose.models.MusicImportJob ||
  mongoose.model("MusicImportJob", musicImportJobSchema);
