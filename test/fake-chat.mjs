// A stand-in for the chat server (the WebSocket Lambda) and for the members' apps, for the
// unit tests: it speaks the same frames (e2e_register, e2e_keys, conversations, history in
// frames with `last`/`start`, ai_draft, live messages), hands each line only its own
// envelope entries, and the "apps" seal and open with the very same core as the browser
// (web/e2e-core.js), each with an in-memory store.

import * as core from "../shared/e2e-core.js";
import { concat, dh, fromBase64Url, generateKeyPair, hkdf, lengthPrefixed, toBase64Url } from "../shared/e2e-ratchet.js";

export const ELIE = "elie@example.com";
export const URI = "uri@example.com";
const NAMES = { [ELIE]: "Elie", [URI]: "Uri" };
const TOKENS = { "token-elie": ELIE, "token-uri": URI };
const HEX_32 = /^[0-9a-f]{32}$/;
const MAX_TOPICS = 20;                 // topics.py's MAX_TOPICS
const MAX_TOPIC_NAME_LENGTH = 40;      // topics.py's MAX_NAME_LENGTH
// The refusals of topics.py, as reasons.py words them: [sentence, code].
const TOPIC_REFUSALS = {
  no_chat: ["Topics belong to a chat of yours.", "topic.no_chat"],
  no_thread: ["Only a thread of this chat can be moved into a topic.", "topic.no_thread"],
  gone: ["This topic no longer exists.", "topic.gone"],
  repeated: ["This topic already exists.", "topic.repeated"],
  too_many: [`A chat can have up to ${MAX_TOPICS} topics. Delete one first.`, "topic.too_many"],
  name: [`A topic's name is 1 to ${MAX_TOPIC_NAME_LENGTH} characters.`, "topic.name"],
};
const PAGE = 50;
const PER_FRAME = 10;


export function memoryStore() {
  const sessions = new Map();
  const plaintexts = new Map();
  let queue = Promise.resolve();

  return {
    plaintexts,
    withLock(work) {
      const run = queue.then(work, work);
      queue = run.catch(() => {});

      return run;
    },
    async readSessions(id) { return sessions.get(id)?.sessions || []; },
    async readPlaintext(id) { return plaintexts.get(id) || null; },
    async save({ sessions: changed = [], plaintexts: opened = [] }) {
      for (const record of changed) sessions.set(record.id, record);
      for (const record of opened) plaintexts.set(record.id, record);
    },
  };
}


// A voice message's transcript as the server seals it for every device
// (lambdas/transcript_sealing.py, seal_for_devices).
export async function sealedForDevices(content, devices, conversationId, messageId) {
  const { subtle } = globalThis.crypto;
  const label = "BananaChat shared transcript v1";
  const bytes = (text) => new TextEncoder().encode(text);
  const names = [bytes(label), bytes(conversationId), bytes(messageId)];
  const random = (length) => globalThis.crypto.getRandomValues(new Uint8Array(length));
  const encrypt = async (key, nonce, plaintext, parts) => toBase64Url(new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv: nonce, additionalData: concat(...parts.map(lengthPrefixed)) }, await subtle.importKey("raw", key, "AES-GCM", false, ["encrypt"]), plaintext)));
  const ephemeral = await generateKeyPair();
  const contentKey = random(32);
  const to = {};

  for (const device of devices) {
    const deviceKey = fromBase64Url(device.ecdh_public);
    const nonce = random(12);
    const wrappingKey = await hkdf(await dh(ephemeral.privateKey, deviceKey), bytes(messageId), label, 32);

    to[device.device_id] = { nonce: toBase64Url(nonce), key: await encrypt(wrappingKey, nonce, contentKey, [...names, bytes(device.device_id), deviceKey, ephemeral.publicKey]) };
  }

  const nonce = random(12);

  return { v: 1, epk: toBase64Url(ephemeral.publicKey), nonce: toBase64Url(nonce), ct: await encrypt(contentKey, nonce, bytes(JSON.stringify(content)), names), to };
}


export const MAX_PINNED = 5;         // conversations.py's


