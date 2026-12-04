import mongoose from "mongoose";

const downloadTicketSchema = new mongoose.Schema({
  ticketId: {
    type: String,
    required: true,
    unique: true,
    index: true,
  },
  type: {
    type: String,
    enum: ["single", "zip"],
    required: true,
  },
  songIds: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Song",
    },
  ],
  archiveName: {
    type: String,
    default: "music-collection.zip",
  },
  totalBytes: {
    type: Number,
    default: 0,
  },
  expiresAt: {
    type: Date,
    required: true,
    index: { expires: 0 },
  },
});

export default mongoose.models.DownloadTicket ||
  mongoose.model("DownloadTicket", downloadTicketSchema);
