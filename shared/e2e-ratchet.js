// End-to-end encryption v1: the Double Ratchet between two devices, and the file
// encryption for photos and voice messages. Pure functions over WebCrypto, with no storage
// and no network: the browser app (e2e-messages.js) and the node tests
// (tests/js/e2e-ratchet.test.mjs) both use this file as it is.
//
// The construction follows Signal's Double Ratchet specification (and the blueprint in the
// home dashboard's Designs → "Double Ratchet"):
//
//   - KDF chains. The root chain: KDF_RK(rk, dh) = HKDF-SHA256(salt = rk, ikm = dh) -> a new
//     root key and a chain key. A sending or receiving chain: KDF_CK(ck) = HMAC-SHA256(ck,
//     0x01) is the message key, HMAC-SHA256(ck, 0x02) the next chain key.
//   - The DH ratchet. Each time the other side's ratchet public key changes (a change of
//     turn), the receiver derives a receiving chain from DH(my ratchet key, their new key),
//     makes a new ratchet key pair and derives a sending chain from DH(new key, their key).
//     Keys are ECDH on P-256 (built into every browser), private halves non-exportable.
//   - Message keys. Each message key is used once: HKDF expands it into an AES-256-GCM key
//     and nonce. The header (ratchet public key, PN, N) travels in the clear and is
//     authenticated as associated data, together with who sends to whom and in which
//     conversation.
//   - Skipped message keys. A message that arrives after later ones finds its key kept
//     from when the later one was opened: at most MAX_SKIP per step, MAX_SKIPPED_KEYS in all
//     per session, each kept SKIPPED_KEY_MAX_AGE_MS at most.
//
// The session start (v1): the initiator makes an ephemeral key EK and derives the first
// root key from DH(EK, IK_them) and DH(IK_me, IK_them), the two devices' long-term ECDH
// identity keys, with HKDF and a domain-separation label (initialRootKey). That is X3DH
// without prekeys: the responder's identity key stands in for its signed prekey (it is
// also the responder's first ratchet key) and there is no one-time prekey. The inputs are
// named and ordered, so later versions add prekeys and ML-KEM shared secrets as more inputs.

export const ENVELOPE_VERSION = 1;
export const MAX_SKIP = 1000;
export const MAX_SKIPPED_KEYS = 1000;
export const SKIPPED_KEY_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const ROOT_LABEL = "BananaChat e2e v1 session root";
const RATCHET_LABEL = "BananaChat e2e v1 ratchet";
const MESSAGE_LABEL = "BananaChat e2e v1 message key";
const AD_LABEL = "BananaChat e2e v1 message";
const FILE_LABEL = "BananaChat e2e v1 file";
const ECDH = { name: "ECDH", namedCurve: "P-256" };
const PUBLIC_KEY_BYTES = 65;
const UINT32_LIMIT = 2 ** 32;

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();


// ---------- keys ----------

// A new ratchet (or ephemeral) key pair: the private half can be used, never read.
export async function generateKeyPair() {
  const pair = await subtle.generateKey(ECDH, false, ["deriveBits"]);

  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await subtle.exportKey("raw", pair.publicKey)) };
}


export async function dh(privateKey, theirPublicKey) {
  checkPublicKey(theirPublicKey);

  const theirs = await subtle.importKey("raw", theirPublicKey, ECDH, false, []);

  return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: theirs }, privateKey, 256));
}


// ---------- KDFs ----------

export async function hkdf(inputKeyMaterial, salt, info, length) {
  const key = await subtle.importKey("raw", inputKeyMaterial, "HKDF", false, ["deriveBits"]);
  const bits = await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info: encoder.encode(info) }, key, length * 8);

  return new Uint8Array(bits);
}


async function hmac(key, byte) {
  const macKey = await subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

  return new Uint8Array(await subtle.sign("HMAC", macKey, new Uint8Array([byte])));
}


// KDF_RK: the root key salts HKDF over the DH output -> [new root key, chain key].
export async function kdfRoot(rootKey, dhOutput) {
  const output = await hkdf(dhOutput, rootKey, RATCHET_LABEL, 64);

  return [output.slice(0, 32), output.slice(32)];
}


