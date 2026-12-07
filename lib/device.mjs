// "Claude on Mac": one more end-to-end encrypted device of the signed-in member, the way
// the app is one (same keys, same Double Ratchet, same envelopes: web/e2e-core.js). It
//
//   - makes its identity keys on first use (Keychain) and registers them (`e2e_register`,
//     device name "Claude on Mac"; the other members' apps then say "🔒 <name> added a
//     new device", and their messages are sealed for it too)
//   - keeps a line open while it runs: live messages and transcripts are opened as they
//     come, and on every (re)connect it reads back every conversation as far as it has not
//     read yet (never further than its registration), oldest first, so nothing it was sent
//     is left unopened for long (a message key is used once; the plaintext is kept in the
//     encrypted state file)
//   - writes AI drafts sealed to the member's OWN other devices only (`ai_draft`), which put
//     them in the typing box: the server never sees a draft's text
//   - sends messages (`send`, sealed like the app's) that always end with SENT_BY_LABEL, so
//     everyone can tell a message the MCP sent from one the member typed
//
// History lives per device: a message sent before this device registered was never sealed
// for it, and stays unreadable here (the app on the member's phone can read it).

import { randomBytes } from "node:crypto";

import * as core from "../shared/e2e-core.js";
import { loadOrCreateIdentity } from "./identity.mjs";
import { createLine } from "./line.mjs";
import { SignedOut } from "./auth.mjs";

// Added to every message this device sends, inside the encryption; it cannot be turned off.
export const SENT_BY_LABEL = "Sent by @Claude";

const PAGES_TO_READ_BACK = 40;            // 2000 messages per conversation per connect, at most
const SYNC_WAIT_BEFORE_READING_MS = 30000;


