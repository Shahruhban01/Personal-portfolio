import mongoose from "mongoose";

const songRequestSchema = new mongoose.Schema(
  {
    songName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    artistName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    albumName: {
      type: String,
      trim: true,
      maxlength: 200,
      default: "",
    },
    message: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: "",
    },
    normalizedKey: {
      type: String,
      required: true,
      index: true,
    },
    requesterId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ListenerProfile",
      default: null,
      index: true,
    },
    requesterIpHash: {
      type: String,
      default: "",
      index: true,
    },
    status: {
      type: String,
      enum: ["pending", "reviewing", "accepted", "rejected", "added"],
      default: "pending",
      index: true,
    },
    adminNotes: {
      type: String,
      trim: true,
      maxlength: 2000,
      default: "",
      select: false,
    },
    upvoteCount: {
      type: Number,
      default: 1,
      min: 1,
    },
    upvoterIds: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "ListenerProfile",
      },
    ],
    linkedSongId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
      default: null,
    },
  },
  { timestamps: true }
);

songRequestSchema.index({ createdAt: -1 });
songRequestSchema.index({ status: 1, createdAt: -1 });
songRequestSchema.index({ normalizedKey: 1, status: 1 });

export default mongoose.models.SongRequest ||
  mongoose.model("SongRequest", songRequestSchema);
