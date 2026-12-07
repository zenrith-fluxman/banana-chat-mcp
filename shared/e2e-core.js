// The session work of end-to-end encryption, shared by every kind of device: the browser
// app (e2e-messages.js, state in IndexedDB) and the local MCP server on a Mac (mcp-local/,
// state in an encrypted file). No storage, no network and no browser APIs of its own: each
// caller hands in
//
//   store     { withLock(work), readSessions(recordId), readPlaintext(id), save({ sessions, plaintexts }) }
//             withLock makes two steps on the same device take turns; save writes the new
//             sessions and the plaintexts in one go (all or nothing)
//   identity  { deviceId, privateKey, publicKey }: this device's long-term ECDH key
//   deviceById(id) -> the server's record of a device ({ device_id, email, ecdh_public }) or null
//
// Multi-device: one ratchet session per pair of devices (up to SESSIONS_KEPT_PER_DEVICE,
// most recently used first, as both sides may start one at once). A message is sealed
// separately for every recipient device; the envelope carries one entry per device.
//
// Kinds of payload (inside the encryption): "text", "photo", "voice" (chat messages),
// "transcript" (a voice message's automatic transcript, sealed by its sender's device) and
// "draft" (an AI draft for the member's own typing box: sealed only to the member's own
// devices, never shown as a chat message, accepted only from a device of the same member).

import * as ratchet from "./e2e-ratchet.js";

export const SESSIONS_KEPT_PER_DEVICE = 5;
export const MAX_RECIPIENT_DEVICES = 16;
export const DEVICE_SILENT_DAYS = 90;        // a device not seen for this long gets no new messages
export const PAYLOAD_VERSION = 1;
export const MESSAGE_KINDS = ["text", "photo", "voice"];
export const DRAFT_KIND = "draft";
export const MAX_DRAFT_LENGTH = 2000;


// ---------- opening ----------

// Opens one envelope's entry for this device (or, sent from this device, its own copy kept
// under ownCopyId). The payload is kept under `id`, as a message key is used only once:
// opening the same envelope again reads that copy.
export async function openEnvelope({ store, identity, envelope, conversationId, id, ownCopyId, deviceById }) {
  const known = await store.readPlaintext(id);

  if (known) return known.payload;

  if (!identity) throw new ratchet.EnvelopeError("this device has no keys");

  if (envelope?.from_device === identity.deviceId) return ownCopy(store, id, ownCopyId);

  const { header, ciphertext } = ratchet.entryFor(envelope, identity.deviceId);
  const sender = await deviceById(envelope.from_device);

  if (!sender) throw new Error("the sending device is unknown");

  return store.withLock(async () => {
    // Another tab (or process) may have opened it while this one waited for the lock.
    const openedMeanwhile = await store.readPlaintext(id);

    if (openedMeanwhile) return openedMeanwhile.payload;

    const senderKey = ratchet.fromBase64Url(sender.ecdh_public);
    const associatedData = ratchet.associatedData({
      senderDevice: sender.device_id,
      recipientDevice: identity.deviceId,
      senderIdentityKey: senderKey,
      recipientIdentityKey: identity.publicKey,
      conversationId,
    });
    const recordId = sessionRecordId(identity, sender.device_id);
    const sessions = await store.readSessions(recordId);
    const { state, plaintext } = await decryptWithSessions(identity, sessions, header, ciphertext, associatedData, senderKey);
    const payload = JSON.parse(new TextDecoder().decode(plaintext));

    await store.save({
      sessions: [{ id: recordId, sessions: [state, ...sessions.filter((session) => session !== state.from)].map(withoutOrigin).slice(0, SESSIONS_KEPT_PER_DEVICE) }],
      plaintexts: [{ id, payload, at: Date.now() }],
    });

    return payload;
  });
}


// The first message of a session carries `ek`: the session it started (already set up
// by an earlier message), or a new one. Otherwise every session with that device is tried,
// the most recently used first. The state that worked replaces the one it came from.
async function decryptWithSessions(identity, sessions, header, ciphertext, associatedData, senderKey) {
  const tries = [];

  if (header.ek) {
    const started = sessions.find((session) => session.role === "responder" && ratchet.equalBytes(session.ephemeralKey, header.ek));

    tries.push(started || await ratchet.startAsResponder(identity, senderKey, header.ek));
  } else {
    tries.push(...sessions);
  }

  let lastError = new Error("no session with this device");

  for (const session of tries) {
    try {
      const result = await ratchet.ratchetDecrypt(session, header, ciphertext, associatedData);

      return { state: { ...result.state, from: session }, plaintext: result.plaintext };
    } catch (error) {
      lastError = error;
    }
  }

  throw lastError;
}


function withoutOrigin(session) {
  const { from, ...state } = session;

  return state;
}


