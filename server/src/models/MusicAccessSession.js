import mongoose from "mongoose";

const musicAccessSessionSchema = new mongoose.Schema(
  {
    sessionId: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    tokenHash: {
      type: String,
      required: true,
    },
    browserInstanceId: {
      type: String,
      required: true,
      index: true,
    },
    ipHash: {
      type: String,
      default: "",
    },
    userAgentSummary: {
      type: String,
      default: "",
      maxlength: 180,
    },
    listenerPublicId: {
      type: String,
      default: "",
      maxlength: 64,
    },
    listenerName: {
      type: String,
      default: "",
      maxlength: 80,
    },
    grantedAt: {
      type: Date,
      required: true,
    },
    expiresAt: {
      type: Date,
      required: true,
      index: true,
    },
    lastHeartbeatAt: {
      type: Date,
      required: true,
      index: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revokedReason: {
      type: String,
      default: "",
    },
    status: {
      type: String,
      enum: ["active", "expired", "revoked"],
      default: "active",
      index: true,
    },
  },
  { timestamps: true }
);

musicAccessSessionSchema.index({ status: 1, expiresAt: 1 });
musicAccessSessionSchema.index({ browserInstanceId: 1, status: 1 });

const musicAccessLockSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
  },
  lockedUntil: {
    type: Date,
    required: true,
  },
  ownerToken: {
    type: String,
    default: "",
  },
});

export const MusicAccessLock =
  mongoose.models.MusicAccessLock ||
  mongoose.model("MusicAccessLock", musicAccessLockSchema);

export default mongoose.models.MusicAccessSession ||
  mongoose.model("MusicAccessSession", musicAccessSessionSchema);
