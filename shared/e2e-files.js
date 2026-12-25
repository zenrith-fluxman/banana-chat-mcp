// Files of any type, up to 100 MB, end-to-end encrypted: how one is sealed, opened and
// described inside a message. Photos and voice messages keep their own way (encryptFile in
// e2e-ratchet.js: one AES-GCM piece, all of it in memory). Shared by the app and the local
// MCP server; no browser API beyond WebCrypto and Blob.
//
// Sealed in pieces. One AES-GCM piece can only be opened with all of it in memory, twice
// (ciphertext and plaintext): 200 MB at once is more than a phone gives a web page. So the
// file is cut into pieces of PIECE_BYTES, each sealed by itself with AES-256-GCM, and never
// more than one piece is held in the page's memory:
//
//   key     random per file, never used for anything else
//   nonce   the file's 8 random bytes + the piece's number (never repeats under the key)
//   authenticated with each piece: a label, its number, how many pieces there are and the
//           file's whole size
//
// So a piece that was changed, moved, repeated, left out, or taken from another file does
// not open, and neither does a file cut short or made longer. `sha256` (the hash of the
// pieces' hashes) also holds the sender to one content for everybody. Nothing of a file is
// handed on before all of it has passed.
//
// In a message the file is `attachment` on a payload of kind "text", whose text starts with
// the line "📎 name (size)" and goes on with the caption. An app or MCP from before files
// ignores what it does not know, and so shows that line and the caption. This one shows
// the file, and as text only the caption (from `caption_at` on).

import * as ratchet from "./e2e-ratchet.js";
import { fileSizeText, safeFileName } from "./file-names.js";

export const MAX_FILE_BYTES = 100 * 1024 * 1024;     // limits.py's FILE_BYTES
export const PIECE_BYTES = 4 * 1024 * 1024;
export const MAX_FILES_IN_A_DRAFT = 5;
// A file drafted by the member's AI waits this long in the storage for "send" (the bucket
// sweeps e2e-uploads/ after a day).
export const DRAFTED_FILE_LASTS_MS = 24 * 60 * 60 * 1000;

const TAG_BYTES = 16;
const NONCE_START_BYTES = 8;
const SEAL_VERSION = 1;
const LABEL = new TextEncoder().encode("BananaChat e2e v1 file in pieces");
const { subtle } = globalThis.crypto;


// What arrived is not, to the last byte, what its sender sent.
export class DamagedFile extends Error {
  name = "DamagedFile";
}


// ---------- sealing ----------

// `read(start, end)` gives the file's bytes (a Uint8Array). Returns { ciphertext: a Blob,
// seal: what opens it again, for describeFile }.
export async function sealFileInPieces({ size, read, onProgress = () => {} }) {
  if (size > MAX_FILE_BYTES) throw new Error("the file is too large");

  const rawKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const nonceStart = globalThis.crypto.getRandomValues(new Uint8Array(NONCE_START_BYTES));
  const key = await subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  const sealed = [];
  const hashes = [];

  for (let index = 0; index < pieceCount(size); index += 1) {
    const { start, end } = pieceRange(index, size);
    const bytes = await read(start, end);

    if (bytes.length !== end - start) throw new Error("the file changed while it was read");

    const piece = new Uint8Array(await subtle.encrypt(pieceOptions(nonceStart, index, size), key, bytes));

    hashes.push(await sha256Of(piece));
    sealed.push(new Blob([piece]));
    onProgress(end / Math.max(size, 1));
  }

  return {
    ciphertext: new Blob(sealed, { type: "application/octet-stream" }),
    seal: {
      v: SEAL_VERSION,
      key: ratchet.toBase64Url(rawKey),
      nonce: ratchet.toBase64Url(nonceStart),
      sha256: ratchet.toBase64Url(await sha256Of(ratchet.concat(...hashes))),
    },
  };
}


export function sealedSize(size) {
  return size + pieceCount(size) * TAG_BYTES;
}


// ---------- opening ----------

// `reader` gives the ciphertext as it arrives (a ReadableStream's reader). Returns the file
// as a Blob of type `type`; throws, handing on nothing, unless every piece is in its place.
export async function openFileInPieces(reader, attachment, { type = "application/octet-stream", onProgress = () => {} } = {}) {
  const opened = [];

  await openEachPiece(reader, attachment, { onPiece: (piece) => opened.push(new Blob([piece])), onProgress });

  return new Blob(opened, { type });
}


