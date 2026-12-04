import mongoose from "mongoose";

const musicFolderSchema = new mongoose.Schema(
  {
    shareId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 120,
    },
    description: {
      type: String,
      trim: true,
      maxlength: 1500,
      default: "",
    },
    coverArtUrl: {
      type: String,
      trim: true,
      maxlength: 500,
      default: "",
    },
    songs: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Song",
      },
    ],
    songCount: {
      type: Number,
      default: 0,
    },
    totalDuration: {
      type: Number,
      default: 0,
    },
    visibility: {
      type: String,
      enum: ["public", "unlisted", "private"],
      default: "public",
      index: true,
    },
    ownerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ListenerProfile",
      required: true,
      index: true,
    },
    ownerName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "Listener",
    },
    playCount: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: true }
);

musicFolderSchema.index({ visibility: 1, updatedAt: -1 });
musicFolderSchema.index({ ownerId: 1, updatedAt: -1 });

export default mongoose.models.MusicFolder ||
  mongoose.model("MusicFolder", musicFolderSchema);