export class FakeChat {
  constructor({ encrypted = true } = {}) {
    this.encrypted = encrypted;
    this.devices = [];                 // the server's device-keys table
    this.sockets = new Set();
    this.messages = new Map([["main", []]]);
    this.threads = [];                 // { id, root_message_id }
    this.pins = new Map();             // conversation id -> { message_id, by_email, by_name, at }
    this.pinEvents = [];               // every message pin and unpin: [conversation id, event]
    this.listPins = new Map();         // email -> Map(conversation id -> when that member pinned it in their list)
    this.archives = new Map();         // email -> Set(conversation id that member archived)
    this.topics = { revision: 0, topics: [], threads: {} };   // the main chat's topics, as topics.py keeps them
    this.drafts = new Map();           // email -> { conversation id -> draft }
    this.uploadAddress = "";           // where the storage takes uploads (the test's own server)
    this.received = [];                // every frame a line sent: [email, frame]
    this.clock = Date.parse("2026-12-07T08:00:00Z");
    this.counter = 0;
    this.apps = new Map();
    this.openSocket = (url) => this.connect(url);
  }

  // ---------- the members' apps ----------

  async addApp(name, email) {
    const keys = await generateKeyPair();
    const deviceId = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const app = { name, email, identity: { deviceId, privateKey: keys.privateKey, publicKey: keys.publicKey }, store: memoryStore() };

    this.devices.push({ email, member_name: NAMES[email], device_id: deviceId, device_name: name, ecdh_public: toBase64Url(keys.publicKey), mlkem_public: "x", created_at: this.seconds(), last_seen_at: this.seconds() });
    this.apps.set(name, app);

    return app;
  }

  deviceById = async (id) => this.devices.find((device) => device.device_id === id) || null;

  // An app sends a message, sealed for every device of the conversation's members but itself.
  async send(appName, payload, { conversationId = "main", replyTo = null, transcript = null, noTranscribe = false, onlyTo = null } = {}) {
    const app = this.apps.get(appName);
    let targets = core.recipientsAmong(this.devices, [ELIE, URI], app.identity.deviceId);

    if (onlyTo) targets = targets.filter((device) => onlyTo.includes(device.device_name));

    const clientMessageId = `c${++this.counter}`;
    const e2e = await core.seal({ store: app.store, identity: app.identity, targets, conversationId, payload, keepAs: `client:${clientMessageId}` });
    const message = this.save(app.email, { conversation_id: conversationId, client_message_id: clientMessageId, encrypted: true, kind: payload.kind || "text", e2e, reply_to: replyTo, no_transcribe: noTranscribe || undefined });

    if (transcript) {
      message.transcript_e2e = await core.seal({ store: app.store, identity: app.identity, targets, conversationId, payload: { kind: "transcript", for_message: message.id, ...transcript }, keepAs: `transcript:${message.id}` });
    }

    this.broadcast({ type: "message", message });

    return message;
  }

  // An app renames a thread: the name sealed for every device of the members but its own,
  // kept on the thread (as thread_names.py does) and pushed to every line.
  async renameThread(appName, threadId, name, { onlyTo = null } = {}) {
    const app = this.apps.get(appName);
    let targets = core.recipientsAmong(this.devices, [ELIE, URI], app.identity.deviceId);

    if (onlyTo) targets = targets.filter((device) => onlyTo.includes(device.device_name));

    const renameId = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const e2e = await core.seal({ store: app.store, identity: app.identity, targets, conversationId: threadId, payload: { kind: core.RENAME_KIND, rename_id: renameId, name }, keepAs: `rename:${renameId}` });

    this.clock += 1000;

    const rename = { id: renameId, by_email: app.email, by_name: NAMES[app.email], at: new Date(this.clock).toISOString(), e2e };
    const thread = this.threads.find((entry) => entry.id === threadId);

    (thread.renames ||= []).push(rename);
    this.broadcast({ type: "thread_renamed", conversation_id: threadId, rename });

    return rename;
  }

