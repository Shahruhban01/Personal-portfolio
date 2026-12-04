import mongoose from "mongoose";

const playlistSchema = new mongoose.Schema(
  {
    shareId: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
    },
    coverArtUrl: {
      type: String,
      default: "",
    },
    coverArtKey: {
      type: String,
      default: "",
    },
    songs: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Song",
      },
    ],
    totalDuration: {
      type: Number,
      default: 0,
    },
    playCount: {
      type: Number,
      default: 0,
    },
    visibility: {
      type: String,
      enum: ["public", "unlisted", "private"],
      default: "public",
      index: true,
    },
    ownerType: {
      type: String,
      enum: ["admin", "visitor"],
      default: "admin",
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ListenerProfile",
      default: null,
      index: true,
    },
    ownerName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "Ruhban Abdullah",
    },
  },
  {
    timestamps: true,
  }
);

playlistSchema.index({ visibility: 1, createdAt: -1 });
playlistSchema.index({ ownerId: 1, updatedAt: -1 });

export default mongoose.models.Playlist || mongoose.model("Playlist", playlistSchema);