// The same, one opened piece (a Uint8Array) at a time to `onPiece`, in order, for a caller
// that writes them to a disk. They are the file only once this returns: when it throws, the
// caller must throw away every piece it was given.
export async function openEachPiece(reader, attachment, { onPiece, onProgress = () => {} }) {
  const { size } = attachment;
  const nonceStart = ratchet.fromBase64Url(attachment.nonce);
  const key = await subtle.importKey("raw", ratchet.fromBase64Url(attachment.key), "AES-GCM", false, ["decrypt"]);
  const next = pieceReader(reader);
  const hashes = [];

  for (let index = 0; index < pieceCount(size); index += 1) {
    const { start, end } = pieceRange(index, size);
    const piece = await next(end - start + TAG_BYTES);

    hashes.push(await sha256Of(piece));
    await onPiece(new Uint8Array(await openPiece(key, pieceOptions(nonceStart, index, size), piece)));
    onProgress(end / Math.max(size, 1));
  }

  await next(0);

  if (!ratchet.equalBytes(await sha256Of(ratchet.concat(...hashes)), ratchet.fromBase64Url(attachment.sha256))) throw new DamagedFile("the file is not the one that was sent");
}


async function openPiece(key, options, piece) {
  try {
    return await subtle.decrypt(options, key, piece);
  } catch {
    throw new DamagedFile("the file failed its integrity check");
  }
}


// next(length): the stream's next `length` bytes, exactly. next(0): checks the stream ends here.
function pieceReader(reader) {
  let waiting = new Uint8Array(0);

  return async function next(length) {
    const piece = new Uint8Array(length);
    let filled = 0;

    while (filled < length) {
      if (waiting.length === 0) waiting = await arriving();
      if (!waiting) throw new DamagedFile("the file was cut short");

      const taken = waiting.subarray(0, length - filled);

      piece.set(taken, filled);
      filled += taken.length;
      waiting = waiting.subarray(taken.length);
    }

    if (length === 0) {
      while (waiting && waiting.length === 0) waiting = await arriving();

      if (waiting) throw new DamagedFile("the file is longer than it should be");
    }

    return piece;
  };


  async function arriving() {
    const { done, value } = await reader.read();

    return done ? null : value;
  }
}


// ---------- a piece ----------

// An empty file is one empty piece: its size, too, is authenticated.
function pieceCount(size) {
  return Math.max(1, Math.ceil(size / PIECE_BYTES));
}


function pieceRange(index, size) {
  return { start: index * PIECE_BYTES, end: Math.min(size, (index + 1) * PIECE_BYTES) };
}


function pieceOptions(nonceStart, index, size) {
  return {
    name: "AES-GCM",
    iv: ratchet.concat(nonceStart, uint32(index)),
    additionalData: ratchet.concat(ratchet.lengthPrefixed(LABEL), uint32(index), uint32(pieceCount(size)), uint32(size)),
  };
}


async function sha256Of(bytes) {
  return new Uint8Array(await subtle.digest("SHA-256", bytes));
}


function uint32(value) {
  const bytes = new Uint8Array(4);

  new DataView(bytes.buffer).setUint32(0, value);

  return bytes;
}


// ---------- inside a message ----------

// What travels of a file inside the encryption: `id` is its upload's.
export function describeFile({ id, name, size, seal }) {
  return { id, name: safeFileName(name), size, ...seal };
}


// The payload of a message carrying a file (see the top of this file for its shape).
export function filePayload({ attachment, caption = "", replyPreview = "" }) {
  const line = `📎 ${attachment.name} (${fileSizeText(attachment.size)})${caption ? "\n" : ""}`;

  return { kind: "text", text: `${line}${caption}`, caption_at: line.length, reply_preview: replyPreview, attachment };
}


// { attachment, caption } of an opened payload, or null when it carries no file. What a
// sender wrote is not trusted: the name is made safe, and a description that cannot be
// right is refused (the message then shows its text, like in an app from before files).
export function fileOfPayload(payload) {
  const attachment = checkedAttachment(payload?.attachment);

  if (!attachment) return null;

  const text = String(payload.text || "");
  const captionAt = Number.isInteger(payload.caption_at) && payload.caption_at >= 0 ? payload.caption_at : text.length;

  return { attachment, caption: text.slice(captionAt) };
}


export function checkedAttachment(described) {
  if (!described || typeof described !== "object" || described.v !== SEAL_VERSION) return null;

  const { id, name, size, key, nonce, sha256 } = described;

  if (typeof id !== "string" || !id || id.length > 64) return null;
  if (!Number.isInteger(size) || size < 0 || size > MAX_FILE_BYTES) return null;
  if (!isBase64Of(key, 32) || !isBase64Of(nonce, NONCE_START_BYTES) || !isBase64Of(sha256, 32)) return null;

  return { id, name: safeFileName(name), size, v: SEAL_VERSION, key, nonce, sha256 };
}


function isBase64Of(text, length) {
  try {
    return ratchet.fromBase64Url(text).length === length;
  } catch {
    return false;
  }
}


// The files of an AI draft ({ attachment, uploaded_at } each), at most MAX_FILES_IN_A_DRAFT.
export function filesOfDraft(files) {
  if (!Array.isArray(files)) return [];

  return files
    .slice(0, MAX_FILES_IN_A_DRAFT)
    .map((file) => ({ attachment: checkedAttachment(file?.attachment), uploaded_at: Number(file?.uploaded_at) || 0 }))
    .filter((file) => file.attachment);
}