  // An app makes a topic in the main chat (its name sealed like a rename, for every device
  // of the members but its own) and puts threads in it, as topics.py does: every line gets
  // the chat's whole topic state. Returns the topic's id.
  async createTopic(appName, name, threadIds = [], { onlyTo = null } = {}) {
    const topicId = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("hex");

    this.topics.topics.push({ id: topicId, created_at: new Date(this.clock).toISOString(), created_by_name: NAMES[this.apps.get(appName).email], latest_rename: null });
    await this.renameTopic(appName, topicId, name, { onlyTo, quiet: true });

    for (const threadId of threadIds) this.topics.threads[threadId] = topicId;

    this.topicsChanged();

    return topicId;
  }

  async renameTopic(appName, topicId, name, { onlyTo = null, quiet = false } = {}) {
    const app = this.apps.get(appName);
    let targets = core.recipientsAmong(this.devices, [ELIE, URI], app.identity.deviceId);

    if (onlyTo) targets = targets.filter((device) => onlyTo.includes(device.device_name));

    const renameId = Buffer.from(globalThis.crypto.getRandomValues(new Uint8Array(16))).toString("hex");
    const e2e = await core.seal({ store: app.store, identity: app.identity, targets, conversationId: "main", payload: { kind: core.TOPIC_NAME_KIND, chat_id: "main", topic_id: topicId, rename_id: renameId, name }, keepAs: `topic-name:${renameId}` });

    this.clock += 1000;
    this.topics.topics.find((topic) => topic.id === topicId).latest_rename = { id: renameId, by_email: app.email, by_name: NAMES[app.email], at: new Date(this.clock).toISOString(), e2e };

    if (!quiet) this.topicsChanged();
  }

  moveThread(threadId, topicId) {
    if (topicId) this.topics.threads[threadId] = topicId;
    else delete this.topics.threads[threadId];

    this.topicsChanged();
  }

  deleteTopic(topicId) {
    this.topics.topics = this.topics.topics.filter((topic) => topic.id !== topicId);
    this.topics.threads = Object.fromEntries(Object.entries(this.topics.threads).filter(([, holder]) => holder !== topicId));
    this.topicsChanged();
  }

  topicsChanged() {
    this.topics.revision += 1;
    this.broadcast({ type: "topics", conversation_id: "main", ...this.topics });
  }

  // A member pins a message (or unpins, with null), as message_pins.py does: only the id,
  // who and when are kept; every line gets the pinned message as stored (its own entry),
  // and the event for the chat's quiet line.
  pinMessage(email, conversationId, messageId) {
    this.clock += 1000;

    const at = new Date(this.clock).toISOString();
    const pinned = messageId ? { message_id: messageId, by_email: email, by_name: NAMES[email], at } : null;
    const event = { id: `e${++this.counter}`, kind: messageId ? "pin" : "unpin", message_id: messageId || this.pins.get(conversationId)?.message_id, by_email: email, by_name: NAMES[email], at };

    this.pins.set(conversationId, pinned);
    this.pinEvents.push([conversationId, event]);
    this.broadcast({ type: "message_pinned", conversation_id: conversationId, pinned_message: this.pinnedShown(conversationId), event });
  }

  // A message pin over a line (the MCP's pin_message / unpin_message, or the app's menu),
  // as handler.pin_message with message_pins.py: done, every line gets "message_pinned";
  // refused, the asking line alone gets "message_pin_failed" with the server's reason.
  messagePinFromLine(socket, frame) {
    const id = frame.conversation_id || "main";
    const pinning = frame.action === "pin_message";
    const current = this.pins.get(id);
    const refuse = (reason) => socket.deliver({ type: "message_pin_failed", conversation_id: id, message_id: String(frame.message_id || ""), unpinning: !pinning, reason });

    if (!this.messages.has(id)) return refuse("there is no such conversation of yours");

    if (pinning) {
      if (!this.messages.get(id).some((message) => message.id === frame.message_id)) return refuse("that message is not in this conversation");
      if (current?.message_id === frame.message_id) return refuse("this message is already pinned");

      return this.pinMessage(socket.email, id, frame.message_id);
    }

    if (!current) return refuse("no message is pinned here");
    if (frame.message_id && frame.message_id !== current.message_id) return refuse("that message is not the pinned one");

    this.pinMessage(socket.email, id, null);
  }

