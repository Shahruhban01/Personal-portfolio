import { once } from "node:events";

/**
 * Standard PKZIP CRC-32 table (IEEE 802.3 polynomial 0xEDB88320)
 */
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

function updateCrc32(crc, chunk) {
  let c = crc ^ 0xffffffff;
  for (let i = 0; i < chunk.length; i++) {
    c = CRC32_TABLE[(c ^ chunk[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function toDosTimeDate(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  const month = date.getMonth() + 1;
  const day = date.getDate();
  const hours = date.getHours();
  const minutes = date.getMinutes();
  const seconds = Math.floor(date.getSeconds() / 2);

  const dosTime = (hours << 11) | (minutes << 5) | seconds;
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  return { dosTime, dosDate };
}

/**
 * Zero-dependency streaming ZIP writer using STORE (compression method 0) + Data Descriptor (bit 3) + UTF-8 (bit 11).
 * Ideal for audio files (.mp3/.aac/.m4a/.flac/.ogg) which are already compressed:
 * - Zero disk temp files
 * - Near-zero RAM (~1 chunk buffer)
 * - Immediate Time-To-First-Byte (streams R2 chunks directly to HTTP response)
 */
export class StreamingZipWriter {
  constructor(writable) {
    this.dest = writable;
    this.offset = 0;
    this.entries = [];
    this.closed = false;
  }

  async _writeBuffer(buf) {
    if (this.dest.destroyed || this.dest.writableEnded) {
      throw new Error("Destination stream closed.");
    }
    this.offset += buf.length;
    const ok = this.dest.write(buf);
    if (!ok) {
      await once(this.dest, "drain");
    }
  }

  async appendStream(filename, readableStream, modDate = new Date()) {
    if (this.closed) throw new Error("ZIP archive is already finalized.");

    const nameBuf = Buffer.from(filename, "utf8");
    const { dosTime, dosDate } = toDosTimeDate(modDate);
    const localHeaderOffset = this.offset;

    // General purpose flag: bit 3 (0x0008 Data Descriptor) | bit 11 (0x0800 UTF-8 filename)
    const flags = 0x0808;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4);         // Version needed (2.0)
    localHeader.writeUInt16LE(flags, 6);      // Flags
    localHeader.writeUInt16LE(0, 8);          // Compression method: 0 (STORE)
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(0, 14);         // CRC-32 (in descriptor)
    localHeader.writeUInt32LE(0, 18);         // Compressed size (in descriptor)
    localHeader.writeUInt32LE(0, 22);         // Uncompressed size (in descriptor)
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);         // Extra field length

    await this._writeBuffer(localHeader);
    await this._writeBuffer(nameBuf);

    let crc = 0;
    let size = 0;

    for await (const rawChunk of readableStream) {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) continue;
      crc = updateCrc32(crc, chunk);
      size += chunk.length;
      await this._writeBuffer(chunk);
    }

    // Write 16-byte Data Descriptor
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0);
    descriptor.writeUInt32LE(crc >>> 0, 4);
    descriptor.writeUInt32LE(size >>> 0, 8);
    descriptor.writeUInt32LE(size >>> 0, 12);
    await this._writeBuffer(descriptor);

    this.entries.push({
      nameBuf,
      flags,
      dosTime,
      dosDate,
      crc: crc >>> 0,
      size: size >>> 0,
      localHeaderOffset: localHeaderOffset >>> 0,
    });
  }

  async finalize() {
    if (this.closed) return;
    this.closed = true;

    const cdOffset = this.offset >>> 0;
    let cdSize = 0;

    for (const entry of this.entries) {
      const cdHeader = Buffer.alloc(46);
      cdHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
      cdHeader.writeUInt16LE(20, 4);         // Version made by
      cdHeader.writeUInt16LE(20, 6);         // Version needed
      cdHeader.writeUInt16LE(entry.flags, 8);
      cdHeader.writeUInt16LE(0, 10);         // Method: STORE
      cdHeader.writeUInt16LE(entry.dosTime, 12);
      cdHeader.writeUInt16LE(entry.dosDate, 14);
      cdHeader.writeUInt32LE(entry.crc, 16);
      cdHeader.writeUInt32LE(entry.size, 20);
      cdHeader.writeUInt32LE(entry.size, 24);
      cdHeader.writeUInt16LE(entry.nameBuf.length, 28);
      cdHeader.writeUInt16LE(0, 30);         // Extra len
      cdHeader.writeUInt16LE(0, 32);         // Comment len
      cdHeader.writeUInt16LE(0, 34);         // Disk number start
      cdHeader.writeUInt16LE(0, 36);         // Internal attrs
      cdHeader.writeUInt32LE(0, 38);         // External attrs
      cdHeader.writeUInt32LE(entry.localHeaderOffset, 42);

      cdSize += cdHeader.length + entry.nameBuf.length;
      await this._writeBuffer(cdHeader);
      await this._writeBuffer(entry.nameBuf);
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);              // End of central dir signature
    eocd.writeUInt16LE(0, 4);                       // Disk number
    eocd.writeUInt16LE(0, 6);                       // Start disk
    eocd.writeUInt16LE(this.entries.length, 8);     // Entries on disk
    eocd.writeUInt16LE(this.entries.length, 10);    // Total entries
    eocd.writeUInt32LE(cdSize >>> 0, 12);
    eocd.writeUInt32LE(cdOffset >>> 0, 16);
    eocd.writeUInt16LE(0, 20);                      // Comment len

    await this._writeBuffer(eocd);
    this.dest.end();
  }
}
