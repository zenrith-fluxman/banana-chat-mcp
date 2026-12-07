// A stand-in for the chat server (the WebSocket Lambda) and for the members' apps, for the
// unit tests: it speaks the same frames (e2e_register, e2e_keys, conversations, history in
// frames with `last`/`start`, ai_draft, live messages), hands each line only its own
// envelope entries, and the "apps" seal and open with the very same core as the browser
// (web/e2e-core.js), each with an in-memory store.

import * as core from "../shared/e2e-core.js";
import { generateKeyPair, toBase64Url } from "../shared/e2e-ratchet.js";

export const ELIE = "elie@example.com";
export const URI = "uri@example.com";
const NAMES = { [ELIE]: "Elie", [URI]: "Uri" };
const TOKENS = { "token-elie": ELIE, "token-uri": URI };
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


export class FakeChat {
  constructor({ encrypted = true } = {}) {
    this.encrypted = encrypted;
    this.devices = [];                 // the server's device-keys table
    this.sockets = new Set();
    this.messages = new Map([["main", []]]);
    this.threads = [];                 // { id, root_message_id }
    this.drafts = new Map();           // email -> { conversation id -> draft }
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

  startThread(rootMessage) {
    const id = `t-${rootMessage.id.slice(-6)}`;

    this.threads.push({ id, root_message_id: rootMessage.id });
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
    if (frame.action === "conversations") return reply(this.listFrame());

    if (frame.action === "history") {
      const conversationId = frame.conversation_id || "main";

      if (conversationId === "main" && !frame.before) reply(this.listFrame());

      if (conversationId !== "main" && !frame.before) {
        const thread = this.threads.find((entry) => entry.id === conversationId);

        reply({ type: "thread_root", conversation_id: conversationId, message: this.find(thread.root_message_id) });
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

    if (frame.action === "ai_draft") return this.aiDraft(socket, frame);
    if (frame.action === "send") return this.sendFromLine(socket, frame);
  }

  // A message sent over a line (the MCP's send_message), sealed or plaintext like the app's.
  sendFromLine(socket, frame) {
    const fail = (reason) => socket.deliver({ type: "send_failed", client_message_id: frame.client_message_id, reason });

    if (frame.e2e && frame.e2e.from_device !== socket.device) return fail("not this line's device");
    if (!frame.e2e && this.encrypted) return fail("this conversation is end-to-end encrypted");

    const fields = frame.e2e
      ? { conversation_id: frame.conversation_id, client_message_id: frame.client_message_id, encrypted: true, kind: "text", e2e: frame.e2e }
      : { conversation_id: frame.conversation_id, client_message_id: frame.client_message_id, text: frame.text };

    this.broadcast({ type: "message", message: this.save(socket.email, fields) });
  }

  aiDraft(socket, frame) {
    const own = new Set(this.devices.filter((device) => device.email === socket.email).map((device) => device.device_id));
    const fail = (reason) => socket.deliver({ type: "ai_draft_failed", request_id: frame.request_id, reason });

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

  listFrame() {
    const entries = [{ id: "main", type: "chat", title: "Uri", encrypted: this.encrypted, member_emails: [ELIE, URI] }];

    for (const thread of this.threads) {
      const messages = this.messages.get(thread.id);

      entries.push({ id: thread.id, type: "thread", parent_conversation_id: "main", root_message_id: thread.root_message_id, root_message: this.find(thread.root_message_id), last_message: messages.at(-1) || null, created_at: thread.root_message_id, encrypted: this.encrypted, member_emails: [ELIE, URI] });
    }

    return { type: "conversations", conversations: entries, members: [{ email: ELIE, name: "Elie" }, { email: URI, name: "Uri" }] };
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
    if ((name === "e2e" || name === "transcript_e2e") && inner?.to) return [name, { ...inner, to: inner.to[device] ? { [device]: inner.to[device] } : {} }];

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