  pinnedShown(conversationId) {
    const pinned = this.pins.get(conversationId);

    return pinned ? { ...pinned, message: this.find(pinned.message_id) } : null;
  }

  sendPlain(email, text, conversationId = "main") {
    const message = this.save(email, { conversation_id: conversationId, text, client_message_id: `p${++this.counter}` });

    this.broadcast({ type: "message", message });

    return message;
  }

  save(email, fields) {
    this.clock += 1000;

    const sentAt = new Date(this.clock).toISOString().replace("Z", "+00:00");
    const message = { id: `${sentAt}#${String(++this.counter).padStart(6, "0")}`, sent_at: sentAt, sender_email: email, sender_name: NAMES[email], text: "", reactions: {}, thread_id: "", thread_reply_count: 0, ...fields };

    if (!this.messages.has(fields.conversation_id)) this.messages.set(fields.conversation_id, []);

    this.messages.get(fields.conversation_id).push(message);

    return message;
  }

  startThread(rootMessage, createdBy = null) {
    const id = `t-${rootMessage.id.slice(-6)}`;

    this.threads.push({ id, root_message_id: rootMessage.id, created_by: createdBy });
    rootMessage.thread_id = id;
    this.messages.set(id, []);

    return id;
  }

  advance(ms) {
    this.clock += ms;
  }

  seconds() {
    return Math.floor(this.clock / 1000);
  }

  // ---------- the server ----------

  connect(url) {
    const query = new URL(url).searchParams;
    const socket = new FakeSocket(this, TOKENS[query.get("token")], query.get("device") || "", query.get("protocol"));

    this.sockets.add(socket);
    queueMicrotask(() => {
      if (!socket.email || socket.protocol !== "2") return socket.close();

      socket.readyState = 1;
      socket.emit("open", {});
    });

    return socket;
  }

  closeEveryLine() {
    for (const socket of this.sockets) socket.close();
  }

  broadcast(frame) {
    for (const socket of this.sockets) socket.deliver(frame);
  }

  handle(socket, frame) {
    this.received.push([socket.email, frame]);

    const reply = (answer) => socket.deliver(answer);

    if (frame.action === "e2e_register") {
      const existing = this.devices.find((device) => device.device_id === frame.device_id);

      if (!existing) this.devices.push({ email: socket.email, member_name: NAMES[socket.email], device_id: frame.device_id, device_name: frame.device_name, ecdh_public: frame.ecdh_public, mlkem_public: frame.mlkem_public, created_at: this.seconds(), last_seen_at: this.seconds() });

      socket.device = frame.device_id;
      return reply({ type: "e2e_registered", device_id: frame.device_id });
    }

    if (frame.action === "e2e_keys") return reply({ type: "e2e_keys", devices: this.devices });
    if (frame.action === "conversations") return reply(this.listFrame(socket.email));
    if (frame.action === "pin_conversation" || frame.action === "unpin_conversation") return this.pinFromLine(socket, frame);
    if (frame.action === "pin_message" || frame.action === "unpin_message") return this.messagePinFromLine(socket, frame);

    if (frame.action === "history") {
      const conversationId = frame.conversation_id || "main";

      if (conversationId === "main" && !frame.before) reply(this.listFrame(socket.email));

      if (conversationId !== "main" && !frame.before) {
        const thread = this.threads.find((entry) => entry.id === conversationId);

        reply({ type: "thread_root", conversation_id: conversationId, message: this.find(thread.root_message_id), renames: thread.renames || [] });
      }

      const all = (this.messages.get(conversationId) || []).filter((message) => !frame.before || message.id < frame.before);
      const page = all.slice(-PAGE);
      const groups = [];

      for (let start = 0; start < page.length; start += PER_FRAME) groups.push(page.slice(start, start + PER_FRAME));

      if (groups.length === 0) groups.push([]);

      groups.forEach((group, position) => reply({ type: "history", conversation_id: conversationId, messages: group, last: position === groups.length - 1, start: page.length < PAGE, ...(frame.before ? { before: frame.before } : {}) }));

      if (conversationId === "main" && !frame.before) for (const [id, draft] of Object.entries(this.drafts.get(socket.email) || {})) reply({ type: "draft", conversation_id: id, draft });

      return;
    }

    // As e2e_files.upload_link_frame: only a file ("kind") may be larger than 16 MB.
    if (frame.action === "e2e_upload_link") {
      const largest = frame.kind === "file" ? 100 * 1024 * 1024 + 1024 : 16 * 1024 * 1024;

      if (!(frame.size >= 1 && frame.size <= largest)) return reply({ type: "send_failed", client_message_id: frame.client_message_id, reason: "the file is too large" });

      const uploadId = `up${++this.counter}`;

      return reply({ type: "e2e_upload_link", client_message_id: frame.client_message_id, upload_id: uploadId, url: this.uploadAddress, fields: { key: `e2e-uploads/${uploadId}`, "Content-Type": "application/octet-stream" } });
    }

    if (frame.action === "ai_draft") return this.aiDraft(socket, frame);
    if (frame.action === "open_thread") return this.openThread(socket, frame);
    if (frame.action === "send") return this.sendFromLine(socket, frame);
    if (frame.action === "rename_thread") return this.renameFromLine(socket, frame);
    if (frame.action === "create_topic") return this.createTopicFromLine(socket, frame);
    if (frame.action === "move_thread_to_topic") return this.moveThreadFromLine(socket, frame);
  }