export function createDevice({ settings, secrets, store, auth, openSocket, log = () => {}, now = Date.now }) {
  let identity = null;
  let email = "";
  let line = null;
  let readying = null;
  let devices = [];
  let conversations = [];
  let members = [];
  let connected = null;              // resolves once the line is open, registered and listed
  let resolveConnected = () => {};
  let rejectConnected = () => {};
  let syncing = Promise.resolve();
  let pageQueue = Promise.resolve();
  const threadRoots = new Map();

  newConnectedWait();

  return { ready, stop, listConversations, readConversation, writeDraft, sendMessage, thisDevice, memberName, sync: () => syncing };


  function newConnectedWait() {
    connected = new Promise((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });
    connected.catch(() => {});
  }


  // Signed in, keys made, line open, registered, the list here. Throws SignedOut when
  // nobody has signed in on this Mac yet.
  function ready() {
    readying ||= prepare().catch((error) => {
      readying = null;
      throw error;
    });

    return readying;
  }


  async function prepare() {
    email = await auth.email();

    if (!email) throw new SignedOut("not signed in");

    // Two processes starting together must not make two identities.
    identity = await store.withLock(() => loadOrCreateIdentity(secrets, email));

    line ||= createLine({
      socketUrl: settings.socketUrl,
      accessToken: auth.accessToken,
      deviceId: async () => ((await store.readMeta()).registered_at ? identity.deviceId : ""),
      onOpen: afterOpen,
      onFrame: receive,
      onSignedOut: () => {
        readying = null;
        line = null;
      },
      openSocket,
      log,
    });

    line.start();
    await line.whenOpen();
    await withTimeout(connected, 20000, "the chat server did not finish connecting this device");
  }


  function stop() {
    line?.stop();
  }


  // ---------- each time the line opens ----------

  async function afterOpen() {
    try {
      await registerAndList();
    } catch (error) {
      rejectConnected(error);
      newConnectedWait();
      throw error;
    }

    resolveConnected();
    syncing = readBack().catch((error) => log(`reading back stopped: ${error.message}`));
  }


  async function registerAndList() {
    const registered = await line.request(
      { action: "e2e_register", device_id: identity.deviceId, ecdh_public: identity.ecdhPublic, mlkem_public: identity.mlkemPublic, device_name: settings.deviceName },
      (frame) => frame.type === "e2e_registered" || frame.type === "e2e_failed",
    );

    if (registered.type === "e2e_failed") throw new Error(`the server refused this device's keys: ${registered.reason}`);

    const meta = await store.updateMeta((current) => (current.registered_at ? {} : { registered_at: now(), device_id: identity.deviceId }));

    if (meta.device_id === identity.deviceId) log(`registered as device ${identity.deviceId.slice(0, 8)}… since ${new Date(meta.registered_at).toISOString()}`);

    devices = (await line.request({ action: "e2e_keys" }, (frame) => frame.type === "e2e_keys")).devices || [];
    await line.request({ action: "conversations" }, (frame) => frame.type === "conversations");
  }


  function receive(frame) {
    if (frame.type === "e2e_keys") devices = frame.devices || [];

    if (frame.type === "conversations") {
      conversations = frame.conversations || [];
      members = frame.members || members;
    }

    if (frame.type === "thread_root" && frame.message) threadRoots.set(frame.conversation_id, frame.message);

    // Opened as they come (each kept in the state file); errors are only noted.
    if (frame.type === "message" && frame.message?.encrypted) return view(frame.message);

    if (frame.type === "voice_transcript") {
      return core.openTranscript({ store, identity, messageId: frame.message_id, conversationId: frame.conversation_id, envelope: frame.transcript_e2e, deviceById }).catch(() => {});
    }

    // "draft" frames (the member's waiting drafts) are for the typing box of the app: this
    // device never takes them.
  }


  // Every conversation, from the newest message back to what was read last time (or this
  // device's registration), then opened oldest first.
  async function readBack() {
    const meta = await store.readMeta();

    for (const conversation of conversations) {
      const readThrough = meta.read_through?.[conversation.id] || "";
      const pages = [];
      let before = null;

      for (let count = 0; count < PAGES_TO_READ_BACK; count += 1) {
        const page = await fetchPage(conversation.id, before);
        const oldest = page.messages[0];

        pages.unshift(page.messages);

        if (!oldest || page.start || oldest.id <= readThrough || sentBefore(oldest, meta.registered_at)) break;

        before = oldest.id;
      }

      const unread = pages.flat().filter((message) => message.id > readThrough && message.encrypted && !sentBefore(message, meta.registered_at));

      for (const message of unread) await view(message);

      const newest = pages.flat().at(-1);

      if (newest && newest.id > readThrough) await store.updateMeta((current) => ({ read_through: { ...(current.read_through || {}), [conversation.id]: newest.id } }));
    }
  }


  // One page of a conversation's history (the latest, or the one before `before`); one
  // request at a time, so the answers' frames never mix.
  function fetchPage(conversationId, before = null) {
    const run = pageQueue.then(async () => {
      const frames = await line.collect(
        { action: "history", conversation_id: conversationId, ...(before ? { before } : {}) },
        (frame) => frame.type === "history" && frame.conversation_id === conversationId && (frame.before || null) === before && (frame.last ? "last" : true),
      );

      return { messages: frames.flatMap((frame) => frame.messages || []), start: Boolean(frames.at(-1)?.start) };
    });

    pageQueue = run.catch(() => {});

    return run;
  }


  // ---------- reading ----------

  async function listConversations() {
    await ready();

    const main = mainChat();
    const mainPage = main ? await fetchPage(main.id) : { messages: [] };
    const mainLast = mainPage.messages.at(-1);
    const entries = [];

    for (const conversation of conversations) {
      if (conversation.type === "thread") {
        entries.push({
          ...conversation,
          root: conversation.root_message ? await view(conversation.root_message) : null,
          last: conversation.last_message ? await view(conversation.last_message) : null,
          replies: Number(conversation.root_message?.thread_reply_count || 0),
        });
      } else {
        entries.push({ ...conversation, isMain: conversation.id === main?.id, last: conversation.id === main?.id && mainLast ? await view(mainLast) : null });
      }
    }

    return { entries, registeredAt: (await store.readMeta()).registered_at };
  }


  // The latest `limit` messages of the main chat or of one conversation (a thread, or a
  // chat of its own), each opened, plus how many could not be read because they are older
  // than this device. Null when there is no such conversation.
  async function readConversation(conversationId, limit) {
    await ready();
    await withTimeout(syncing, SYNC_WAIT_BEFORE_READING_MS, "").catch(() => {});

    const conversation = conversationId ? find(conversationId) : mainChat();

    if (!conversation) return null;

    const page = await fetchPage(conversation.id);
    const messages = [];

    for (const message of page.messages.slice(-limit)) messages.push(await view(message));

    const rootMessage = conversation.type === "thread" ? threadRoots.get(conversation.id) || conversation.root_message : null;

    return {
      conversation,
      messages,
      root: rootMessage ? await view(rootMessage) : null,
      registeredAt: (await store.readMeta()).registered_at,
    };
  }


  // A message as the tools show it: opened (text, photo, voice, quote, lock, automatic
  // transcript), or why it cannot be read here. Never throws.
  async function view(message) {
    const base = {
      id: message.id,
      sent_at: message.sent_at,
      sender_name: message.sender_name,
      sender_email: message.sender_email,
      reactions: message.reactions || {},
      reply_to: message.reply_to || null,
      thread_id: message.thread_id || "",
      thread_reply_count: Number(message.thread_reply_count || 0),
      encrypted: Boolean(message.encrypted),
    };

    if (!message.encrypted) {
      return {
        ...base,
        kind: message.image ? "photo" : message.voice ? "voice" : "text",
        text: message.text || "",
        quote: message.reply_to?.preview || "",
        duration_seconds: message.voice?.duration_seconds || 0,
        locked: Boolean(message.no_transcribe),
      };
    }

    let payload;

    try {
      payload = core.asMessagePayload(await core.openEnvelope({
        store,
        identity,
        envelope: message.e2e,
        conversationId: message.conversation_id || "main",
        id: message.id,
        ownCopyId: `client:${message.client_message_id}`,
        deviceById,
      }));
    } catch (error) {
      const meta = await store.readMeta();

      return { ...base, unreadable: sentBefore(message, meta.registered_at) ? "before_this_device" : "failed", reason: error.message };
    }

    const opened = {
      ...base,
      kind: payload.kind || "text",
      text: payload.text || "",
      quote: payload.reply_preview || "",
      duration_seconds: Number(payload.file?.duration_seconds || 0),
      locked: payload.kind === "voice" && Boolean(payload.no_transcribe || message.no_transcribe),
    };

    if (message.transcript_e2e && !opened.locked) {
      opened.transcript = await core.openTranscript({ store, identity, messageId: message.id, conversationId: message.conversation_id, envelope: message.transcript_e2e, deviceById }).catch(() => null);
    }

    return opened;
  }


  async function deviceById(deviceId) {
    const known = devices.find((device) => device.device_id === deviceId);

    if (known || !line?.isOpen()) return known || null;

    // A device added since the list came: ask for a fresh one, once.
    devices = (await line.request({ action: "e2e_keys" }, (frame) => frame.type === "e2e_keys").catch(() => ({ devices }))).devices || devices;

    return devices.find((device) => device.device_id === deviceId) || null;
  }


  // ---------- drafting ----------

  // Returns { conversation, devicesReached, sealed } or { problem }.
  async function writeDraft(conversationId, text) {
    await ready();

    const conversation = conversationId ? find(conversationId) : mainChat();
    const clean = String(text || "").trim();

    if (!conversation) return { problem: "no_conversation" };
    if (!clean) return { problem: "empty" };
    if (clean.length > core.MAX_DRAFT_LENGTH) return { problem: "too_long", length: clean.length };

    const requestId = randomBytes(8).toString("hex");
    let frame;

    if (conversation.encrypted) {
      const targets = core.recipientsAmong(devices, [email], identity.deviceId);

      if (targets.length === 0) return { problem: "no_other_device" };

      const draftId = randomBytes(16).toString("hex");
      const e2e = await core.seal({
        store,
        identity,
        targets,
        conversationId: conversation.id,
        payload: { kind: core.DRAFT_KIND, draft_id: draftId, text: clean },
        keepAs: `draft:${draftId}`,
      });

      frame = { action: "ai_draft", request_id: requestId, conversation_id: conversation.id, draft_id: draftId, e2e };
    } else {
      frame = { action: "ai_draft", request_id: requestId, conversation_id: conversation.id, text: clean };
    }

    const answer = await line.request(frame, (incoming) => (incoming.type === "ai_draft_saved" || incoming.type === "ai_draft_failed") && incoming.request_id === requestId);

    if (answer.type === "ai_draft_failed") return { problem: "refused", reason: answer.reason };

    return { conversation, devicesReached: Number(answer.devices_reached || 0), sealed: Boolean(conversation.encrypted), draftId: answer.draft_id };
  }


  // ---------- sending ----------

  // Returns { conversation, text } (the text as sent, label included) or { problem }.
  async function sendMessage(conversationId, text) {
    await ready();

    const conversation = conversationId ? find(conversationId) : mainChat();
    const clean = String(text || "").trim();

    if (!conversation) return { problem: "no_conversation" };
    if (!clean) return { problem: "empty" };

    const labelled = withSentByLabel(clean);

    if (labelled.length > core.MAX_DRAFT_LENGTH) return { problem: "too_long", length: labelled.length };

    const clientMessageId = `mcp-${randomBytes(12).toString("hex")}`;
    let frame;

    if (conversation.encrypted) {
      const memberEmails = conversation.member_emails?.length ? conversation.member_emails : members.map((member) => member.email);
      const targets = core.recipientsAmong(devices, memberEmails, identity.deviceId);

      if (targets.length === 0) return { problem: "no_recipients" };

      const e2e = await core.seal({
        store,
        identity,
        targets,
        conversationId: conversation.id,
        payload: { kind: "text", text: labelled, reply_preview: "", file: null },
        keepAs: `client:${clientMessageId}`,
      });

      frame = { action: "send", conversation_id: conversation.id, client_message_id: clientMessageId, kind: "text", e2e, reply_to: null, upload_id: null };
    } else {
      frame = { action: "send", conversation_id: conversation.id, client_message_id: clientMessageId, text: labelled, reply_to: null };
    }

    const answer = await line.request(frame, (incoming) => isAnswerTo(incoming, clientMessageId));

    if (answer.type === "send_failed") return { problem: "refused", reason: answer.reason };

    return { conversation, text: labelled };
  }


  // ---------- small things ----------

  function mainChat() {
    return conversations.find((conversation) => conversation.type === "chat") || null;
  }


  function find(conversationId) {
    return conversations.find((conversation) => conversation.id === conversationId) || null;
  }


  function memberName() {
    return members.find((member) => member.email === email)?.name || email.split("@")[0] || "the member";
  }


  function thisDevice() {
    return identity ? { deviceId: identity.deviceId, email } : null;
  }
}


export function withSentByLabel(text) {
  return `${text}\n\n${SENT_BY_LABEL}`;
}


function isAnswerTo(frame, clientMessageId) {
  if (frame.type === "send_failed") return frame.client_message_id === clientMessageId;

  return frame.type === "message" && frame.message?.client_message_id === clientMessageId;
}


export function sentBefore(message, registeredAt) {
  return Boolean(registeredAt) && Date.parse(message.sent_at) < registeredAt;
}


function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message || "timed out")), ms);

    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}
