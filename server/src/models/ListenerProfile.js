import mongoose from "mongoose";

const listenerProfileSchema = new mongoose.Schema(
  {
    publicId: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    secretHash: {
      type: String,
      required: true,
    },
    displayName: {
      type: String,
      trim: true,
      maxlength: 80,
      default: "Music Listener",
    },
    recentHistory: [
      {
        song: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Song",
          required: true,
        },
        playedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    preferences: {
      volume: { type: Number, min: 0, max: 1, default: 0.85 },
      isMuted: { type: Boolean, default: false },
      playbackRate: { type: Number, min: 0.5, max: 2.5, default: 1.0 },
      repeatMode: { type: String, enum: ["off", "all", "one"], default: "off" },
      isShuffle: { type: Boolean, default: false },
      defaultSort: { type: String, default: "newest" },
      theme: { type: String, enum: ["light", "dark", "system"], default: "system" },
    },
    queueState: {
      songIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Song" }],
      currentIndex: { type: Number, default: -1 },
      currentTime: { type: Number, default: 0 },
      updatedAt: { type: Date, default: null },
    },
    upgradedAccount: {
      emailHash: { type: String, default: "" },
      provider: { type: String, default: "" },
      linkedAt: { type: Date, default: null },
    },
    lastActiveAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
  },
  { timestamps: true }
);

export default mongoose.models.ListenerProfile ||
  mongoose.model("ListenerProfile", listenerProfileSchema);