  // A new topic over a line (the MCP's create_topic), as topics.create: checked in the
  // server's order (the chat, the ids, the name, the thread, then the chat's free slot),
  // refused to the asking line only, else kept and the chat's state pushed to every line.
  createTopicFromLine(socket, frame) {
    const refuse = (reason) => this.refuseTopicChange(socket, frame, reason);

    if (frame.conversation_id !== "main") return refuse(TOPIC_REFUSALS.no_chat);
    if (!HEX_32.test(frame.topic_id || "")) return refuse("a topic id is 32 hex characters");

    const [name, problem] = this.topicNameEntry(socket, frame);

    if (problem) return refuse(problem);
    if (frame.thread_id != null && !this.threads.some((thread) => thread.id === frame.thread_id)) return refuse(TOPIC_REFUSALS.no_thread);
    if (this.topics.topics.some((topic) => topic.id === frame.topic_id)) return refuse(TOPIC_REFUSALS.repeated);
    if (this.topics.topics.length >= MAX_TOPICS) return refuse(TOPIC_REFUSALS.too_many);

    this.topics.topics.push({ id: frame.topic_id, created_at: name.at, created_by_name: NAMES[socket.email], latest_rename: name });

    if (frame.thread_id != null) this.topics.threads[frame.thread_id] = frame.topic_id;

    this.topicsChanged();
  }

  // What is kept of a topic's name, as topics.name_entry: [entry, null] or [null, why not].
  topicNameEntry(socket, frame) {
    if (!HEX_32.test(frame.rename_id || "")) return [null, "a rename id is 32 hex characters"];

    this.clock += 1000;

    const entry = { id: frame.rename_id, by_email: socket.email, by_name: NAMES[socket.email], at: new Date(this.clock).toISOString() };

    if (this.encrypted) {
      if ("name" in frame) return [null, "this chat is end-to-end encrypted: the name must be sealed"];
      if (!socket.device) return [null, "this device's encryption key is not registered yet"];

      const problem = this.envelopeProblem(frame.e2e, socket.device);

      return problem ? [null, problem] : [{ ...entry, e2e: frame.e2e }, null];
    }

    if ("e2e" in frame) return [null, "end-to-end encryption is off in this chat: send the name as text"];
    if (typeof frame.name !== "string" || !frame.name.trim() || frame.name.trim().length > MAX_TOPIC_NAME_LENGTH) return [null, TOPIC_REFUSALS.name];

    return [{ ...entry, name: frame.name.trim() }, null];
  }