// KDF_CK: -> [next chain key, message key].
export async function kdfChain(chainKey) {
  return [await hmac(chainKey, 0x02), await hmac(chainKey, 0x01)];
}


// The first root key of a session, from named inputs in a fixed order. The names are part
// of the label, so two versions with different inputs can never derive the same key.
export async function initialRootKey(namedInputs) {
  const material = concat(...namedInputs.flatMap(([name, bytes]) => [lengthPrefixed(encoder.encode(name)), lengthPrefixed(bytes)]));
  const label = `${ROOT_LABEL}: ${namedInputs.map(([name]) => name).join(" + ")}`;

  return hkdf(material, new Uint8Array(32), label, 32);
}


// ---------- starting a session ----------

// The device that sends first. `me.privateKey` / `me.publicKey` is this device's identity
// key; `theirIdentityKey` the other device's public identity key (from the server's list).
export async function startAsInitiator(me, theirIdentityKey) {
  const ephemeral = await generateKeyPair();
  const rootKey = await initialRootKey([
    ["dh_ephemeral_identity", await dh(ephemeral.privateKey, theirIdentityKey)],
    ["dh_identity_identity", await dh(me.privateKey, theirIdentityKey)],
  ]);

  // RatchetInitAlice: the responder's identity key is its first ratchet key.
  const sendingKeyPair = await generateKeyPair();
  const [nextRootKey, sendingChainKey] = await kdfRoot(rootKey, await dh(sendingKeyPair.privateKey, theirIdentityKey));

  return {
    v: ENVELOPE_VERSION,
    role: "initiator",
    ephemeralKey: ephemeral.publicKey,   // sent in every header until the other side answers
    answered: false,
    sendingKeyPair,
    theirRatchetKey: theirIdentityKey,
    rootKey: nextRootKey,
    sendingChainKey,
    receivingChainKey: null,
    sent: 0,
    received: 0,
    previousChainLength: 0,
    skipped: [],
  };
}


// The device that receives the first message of a session (its header carries `ek`).
export async function startAsResponder(me, theirIdentityKey, ephemeralKey) {
  const rootKey = await initialRootKey([
    ["dh_ephemeral_identity", await dh(me.privateKey, ephemeralKey)],
    ["dh_identity_identity", await dh(me.privateKey, theirIdentityKey)],
  ]);

  // RatchetInitBob: this device's identity key pair is its first ratchet key pair.
  return {
    v: ENVELOPE_VERSION,
    role: "responder",
    ephemeralKey,                        // which session start this is (later headers repeat it)
    answered: true,
    sendingKeyPair: { privateKey: me.privateKey, publicKey: me.publicKey },
    theirRatchetKey: null,
    rootKey,
    sendingChainKey: null,
    receivingChainKey: null,
    sent: 0,
    received: 0,
    previousChainLength: 0,
    skipped: [],
  };
}


// ---------- encrypting and decrypting ----------

// Returns { state, header, ciphertext }; the given state is never changed (the caller keeps
// the new one only once it is safely stored).
export async function ratchetEncrypt(given, plaintext, associatedData) {
  if (!given.sendingChainKey) throw new Error("this session cannot send before it has received");

  const state = copyState(given);
  const [nextChainKey, messageKey] = await kdfChain(state.sendingChainKey);
  const header = { dh: state.sendingKeyPair.publicKey, pn: state.previousChainLength, n: state.sent };

  if (!state.answered) header.ek = state.ephemeralKey;

  state.sendingChainKey = nextChainKey;
  state.sent += 1;

  const ciphertext = await sealWithMessageKey(messageKey, plaintext, concat(associatedData, encodeHeader(header)));

  return { state, header, ciphertext };
}


