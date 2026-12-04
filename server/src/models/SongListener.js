import mongoose from "mongoose";

const songListenerSchema = new mongoose.Schema(
  {
    songId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
      required: true,
      index: true,
    },
    listenerKey: {
      type: String,
      required: true,
      index: true,
    },
    firstListenedAt: {
      type: Date,
      default: Date.now,
    },
    lastListenedAt: {
      type: Date,
      default: Date.now,
    },
    totalSeconds: {
      type: Number,
      default: 0,
    },
  },
  { timestamps: false }
);

songListenerSchema.index({ songId: 1, listenerKey: 1 }, { unique: true });

export default mongoose.models.SongListener ||
  mongoose.model("SongListener", songListenerSchema);