  // The shape of an envelope, as encryption.envelope_problem (the parts a device can get wrong).
  envelopeProblem(envelope, senderDevice) {
    const registered = new Set(this.devices.map((device) => device.device_id));

    if (!envelope || typeof envelope !== "object" || Object.keys(envelope).sort().join() !== "from_device,to,v") return "an envelope has exactly v, from_device and to";
    if (envelope.from_device !== senderDevice) return "the envelope must come from this line's own registered device";
    if (!envelope.to || Object.keys(envelope.to).length === 0) return "an envelope needs at least one recipient device";
    if (Object.keys(envelope.to).includes(senderDevice)) return "a device does not encrypt for itself";
    if (!Object.keys(envelope.to).every((id) => registered.has(id))) return "a recipient is not a registered device of this conversation's members";

    return null;
  }

  // A thread into a topic, or (topic_id null) out of its topic, over a line (the MCP's
  // move_thread_to_topic and remove_thread_from_topic), as topics.move_thread.
  moveThreadFromLine(socket, frame) {
    if (!this.threads.some((thread) => thread.id === frame.conversation_id)) return this.refuseTopicChange(socket, frame, TOPIC_REFUSALS.no_thread);

    if (frame.topic_id == null) {
      delete this.topics.threads[frame.conversation_id];
    } else if (!HEX_32.test(frame.topic_id) || !this.topics.topics.some((topic) => topic.id === frame.topic_id)) {
      return this.refuseTopicChange(socket, frame, TOPIC_REFUSALS.gone);
    } else {
      this.topics.threads[frame.conversation_id] = frame.topic_id;
    }

    this.topicsChanged();
  }

  // A refusal, as handler.change_topics: "topic_failed" to the asking line only, then the
  // chat's topic state as it is (when the request named a chat or a thread of the member's).
  refuseTopicChange(socket, frame, reason) {
    const [sentence, code] = Array.isArray(reason) ? reason : [reason, null];

    socket.deliver({ type: "topic_failed", action: frame.action, conversation_id: String(frame.conversation_id || ""), topic_id: String(frame.topic_id || ""), reason: sentence, ...(code ? { reason_code: code } : {}) });

    if (frame.conversation_id === "main" || this.threads.some((thread) => thread.id === frame.conversation_id)) socket.deliver({ type: "topics", conversation_id: "main", ...this.topics });
  }

  // A list pin over a line, as handler.set_pinned: for the line's member only. Done (or
  // already so): every open line of that member gets their new list. Refused (no such
  // conversation of theirs, or MAX_PINNED already pinned): "pin_refused" and the list, to
  // the asking line only. Pinning takes the conversation out of the member's archive.
  pinFromLine(socket, frame) {
    const id = frame.conversation_id || "main";
    const pinning = frame.action === "pin_conversation";
    const mine = this.listPinsOf(socket.email);
    const refuse = (reason, code) => {
      socket.deliver({ type: "pin_refused", conversation_id: id, reason, reason_code: code });
      socket.deliver(this.listFrame(socket.email));
    };

    if (id !== "main" && !this.threads.some((thread) => thread.id === id)) return refuse("This chat cannot be pinned.", "pin.cannot_pin");

    if (pinning && !mine.has(id)) {
      if (mine.size >= MAX_PINNED) return refuse(`You can pin up to ${MAX_PINNED} chats.`, "pin.too_many");

      this.clock += 1000;
      mine.set(id, new Date(this.clock).toISOString());
      this.archivesOf(socket.email).delete(id);
    }

    if (!pinning) mine.delete(id);

    this.sendListTo(socket.email);
  }

  // What the app does on the member's phone: "📌 Pin" / "Unpin" and "🗄️ Archive" on a row.
  setListPin(email, conversationId, pinned) {
    this.pinFromLine({ email, deliver() {} }, { action: pinned ? "pin_conversation" : "unpin_conversation", conversation_id: conversationId });
  }

  archive(email, conversationId) {
    this.archivesOf(email).add(conversationId);
    this.listPinsOf(email).delete(conversationId);
    this.sendListTo(email);
  }

