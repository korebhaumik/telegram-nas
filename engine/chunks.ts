/**
 * Stored chunks. Format 1 seals a whole chunk as one unit. Format 2 seals each 1 MiB segment on its own,
 * with the chunk's nonce XORed with the segment index, and authenticates the index and a last-segment flag.
 * So a segment can't be moved or dropped, and a reader can check and release one at a time.
 */
import { createHash } from "node:crypto";
import { type Bytes, NONCE_BYTES, open, sealParts, TAG_BYTES } from "./crypto";

export const SINGLE = 1, SEGMENTED = 2;
export const SEGMENT_BYTES = 1024 * 1024;
const PREFIX = Buffer.from("tgnas-chunk-v2");

export interface Chunk {
  chunk_index: number;
  tg_file_id: string;
  tg_message_id: number | null;
  plaintext_size: number;
  encrypted_size: number;
  iv: Bytes;
  tag: Bytes;
  sha256_hash: string;
  format_version: number;
}

export interface Span {
  plainStart: number;
  plainLength: number;
  sealedStart: number;
  sealedLength: number;
}

export const segmentCount = (plainSize: number): number => Math.max(1, Math.ceil(plainSize / SEGMENT_BYTES));
export const sealedSize = (plainSize: number): number => plainSize + TAG_BYTES * segmentCount(plainSize);

export function segmentSpan(index: number, plainSize: number): Span {
  const plainStart = index * SEGMENT_BYTES, plainLength = Math.min(SEGMENT_BYTES, plainSize - plainStart);
  return { plainStart, plainLength, sealedStart: plainStart + index * TAG_BYTES, sealedLength: plainLength + TAG_BYTES };
}

function segmentNonce(base: Bytes, index: number): Buffer {
  const nonce = Buffer.from(base);
  nonce.writeUInt32BE((nonce.readUInt32BE(8) ^ index) >>> 0, 8);
  return nonce;
}

function segmentLabel(index: number, final: boolean): Buffer {
  const label = Buffer.alloc(PREFIX.length + 5);
  PREFIX.copy(label);
  label.writeUInt32BE(index, PREFIX.length);
  label[PREFIX.length + 4] = final ? 1 : 0;
  return label;
}

export function sealSegment(key: Bytes, base: Bytes, index: number, plainSize: number, plain: Bytes): { body: Bytes; tag: Bytes } {
  if (plain.length !== segmentSpan(index, plainSize).plainLength) throw new Error("Segment length mismatch");
  return sealParts(key, segmentNonce(base, index), plain, segmentLabel(index, index === segmentCount(plainSize) - 1));
}

export function openSegment(key: Bytes, base: Bytes, index: number, plainSize: number, sealed: Bytes): Buffer {
  if (sealed.length !== segmentSpan(index, plainSize).sealedLength) throw new Error("Segment length mismatch");
  return open(key, segmentNonce(base, index), sealed, segmentLabel(index, index === segmentCount(plainSize) - 1));
}

/** Checks and decrypts a whole format-1 chunk. An empty key marks a plaintext vault, where only the hash protects. */
export function openSingle(chunk: Chunk, payload: Bytes, key: Bytes): Bytes {
  if (payload.length !== chunk.encrypted_size) throw new Error("Chunk size mismatch");
  const plain = !key.length && chunk.iv.every((byte) => byte === 0) ? payload : open(key, chunk.iv, payload);
  if (plain.length !== chunk.plaintext_size || createHash("sha256").update(plain).digest("hex") !== chunk.sha256_hash) {
    throw new Error("Chunk size or hash mismatch");
  }
  return plain;
}

/** Whether the records describe one complete file. */
export function isCompleteFile(size: number, chunks: Chunk[]): boolean {
  return size >= 0 && chunks.reduce((total, chunk) => total + chunk.plaintext_size, 0) === size && chunks.every((chunk, index) =>
    chunk.chunk_index === index && chunk.plaintext_size > 0 && chunk.encrypted_size > 0 && Boolean(chunk.tg_file_id)
    && chunk.iv.length === NONCE_BYTES && chunk.tag.length === TAG_BYTES
    && (chunk.format_version === SINGLE || (chunk.format_version === SEGMENTED && chunk.encrypted_size === sealedSize(chunk.plaintext_size))));
}
