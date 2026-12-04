import mongoose from "mongoose";

const songSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    artist: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
      default: "Unknown Artist",
    },
    album: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
    genre: {
      type: String,
      trim: true,
      maxlength: 100,
      default: "General",
    },
    description: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    tags: [
      {
        type: String,
        trim: true,
        maxlength: 50,
      },
    ],
    duration: {
      type: Number,
      default: 0,
    },
    format: {
      type: String,
      trim: true,
      lowercase: true,
      default: "mp3",
    },
    bitrate: {
      type: Number,
      default: 0,
    },
    sampleRate: {
      type: Number,
      default: 0,
    },
    fileSize: {
      type: Number,
      required: true,
      default: 0,
    },
    storageKey: {
      type: String,
      required: true,
      unique: true,
    },
    storageUrl: {
      type: String,
      default: "",
    },
    coverArtKey: {
      type: String,
      default: "",
    },
    coverArtUrl: {
      type: String,
      default: "",
    },
    visibility: {
      type: String,
      enum: ["public", "private"],
      default: "public",
      index: true,
    },
    allowDownload: {
      type: Boolean,
      default: true,
      index: true,
    },
    releaseDate: {
      type: Date,
      default: null,
    },
    playCount: {
      type: Number,
      default: 0,
    },
    qualifiedPlayCount: {
      type: Number,
      default: 0,
      index: true,
    },
    fullPlayCount: {
      type: Number,
      default: 0,
    },
    partialPlayCount: {
      type: Number,
      default: 0,
    },
    uniqueListenerCount: {
      type: Number,
      default: 0,
    },
    totalListenSeconds: {
      type: Number,
      default: 0,
    },
    likeCount: {
      type: Number,
      default: 0,
      index: true,
    },
    downloadCount: {
      type: Number,
      default: 0,
    },
    playlistAddCount: {
      type: Number,
      default: 0,
    },
    folderAddCount: {
      type: Number,
      default: 0,
    },
    sourceType: {
      type: String,
      enum: ["upload", "url_import", "youtube_authorized"],
      default: "upload",
    },
    sourceUrl: {
      type: String,
      trim: true,
      maxlength: 2048,
      default: "",
    },
    canonicalSourceId: {
      type: String,
      trim: true,
      maxlength: 2048,
      default: "",
    },
    sourceChecksum: {
      type: String,
      trim: true,
      default: "",
    },
    fileChecksum: {
      type: String,
      trim: true,
      default: "",
    },
    importedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

songSchema.index({ title: "text", artist: "text", album: "text", genre: "text" });
songSchema.index({ visibility: 1, createdAt: -1 });
songSchema.index({ visibility: 1, genre: 1 });
songSchema.index({ visibility: 1, artist: 1 });
songSchema.index({ visibility: 1, album: 1 });
songSchema.index({ visibility: 1, playCount: -1 });
songSchema.index({ visibility: 1, likeCount: -1 });
songSchema.index({ visibility: 1, qualifiedPlayCount: -1 });
songSchema.index({ visibility: 1, duration: -1 });
songSchema.index({ visibility: 1, allowDownload: 1 });
songSchema.index(
  { canonicalSourceId: 1 },
  { partialFilterExpression: { canonicalSourceId: { $type: "string", $gt: "" } } }
);
songSchema.index(
  { fileChecksum: 1 },
  { partialFilterExpression: { fileChecksum: { $type: "string", $gt: "" } } }
);
songSchema.index(
  { sourceChecksum: 1 },
  { partialFilterExpression: { sourceChecksum: { $type: "string", $gt: "" } } }
);

export default mongoose.models.Song || mongoose.model("Song", songSchema);