  sendListTo(email) {
    for (const socket of this.sockets) if (socket.email === email) socket.deliver(this.listFrame(email));
  }

  listPinsOf(email) {
    if (!this.listPins.has(email)) this.listPins.set(email, new Map());

    return this.listPins.get(email);
  }

  archivesOf(email) {
    if (!this.archives.has(email)) this.archives.set(email, new Set());

    return this.archives.get(email);
  }

  // The member's own marks on a conversation, as conversations.py's list gives them.
  marks(email, conversationId) {
    return { archived: this.archivesOf(email).has(conversationId), pinned: this.listPinsOf(email).get(conversationId) || null };
  }

  // A rename over a line (the MCP's rename_thread), as thread_names.py: refused to the asking
  // line only, else kept on the thread and pushed to every line.
  renameFromLine(socket, frame) {
    const fail = (reason) => socket.deliver({ type: "thread_rename_failed", conversation_id: frame.conversation_id, rename_id: frame.rename_id, reason });
    const thread = this.threads.find((entry) => entry.id === frame.conversation_id);

    if (!thread) return fail("there is no such thread of yours");
    if (!/^[0-9a-f]{32}$/.test(frame.rename_id || "")) return fail("a rename id is 32 hex characters");
    if (frame.e2e && frame.e2e.from_device !== socket.device) return fail("not this line's device");
    if (!frame.e2e && this.encrypted) return fail("this thread is end-to-end encrypted: the name must be sealed");

    this.clock += 1000;

    const rename = { id: frame.rename_id, by_email: socket.email, by_name: NAMES[socket.email], at: new Date(this.clock).toISOString(), ...(frame.e2e ? { e2e: frame.e2e } : { name: frame.name }) };

    (thread.renames ||= []).push(rename);
    this.broadcast({ type: "thread_renamed", conversation_id: thread.id, rename });
  }

  // A message sent over a line (the MCP's send_message), sealed or plaintext like the app's.
  sendFromLine(socket, frame) {
    const fail = (reason) => socket.deliver({ type: "send_failed", client_message_id: frame.client_message_id, reason });

    if (frame.e2e && frame.e2e.from_device !== socket.device) return fail("not this line's device");
    if (!frame.e2e && this.encrypted) return fail("this conversation is end-to-end encrypted");

    const fields = frame.e2e
      ? { conversation_id: frame.conversation_id, client_message_id: frame.client_message_id, encrypted: true, kind: "text", e2e: frame.e2e }
      : { conversation_id: frame.conversation_id, client_message_id: frame.client_message_id, text: frame.text };

    // As messages.reply_reference: only a message of the same conversation, its sender read
    // from the stored message; the quote of a sealed reply travels inside the envelope.
    const answered = frame.reply_to ? (this.messages.get(frame.conversation_id) || []).find((message) => message.id === frame.reply_to) : null;

    if (answered) fields.reply_to = { id: answered.id, sender_name: answered.sender_name, preview: frame.e2e ? "" : String(frame.reply_preview || "") };

    this.broadcast({ type: "message", message: this.save(socket.email, fields) });
  }

  // "Open thread" on a message, as handler.open_thread: starts the thread on it (or finds the
  // one already there) and answers only the asking line; a thread of a thread is refused.
  openThread(socket, frame) {
    const parentId = frame.conversation_id || "main";
    const root = (this.messages.get(parentId) || []).find((message) => message.id === frame.message_id);

    if (!root || this.threads.some((thread) => thread.id === parentId)) return socket.deliver({ type: "thread_failed", message_id: frame.message_id });

    const threadId = root.thread_id || this.startThread(root, socket.email);
    const entry = this.listFrame(socket.email).conversations.find((conversation) => conversation.id === threadId);

    socket.deliver({ type: "thread_opened", conversation: entry });
  }