// Returns { state, plaintext }, or throws (and the given state stays as it was): a
// tampered message, a wrong key, or too many skipped messages.
export async function ratchetDecrypt(given, header, ciphertext, associatedData, now = Date.now()) {
  checkHeader(header);

  const state = copyState(given);
  const fullAssociatedData = concat(associatedData, encodeHeader(header));
  const skippedIndex = state.skipped.findIndex((entry) => equalBytes(entry.dh, header.dh) && entry.n === header.n);

  if (skippedIndex >= 0) {
    const [entry] = state.skipped.splice(skippedIndex, 1);
    const plaintext = await openWithMessageKey(entry.messageKey, ciphertext, fullAssociatedData);

    return { state: answered(state), plaintext };
  }

  if (!state.theirRatchetKey || !equalBytes(header.dh, state.theirRatchetKey)) {
    await skipMessageKeys(state, header.pn, now);
    await dhRatchet(state, header);
  }

  await skipMessageKeys(state, header.n, now);

  const [nextChainKey, messageKey] = await kdfChain(state.receivingChainKey);
  state.receivingChainKey = nextChainKey;
  state.received += 1;

  const plaintext = await openWithMessageKey(messageKey, ciphertext, fullAssociatedData);

  pruneSkipped(state, now);

  return { state: answered(state), plaintext };
}


async function skipMessageKeys(state, until, now) {
  if (state.received + MAX_SKIP < until) throw new Error("too many skipped messages");

  if (!state.receivingChainKey) return;

  while (state.received < until) {
    const [nextChainKey, messageKey] = await kdfChain(state.receivingChainKey);

    state.skipped.push({ dh: state.theirRatchetKey, n: state.received, messageKey, at: now });
    state.receivingChainKey = nextChainKey;
    state.received += 1;
  }
}


async function dhRatchet(state, header) {
  state.previousChainLength = state.sent;
  state.sent = 0;
  state.received = 0;
  state.theirRatchetKey = header.dh;

  [state.rootKey, state.receivingChainKey] = await kdfRoot(state.rootKey, await dh(state.sendingKeyPair.privateKey, state.theirRatchetKey));

  state.sendingKeyPair = await generateKeyPair();

  [state.rootKey, state.sendingChainKey] = await kdfRoot(state.rootKey, await dh(state.sendingKeyPair.privateKey, state.theirRatchetKey));
}


// The oldest skipped keys go first once there are too many, and any older than the limit.
function pruneSkipped(state, now) {
  state.skipped = state.skipped.filter((entry) => now - entry.at <= SKIPPED_KEY_MAX_AGE_MS);

  if (state.skipped.length > MAX_SKIPPED_KEYS) state.skipped = state.skipped.slice(state.skipped.length - MAX_SKIPPED_KEYS);
}


// Anything received on a session means the other side has it: the initiator stops
// repeating the session start in its headers.
function answered(state) {
  state.answered = true;

  return state;
}


export function copyState(state) {
  return { ...state, skipped: [...state.skipped] };
}


async function messageKeyMaterial(messageKey) {
  const material = await hkdf(messageKey, new Uint8Array(32), MESSAGE_LABEL, 44);
  const key = await subtle.importKey("raw", material.slice(0, 32), "AES-GCM", false, ["encrypt", "decrypt"]);

  return { key, iv: material.slice(32) };
}


async function sealWithMessageKey(messageKey, plaintext, associatedData) {
  const { key, iv } = await messageKeyMaterial(messageKey);

  return new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: associatedData }, key, plaintext));
}


async function openWithMessageKey(messageKey, ciphertext, associatedData) {
  const { key, iv } = await messageKeyMaterial(messageKey);

  try {
    return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: associatedData }, key, ciphertext));
  } catch {
    throw new Error("the message failed its integrity check");
  }
}


// ---------- what is authenticated with every message ----------

// Who sends to whom, with which identity keys, in which conversation: a message cannot be
// replayed to another device or moved to another conversation without failing to open.
export function associatedData({ senderDevice, recipientDevice, senderIdentityKey, recipientIdentityKey, conversationId }) {
  return concat(
    lengthPrefixed(encoder.encode(AD_LABEL)),
    lengthPrefixed(encoder.encode(senderDevice)),
    lengthPrefixed(encoder.encode(recipientDevice)),
    lengthPrefixed(senderIdentityKey),
    lengthPrefixed(recipientIdentityKey),
    lengthPrefixed(encoder.encode(conversationId)),
  );
}


