import mongoose from "mongoose";

const songLikeSchema = new mongoose.Schema(
  {
    songId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
      required: true,
      index: true,
    },
    listenerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ListenerProfile",
      required: true,
      index: true,
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// Prevent duplicate likes from the same user identity at the DB level
songLikeSchema.index({ songId: 1, listenerId: 1 }, { unique: true });
songLikeSchema.index({ listenerId: 1, createdAt: -1 });

export default mongoose.models.SongLike || mongoose.model("SongLike", songLikeSchema);