// A message this device sent: shown from the copy it kept when sending.
async function ownCopy(store, id, ownCopyId) {
  const kept = await store.readPlaintext(ownCopyId);

  if (!kept) throw new Error("this device's copy of its own message is gone");

  if (id !== ownCopyId) await store.save({ plaintexts: [{ id, payload: kept.payload, at: Date.now() }] });

  return kept.payload;
}


// A chat message's payload; anything else sealed through the same sessions (a draft, a
// transcript) is refused, so the server cannot pass it off as a message.
export function asMessagePayload(payload) {
  const kind = payload?.kind || "text";

  if (!MESSAGE_KINDS.includes(kind)) throw new ratchet.EnvelopeError(`not a chat message (${kind})`);

  return payload;
}


// A voice message's automatic transcript ({ text, language, provider }) from its
// envelope (a message's `transcript_e2e`, or a "voice_transcript" frame). Throws unless it
// is a transcript naming this very message.
export async function openTranscript({ store, identity, messageId, conversationId, envelope, deviceById }) {
  const payload = await openEnvelope({
    store,
    identity,
    envelope,
    conversationId: conversationId || "main",
    id: `transcript:${messageId}`,
    ownCopyId: `transcript:${messageId}`,
    deviceById,
  });

  if (payload?.kind !== "transcript" || payload.for_message !== messageId) throw new ratchet.EnvelopeError("the transcript names another message");

  return { text: String(payload.text || ""), language: payload.language || "", provider: payload.provider || "google" };
}


// An AI draft for this member's typing box: { draft_id, text }. Throws unless it is a
// draft, for this draft id, sealed by another device of this same member.
export async function openDraft({ store, identity, draft, conversationId, deviceById, ownEmail }) {
  const sender = await deviceById(draft?.e2e?.from_device);

  if (!sender || !ownEmail || sender.email !== ownEmail) throw new ratchet.EnvelopeError("a draft comes only from this member's own devices");

  const payload = await openEnvelope({
    store,
    identity,
    envelope: draft.e2e,
    conversationId,
    id: `draft:${draft.draft_id}`,
    ownCopyId: `draft:${draft.draft_id}`,
    deviceById: async () => sender,
  });

  if (payload?.kind !== DRAFT_KIND || payload.draft_id !== draft.draft_id) throw new ratchet.EnvelopeError("not this draft");

  return { draft_id: draft.draft_id, text: String(payload.text || "").slice(0, MAX_DRAFT_LENGTH) };
}


// ---------- sealing ----------

// The envelope of one payload for these devices (never this one). This device keeps the
// payload under `keepAs`, in the same transaction as the new sessions, before anything is sent.
export async function seal({ store, identity, targets, conversationId, payload, keepAs }) {
  if (!identity) throw new Error("this device has no encryption key yet");
  if (targets.length === 0) throw new Error("nobody else in this conversation has a device with encryption keys yet");

  const full = { v: PAYLOAD_VERSION, ...payload };
  const plaintext = new TextEncoder().encode(JSON.stringify(full));

  return store.withLock(async () => {
    const entries = {};
    const changed = [];

    for (const device of targets) {
      const recordId = sessionRecordId(identity, device.device_id);
      const sessions = await store.readSessions(recordId);
      const theirKey = ratchet.fromBase64Url(device.ecdh_public);
      const active = sessions.find((session) => session.sendingChainKey) || await ratchet.startAsInitiator(identity, theirKey);
      const associatedData = ratchet.associatedData({
        senderDevice: identity.deviceId,
        recipientDevice: device.device_id,
        senderIdentityKey: identity.publicKey,
        recipientIdentityKey: theirKey,
        conversationId,
      });
      const { state, header, ciphertext } = await ratchet.ratchetEncrypt(active, plaintext, associatedData);

      entries[device.device_id] = { h: ratchet.headerToWire(header), ct: ratchet.toBase64Url(ciphertext) };
      changed.push({ id: recordId, sessions: [state, ...sessions.filter((session) => session !== active)].slice(0, SESSIONS_KEPT_PER_DEVICE) });
    }

    await store.save({ sessions: changed, plaintexts: [{ id: keepAs, payload: full, at: Date.now() }] });

    return { v: ratchet.ENVELOPE_VERSION, from_device: identity.deviceId, to: entries };
  });
}


// The current devices of these members, this one left out: seen in the last few months,
// the most recently seen first, at most MAX_RECIPIENT_DEVICES.
export function recipientsAmong(devices, memberEmails, myDeviceId, now = Date.now()) {
  const oldest = now / 1000 - DEVICE_SILENT_DAYS * 24 * 60 * 60;

  return devices
    .filter((device) => memberEmails.includes(device.email) && device.device_id !== myDeviceId)
    .filter((device) => (device.last_seen_at || device.created_at || 0) >= oldest)
    .sort((first, second) => (second.last_seen_at || 0) - (first.last_seen_at || 0))
    .slice(0, MAX_RECIPIENT_DEVICES);
}


export function sessionRecordId(identity, peerDeviceId) {
  return `${identity.deviceId}>${peerDeviceId}`;
}