  aiDraft(socket, frame) {
    const own = new Set(this.devices.filter((device) => device.email === socket.email).map((device) => device.device_id));
    const fail = (reason) => socket.deliver({ type: "ai_draft_failed", request_id: frame.request_id, reason });

    if (frame.conversation_id !== "main" && !this.threads.some((thread) => thread.id === frame.conversation_id)) return fail("no such conversation");

    if (frame.e2e) {
      if (frame.e2e.from_device !== socket.device) return fail("not this line's device");
      if (!Object.keys(frame.e2e.to).every((id) => own.has(id) && id !== socket.device)) return fail("a recipient is not a registered device of this conversation's members");
    } else if (this.encrypted) {
      return fail("this conversation is end-to-end encrypted: the draft must be sealed");
    }

    const draft = frame.e2e ? { draft_id: frame.draft_id, e2e: frame.e2e, text: "" } : { draft_id: `d${++this.counter}`, text: frame.text };
    const mine = this.drafts.get(socket.email) || {};

    mine[frame.conversation_id] = draft;
    this.drafts.set(socket.email, mine);

    let reached = 0;

    for (const other of this.sockets) {
      if (other !== socket && other.email === socket.email && other.readyState === 1) {
        other.deliver({ type: "draft", conversation_id: frame.conversation_id, draft });
        reached += 1;
      }
    }

    socket.deliver({ type: "ai_draft_saved", request_id: frame.request_id, draft_id: draft.draft_id, conversation_id: frame.conversation_id, devices_reached: reached });
  }

  listFrame(email = null) {
    const entries = [{ id: "main", type: "chat", title: "Uri", encrypted: this.encrypted, member_emails: [ELIE, URI], pinned_message: this.pinnedShown("main"), ...this.marks(email, "main") }];

    for (const thread of this.threads) {
      const messages = this.messages.get(thread.id);

      entries.push({ id: thread.id, type: "thread", parent_conversation_id: "main", root_message_id: thread.root_message_id, root_message: this.find(thread.root_message_id), latest_rename: thread.renames?.at(-1) || null, pinned_message: this.pinnedShown(thread.id), last_message: messages.at(-1) || null, created_at: thread.root_message_id, encrypted: this.encrypted, member_emails: [ELIE, URI], ...this.marks(email, thread.id) });
    }

    return { type: "conversations", conversations: entries, chat_topics: [{ conversation_id: "main", ...this.topics }], members: [{ email: ELIE, name: "Elie" }, { email: URI, name: "Uri" }] };
  }

  find(id) {
    for (const messages of this.messages.values()) {
      const found = messages.find((message) => message.id === id);

      if (found) return found;
    }

    return null;
  }

  // What any stored row would look like to the AWS side.
  storedText() {
    return JSON.stringify({ messages: [...this.messages.values()], drafts: [...this.drafts.values()] });
  }
}


// Each envelope keeps only this line's device entry, like encryption.for_device.
function forDevice(value, device) {
  if (Array.isArray(value)) return value.map((item) => forDevice(item, device));
  if (!value || typeof value !== "object") return value;

  return Object.fromEntries(Object.entries(value).map(([name, inner]) => {
    if (["e2e", "transcript_e2e", "transcript_sealed"].includes(name) && inner?.to) return [name, { ...inner, to: inner.to[device] ? { [device]: inner.to[device] } : {} }];

    return [name, forDevice(inner, device)];
  }));
}


class FakeSocket {
  constructor(server, email, device, protocol) {
    this.server = server;
    this.email = email;
    this.device = device;
    this.protocol = protocol;
    this.readyState = 0;
    this.listeners = {};
  }

  addEventListener(type, listener) {
    (this.listeners[type] ||= []).push(listener);
  }

  emit(type, event) {
    for (const listener of this.listeners[type] || []) listener(event);
  }

  send(text) {
    if (this.readyState !== 1) throw new Error("socket not open");

    const frame = JSON.parse(text);

    queueMicrotask(() => this.server.handle(this, frame));
  }

  deliver(frame) {
    if (this.readyState !== 1) return;

    const shown = JSON.stringify(forDevice(frame, this.device));

    queueMicrotask(() => this.emit("message", { data: shown }));
  }

  close() {
    if (this.readyState === 3) return;

    this.readyState = 3;
    this.server.sockets.delete(this);
    queueMicrotask(() => this.emit("close", {}));
  }
}
