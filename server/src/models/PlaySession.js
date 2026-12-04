import mongoose from "mongoose";

const playSessionSchema = new mongoose.Schema(
  {
    clientSessionKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
      trim: true,
    },
    songId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
      required: true,
      index: true,
    },
    listenerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ListenerProfile",
      default: null,
      index: true,
    },
    listenerKey: {
      type: String,
      required: true,
      index: true,
    },
    ipHash: {
      type: String,
      default: "",
      index: true,
    },
    startedAt: {
      type: Date,
      default: Date.now,
      index: true,
    },
    lastHeartbeatAt: {
      type: Date,
      default: Date.now,
    },
    lastSeq: {
      type: Number,
      default: 0,
    },
    accumulatedSeconds: {
      type: Number,
      default: 0,
      min: 0,
    },
    songDuration: {
      type: Number,
      default: 0,
      min: 0,
    },
    playbackRate: {
      type: Number,
      default: 1.0,
    },
    isQualified: {
      type: Boolean,
      default: false,
      index: true,
    },
    isFullPlay: {
      type: Boolean,
      default: false,
      index: true,
    },
    status: {
      type: String,
      enum: ["started", "qualified", "full"],
      default: "started",
      index: true,
    },
  },
  { timestamps: true }
);

playSessionSchema.index({ songId: 1, startedAt: -1 });
playSessionSchema.index({ startedAt: -1 });
playSessionSchema.index({ listenerKey: 1, songId: 1, startedAt: -1 });

export default mongoose.models.PlaySession ||
  mongoose.model("PlaySession", playSessionSchema);