export function encodeHeader(header) {
  return concat(header.dh, uint32(header.pn), uint32(header.n), header.ek ? concat(new Uint8Array([1]), header.ek) : new Uint8Array([0]));
}


function checkHeader(header) {
  checkPublicKey(header.dh);

  if (header.ek) checkPublicKey(header.ek);

  for (const counter of [header.pn, header.n]) {
    if (!Number.isInteger(counter) || counter < 0 || counter >= UINT32_LIMIT) throw new Error("a header counter is out of range");
  }
}


function checkPublicKey(key) {
  if (!(key instanceof Uint8Array) || key.length !== PUBLIC_KEY_BYTES || key[0] !== 4) throw new Error("not an uncompressed P-256 public key");
}


// ---------- the envelope: one entry per recipient device ----------

// The header in the form the envelope carries (base64url text).
export function headerToWire(header) {
  const wire = { dh: toBase64Url(header.dh), pn: header.pn, n: header.n };

  if (header.ek) wire.ek = toBase64Url(header.ek);

  return wire;
}


export function headerFromWire(wire) {
  if (!wire || typeof wire !== "object") throw new Error("the header is missing");

  const header = { dh: fromBase64Url(wire.dh), pn: wire.pn, n: wire.n };

  if (wire.ek) header.ek = fromBase64Url(wire.ek);

  checkHeader(header);

  return header;
}


// envelope: { v, from_device, to: { device id: { h, ct } } }. Returns this device's entry,
// or throws with the reason (a reason is all a diagnostics row ever records).
export function entryFor(envelope, myDeviceId) {
  if (!envelope || typeof envelope !== "object") throw new EnvelopeError("no envelope");
  if (envelope.v !== ENVELOPE_VERSION) throw new EnvelopeError(`unknown envelope version ${envelope.v}`);

  const entry = envelope.to?.[myDeviceId];

  if (!entry) throw new EnvelopeError("not encrypted for this device");

  return { header: headerFromWire(entry.h), ciphertext: fromBase64Url(entry.ct) };
}


export class EnvelopeError extends Error {}


// ---------- files (photos, voice messages) ----------

// A random AES-256-GCM key and nonce per file; the storage gets only the ciphertext. The
// key, the nonce and the SHA-256 of the ciphertext travel inside the encrypted message.
export async function encryptFile(bytes) {
  const rawKey = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const nonce = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await subtle.importKey("raw", rawKey, "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: encoder.encode(FILE_LABEL) }, key, bytes));
  const sha256 = new Uint8Array(await subtle.digest("SHA-256", ciphertext));

  return { ciphertext, key: rawKey, nonce, sha256 };
}


// Checks the downloaded ciphertext is the one the sender meant (its hash), then opens it.
export async function decryptFile(ciphertext, { key, nonce, sha256 }) {
  const digest = new Uint8Array(await subtle.digest("SHA-256", ciphertext));

  if (!equalBytes(digest, sha256)) throw new Error("the file is not the one that was sent");

  const fileKey = await subtle.importKey("raw", key, "AES-GCM", false, ["decrypt"]);

  try {
    return new Uint8Array(await subtle.decrypt({ name: "AES-GCM", iv: nonce, additionalData: encoder.encode(FILE_LABEL) }, fileKey, ciphertext));
  } catch {
    throw new Error("the file failed its integrity check");
  }
}


// ---------- bytes ----------

export function concat(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let offset = 0;

  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }

  return joined;
}


export function lengthPrefixed(bytes) {
  return concat(uint32(bytes.length), bytes);
}


function uint32(value) {
  const bytes = new Uint8Array(4);

  new DataView(bytes.buffer).setUint32(0, value);

  return bytes;
}


export function equalBytes(first, second) {
  if (!first || !second || first.length !== second.length) return false;

  let difference = 0;

  for (let index = 0; index < first.length; index += 1) difference |= first[index] ^ second[index];

  return difference === 0;
}


export function toBase64Url(bytes) {
  let text = "";

  for (let start = 0; start < bytes.length; start += 0x8000) text += String.fromCharCode(...bytes.subarray(start, start + 0x8000));

  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}


export function fromBase64Url(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("not base64url");

  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (text.length % 4)) % 4));

  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
