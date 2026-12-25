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
//     them in the typing box: the server never sees a draft's text. A draft can go into the
//     thread on a message that has none yet: the thread is started first (`open_thread`,
//     as the app's "Open thread" does), and nothing is sent in it. A draft can answer one
//     message of its conversation: the app opens it in reply mode, that message quoted
//     above the box, as if the member had tapped Reply (the reply travels inside the draft's
//     encryption). A draft can bring files from this computer: encrypted and uploaded here,
//     then named in the draft with what opens them. Only the member's app can put them in a
//     message: no function here sends a file
//   - fetches a file someone sent (`receivedFile`), only when asked for that one: checked
//     and decrypted here piece by piece, and handed to save-files.mjs to be written
//   - renames a thread (`rename_thread`, as the app's "Rename thread" does): the name is
//     sealed for every device of the thread's members, so the server never sees it
//   - pins and unpins a conversation in the member's chat list (`pin_conversation` /
//     `unpin_conversation`, as the app's "📌 Pin" does): the member's own mark, kept by the
//     server, so their phone and other devices show it at once
//   - groups threads in topics (`create_topic`, `move_thread_to_topic`, as the app's "Move
//     to topic…" does): a new topic's name is sealed for every device of the chat's
//     members; which thread is in which topic is shared by everyone in the chat
//   - pins and unpins a MESSAGE inside a conversation (`pin_message` / `unpin_message`, as
//     the app's "📌 Pin message" does): one per conversation, for everyone in it; the
//     server keeps only the message's id, and every member's devices show the pinned bar
//   - sends messages (`send`, sealed like the app's) that always end with SENT_BY_LABEL, so
//     everyone can tell a message the MCP sent from one the member typed
//
// History lives per device: a message sent before this device registered was never sealed
// for it, and stays unreadable here (the app on the member's phone can read it).

import { randomBytes } from "node:crypto";

import * as core from "../shared/e2e-core.js";
import { DamagedFile, describeFile, fileOfPayload, openEachPiece, sealedSize, sealFileInPieces } from "../shared/e2e-files.js";
import { loadOrCreateIdentity } from "./identity.mjs";
import { createLine } from "./line.mjs";
import { SignedOut } from "./auth.mjs";

// Added to every message this device sends, inside the encryption; it cannot be turned off.
export const SENT_BY_LABEL = "Sent by @Claude";

const PAGES_TO_READ_BACK = 40;            // 2000 messages per conversation per connect, at most
const SYNC_WAIT_BEFORE_READING_MS = 30000;
const UPLOAD_WAIT_MS = 2 * 60 * 60 * 1000;     // as long as the upload form lasts (e2e_files.py)
const DOWNLOAD_WAIT_MS = 2 * 60 * 60 * 1000;
const DOWNLOAD_STALLED_MS = 60 * 1000;         // nothing arrives for this long: given up


// A file could not be fetched. Its message never holds the file's address (a signed link).
export class DownloadFailed extends Error {
  name = "DownloadFailed";
}


export function createDevice({ settings, secrets, store, auth, openSocket, fetchImpl = fetch, log = () => {}, now = Date.now, downloadStalledMs = DOWNLOAD_STALLED_MS }) {
  let identity = null;
  let email = "";
  let line = null;
  let readying = null;
  let devices = [];
  let conversations = [];
  const topicStates = new Map();   // chat id -> its topics as the server last said: { revision, topics, threads }
  let members = [];
  let connected = null;              // resolves once the line is open, registered and listed
  let resolveConnected = () => {};
  let rejectConnected = () => {};
  let syncing = Promise.resolve();
  let pageQueue = Promise.resolve();
  const threadRoots = new Map();
  const seenThrough = new Map();      // conversation id -> newest message id read_messages showed

  newConnectedWait();

  return { ready, stop, listConversations, readConversation, writeDraft, writeDraftInThreadOn, receivedFile, renameThread, setPinned, pinMessage, unpinMessage, createTopic, moveThreadToTopic, sendMessage, thisDevice, memberName, sync: () => syncing };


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

      for (const state of frame.chat_topics || []) noteTopics(state);
    }

    // A chat's topics changed (its threads grouped under names, shared by its members).
    if (frame.type === "topics") noteTopics(frame);

    if (frame.type === "thread_root" && frame.message) threadRoots.set(frame.conversation_id, frame.message);

    // A thread's renames: opened as they come (a message key is used once), and the latest
    // kept on the thread's entry so its name shows without asking for the list again.
    if (frame.type === "thread_root") for (const rename of frame.renames || []) openRename(rename, frame.conversation_id);

    if (frame.type === "thread_renamed" && frame.rename) {
      const thread = find(frame.conversation_id);

      if (thread && String(frame.rename.at) >= String(thread.latest_rename?.at || "")) thread.latest_rename = frame.rename;

      return openRename(frame.rename, frame.conversation_id);
    }

    // A message pinned (or unpinned) for everyone in a conversation: kept on its entry, so
    // read_messages shows it without asking for the list again.
    if (frame.type === "message_pinned") {
      const conversation = find(frame.conversation_id);

      if (conversation) conversation.pinned_message = frame.pinned_message || null;
    }

    // Opened as they come (each kept in the state file); errors are only noted.
    if (frame.type === "message" && frame.message?.encrypted) return view(frame.message);

    if (frame.type === "voice_transcript") {
      return core.openTranscript({ store, identity, messageId: frame.message_id, conversationId: frame.conversation_id, envelope: frame.transcript_e2e, deviceById }).catch(() => {});
    }

    // "draft" frames (the member's waiting drafts) are for the typing box of the app: this
    // device never takes them.
  }


  // A chat's topic state ({ conversation_id, revision, topics, threads }: the server's
  // topics.py). The newest revision is kept, and every topic's latest name is opened as it
  // comes (a message key is used once; the plaintext stays in the state file).
  function noteTopics(state) {
    const known = topicStates.get(state.conversation_id);

    if (known && state.revision < known.revision) return;

    topicStates.set(state.conversation_id, { revision: state.revision || 0, topics: state.topics || [], threads: state.threads || {} });

    for (const topic of state.topics || []) if (topic.latest_rename) openTopicName(topic, state.conversation_id);
  }


  // The name of a topic as this device could open it, or "" (named before this device
  // was added: history lives per device).
  async function openTopicName(topic, chatId) {
    if (!topic.latest_rename) return "";

    const opened = await core.openTopicName({ store, identity, rename: topic.latest_rename, topicId: topic.id, conversationId: chatId, deviceById }).catch(() => null);

    return opened?.name || "";
  }


  // Every chat's topics for the tools: [{ id, chat_id, name, thread_ids }], oldest first.
  async function listTopics() {
    const listed = [];

    for (const [chatId, state] of topicStates) {
      for (const topic of state.topics) {
        const threadIds = Object.entries(state.threads).filter(([, topicId]) => topicId === topic.id).map(([threadId]) => threadId);

        listed.push({ id: topic.id, chat_id: chatId, name: await openTopicName(topic, chatId), thread_ids: threadIds });
      }
    }

    return listed;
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
          name: await threadName(conversation),
          root: conversation.root_message ? await view(conversation.root_message) : null,
          last: conversation.last_message ? await view(conversation.last_message) : null,
          replies: Number(conversation.root_message?.thread_reply_count || 0),
        });
      } else {
        entries.push({ ...conversation, isMain: conversation.id === main?.id, last: conversation.id === main?.id && mainLast ? await view(mainLast) : null });
      }
    }

    return { entries, topics: await listTopics(), registeredAt: (await store.readMeta()).registered_at };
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

    noteSeen(conversation.id, page.messages);

    const rootMessage = conversation.type === "thread" ? threadRoots.get(conversation.id) || conversation.root_message : null;

    return {
      conversation,
      messages,
      pinned: await pinnedOf(conversation, page.messages),
      name: await threadName(conversation),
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
        text: callLabel(message.via) || message.text || "",
        quote: message.reply_to?.preview || "",
        duration_seconds: message.voice?.duration_seconds || 0,
        locked: Boolean(message.no_transcribe),
      };
    }

    let payload;

    try {
      payload = await openPayload(message);
    } catch (error) {
      const meta = await store.readMeta();

      return { ...base, unreadable: sentBefore(message, meta.registered_at) ? "before_this_device" : "failed", reason: error.message };
    }

    const sentFile = fileOfPayload(payload);
    const opened = {
      ...base,
      kind: sentFile ? "file" : payload.kind || "text",
      text: sentFile ? sentFile.caption : payload.text || "",
      ...(sentFile ? { file: { name: sentFile.attachment.name, size: sentFile.attachment.size } } : {}),
      quote: payload.reply_preview || "",
      duration_seconds: Number(payload.file?.duration_seconds || 0),
      locked: payload.kind === "voice" && Boolean(payload.no_transcribe || message.no_transcribe),
    };

    // Sealed by the server for every device of the members: opened from the message each
    // time, so nothing of it is lost while this Mac is off.
    if (message.transcript_sealed && !opened.locked) {
      opened.transcript = await core.openSharedTranscript({ identity, messageId: message.id, conversationId: message.conversation_id, sealed: message.transcript_sealed }).catch(() => null);
    }

    // Sealed by the sender's device: a call's recording, or an older app.
    if (message.transcript_e2e && !opened.transcript && !opened.locked) {
      opened.transcript = await core.openTranscript({ store, identity, messageId: message.id, conversationId: message.conversation_id, envelope: message.transcript_e2e, deviceById }).catch(() => null);
    }

    return opened;
  }


  // What an encrypted message says (from this device's own copy once it was opened).
  async function openPayload(message) {
    return core.asMessagePayload(await core.openEnvelope({
      store,
      identity,
      envelope: message.e2e,
      conversationId: message.conversation_id || "main",
      id: message.id,
      ownCopyId: `client:${message.client_message_id}`,
      deviceById,
    }));
  }


  // The conversation's pinned message, opened here (from the page just read, else the copy
  // the list carried): { by_name, message }, message null when this device does not have
  // it. Null when nothing is pinned.
  async function pinnedOf(conversation, pageMessages) {
    const pinned = conversation?.pinned_message;

    if (!pinned?.message_id) return null;

    const message = pageMessages.find((candidate) => candidate.id === pinned.message_id) || pinned.message;

    return { by_name: pinned.by_name || "", message_id: pinned.message_id, message: message ? await view(message) : null };
  }


  // The name a member gave a thread (its latest rename, opened here), or "" for the name
  // taken from its root message: never renamed, reset, or renamed before this device was
  // added (history lives per device).
  async function threadName(conversation) {
    if (conversation?.type !== "thread" || !conversation.latest_rename) return "";

    return (await openRename(conversation.latest_rename, conversation.id))?.name || "";
  }


  function openRename(rename, conversationId) {
    return core.openRename({ store, identity, rename, conversationId, deviceById }).catch(() => null);
  }


  async function deviceById(deviceId) {
    const known = devices.find((device) => device.device_id === deviceId);

    if (known || !line?.isOpen()) return known || null;

    // A device added since the list came: ask for a fresh one, once.
    devices = (await line.request({ action: "e2e_keys" }, (frame) => frame.type === "e2e_keys").catch(() => ({ devices }))).devices || devices;

    return devices.find((device) => device.device_id === deviceId) || null;
  }


  // ---------- drafting ----------

  // With `replyToId`, the draft answers that message of the conversation (refused here,
  // before anything is sealed, when the conversation does not have it). Returns
  // { conversation, devicesReached, sealed, replyTo } or { problem }. `files` (opened by
  // local-files.mjs) come with it; the text is then their caption, and may be empty.
  async function writeDraft(conversationId, text, replyToId = null, files = []) {
    await ready();

    const conversation = conversationId ? find(conversationId) : mainChat();
    const clean = String(text || "").trim();

    if (!conversation) return { problem: "no_conversation" };

    const problem = draftProblem(conversation, clean, files);

    if (problem) return problem;

    const reply = await replyTarget(conversation, replyToId);

    if (reply.problem) return reply;

    const unread = await unreadSinceLastRead(conversation);

    if (unread) return unread;

    return sealAndSaveDraft(conversation, clean, reply.replyTo, files);
  }


  // A draft for the thread on a message of a chat (the main chat unless `chatId` names
  // another), started first when it has none, the way the app's "Open thread" does
  // (`open_thread`): the thread is then in the member's own list only, and the others see
  // it once a message is sent in it. The text is checked before anything is started.
  // With `replyToId`, the draft answers that message of the thread, which must already
  // exist here (a thread started now holds no message to answer).
  // Returns what writeDraft does, plus { thread, startedHere }, or { problem }.
  async function writeDraftInThreadOn(messageId, chatId, text, replyToId = null, files = []) {
    await ready();

    const chat = chatId ? find(chatId) : mainChat();
    const clean = String(text || "").trim();

    if (!chat) return { problem: "no_conversation" };
    if (chat.type === "thread") return { problem: "not_a_chat" };

    const problem = draftProblem(chat, clean, files);

    if (problem) return problem;

    // The message being answered is in the chat: what was said there since it was last
    // read counts too. A thread already on the message must be read as well.
    const unreadInChat = await unreadSinceLastRead(chat);

    if (unreadInChat) return unreadInChat;

    let reply = { replyTo: null };

    if (replyToId) {
      const existing = knownThreadOn(String(messageId || ""), chat);

      if (!existing) return { problem: "no_reply_message", replyToId: String(replyToId) };

      reply = await replyTarget(existing, replyToId);

      if (reply.problem) return reply;
    }

    const opened = await threadOn(String(messageId || ""), chat);

    if (opened.problem) return opened;

    const unreadInThread = opened.startedHere ? null : await unreadSinceLastRead(opened.thread);

    if (unreadInThread) return unreadInThread;

    const result = await sealAndSaveDraft(opened.thread, clean, reply.replyTo, files);

    return { ...result, thread: opened.thread, startedHere: opened.startedHere };
  }


  // The thread on a message: the one this device already knows, else the one the server
  // starts (or finds: a thread nobody has written in yet is in its starter's list only).
  async function threadOn(messageId, chat) {
    const known = knownThreadOn(messageId, chat);

    if (known) return { thread: known, startedHere: false };

    const answer = await line.request(
      { action: "open_thread", conversation_id: chat.id, message_id: messageId },
      (frame) => (frame.type === "thread_opened" && frame.conversation?.root_message_id === messageId) || (frame.type === "thread_failed" && frame.message_id === messageId),
    );

    if (answer.type === "thread_failed") return { problem: "no_message" };

    const thread = answer.conversation;

    conversations = [...conversations.filter((conversation) => conversation.id !== thread.id), thread];

    return { thread, startedHere: true };
  }


  function knownThreadOn(messageId, chat) {
    return conversations.find((conversation) => conversation.type === "thread" && conversation.root_message_id === messageId && (conversation.parent_conversation_id || mainChat()?.id) === chat.id) || null;
  }


  // The message a draft or a sent message answers, as the app's Reply holds it: { id,
  // sender_name, sender_email, preview } (the preview written from this device's copy, as
  // the app's replyPreviewOf does). { replyTo: null } when no id is given; { problem:
  // "no_reply_message" } when the conversation does not have that message, or it is
  // further back than this device reads (it cannot be checked here, so it is not used).
  async function replyTarget(conversation, replyToId) {
    if (!replyToId) return { replyTo: null };

    const id = String(replyToId);
    const found = await findInHistory(conversation, id);

    if (!found.message) return { problem: "no_reply_message", replyToId: id };

    const viewed = await view(found.message);

    return { replyTo: { id, sender_name: viewed.sender_name || "", sender_email: viewed.sender_email || "", preview: replyPreviewOf(viewed) } };
  }


  // A draft or a message must answer the conversation as it is now: when it has messages
  // newer than the last read_messages of it (in this process), or was never read, nothing
  // is drafted or sent, and those messages come back ({ problem: "unread", conversation,
  // messages }) so the text can be written again knowing them (e.g. that the previous
  // draft was already sent). They count as read from then on.
  async function unreadSinceLastRead(conversation) {
    const page = await fetchPage(conversation.id);
    const newest = page.messages.at(-1);

    if (!newest || seenThrough.get(conversation.id) === newest.id) return null;

    const neverRead = !seenThrough.has(conversation.id);
    const lastSeen = seenThrough.get(conversation.id) || "";
    const unseen = page.messages.filter((message) => message.id > lastSeen).slice(-20);
    const messages = [];

    for (const message of unseen) messages.push(await view(message));

    noteSeen(conversation.id, page.messages);

    return { problem: "unread", conversation, messages, neverRead };
  }


  // Read up to its newest message ("" for a conversation read while still empty).
  function noteSeen(conversationId, pageMessages) {
    seenThrough.set(conversationId, pageMessages.at(-1)?.id || "");
  }


  function draftProblem(conversation, clean, files) {
    if (files.length && !conversation.encrypted) return { problem: "files_need_encryption" };
    if (!clean && !files.length) return { problem: "empty" };
    if (clean.length > core.MAX_DRAFT_LENGTH) return { problem: "too_long", length: clean.length };

    return null;
  }


  async function sealAndSaveDraft(conversation, clean, replyTo = null, files = []) {
    const requestId = randomBytes(8).toString("hex");
    let frame;

    // A draft without encryption is plain text on the server, which keeps no reply for it.
    if (replyTo && !conversation.encrypted) return { problem: "reply_needs_encryption" };

    if (conversation.encrypted) {
      const targets = core.recipientsAmong(devices, [email], identity.deviceId);

      if (targets.length === 0) return { problem: "no_other_device" };

      const uploaded = [];

      for (const file of files) {
        const result = await uploadFile(file);

        if (result.problem) return result;

        uploaded.push(result);
      }

      const draftId = randomBytes(16).toString("hex");
      const e2e = await core.seal({
        store,
        identity,
        targets,
        conversationId: conversation.id,
        payload: { kind: core.DRAFT_KIND, draft_id: draftId, text: clean, ...(replyTo ? { reply_to: replyTo } : {}), ...(uploaded.length ? { files: uploaded } : {}) },
        keepAs: `draft:${draftId}`,
      });

      frame = { action: "ai_draft", request_id: requestId, conversation_id: conversation.id, draft_id: draftId, e2e };
    } else {
      frame = { action: "ai_draft", request_id: requestId, conversation_id: conversation.id, text: clean };
    }

    const answer = await line.request(frame, (incoming) => (incoming.type === "ai_draft_saved" || incoming.type === "ai_draft_failed") && incoming.request_id === requestId);

    if (answer.type === "ai_draft_failed") return { problem: "refused", reason: answer.reason };

    return { conversation, devicesReached: Number(answer.devices_reached || 0), sealed: Boolean(conversation.encrypted), draftId: answer.draft_id, replyTo };
  }


  // One file, encrypted here and uploaded like the app's (web/e2e-files.js): the server
  // gets only its size. It waits in the storage for a day; it becomes a message only when
  // the member presses send in their app, which claims the upload. Returns what the draft
  // says of it, or { problem }.
  async function uploadFile(file) {
    const { ciphertext, seal } = await sealFileInPieces(file);
    const requestId = randomBytes(16).toString("hex");
    const link = await line.request(
      { action: "e2e_upload_link", client_message_id: requestId, size: ciphertext.size, kind: "file" },
      (incoming) => (incoming.type === "e2e_upload_link" || incoming.type === "send_failed") && incoming.client_message_id === requestId,
    );

    if (link.type === "send_failed") return { problem: "refused", reason: link.reason };

    const form = new FormData();

    for (const [name, value] of Object.entries(link.fields)) form.append(name, value);
    form.append("file", ciphertext);

    const uploadedAt = now();
    const answer = await fetchImpl(link.url, { method: "POST", body: form, signal: AbortSignal.timeout(UPLOAD_WAIT_MS) });

    if (!answer.ok) return { problem: "refused", reason: `the storage answered ${answer.status}` };

    return { attachment: describeFile({ id: link.upload_id, name: file.name, size: file.size, seal }), uploaded_at: uploadedAt };
  }


  // ---------- fetching a file someone sent ----------

  // The file of one message of a conversation (the main chat without an id): { message,
  // name, size, download }, or { problem }. Nothing is fetched until download(onPiece) is
  // called: it hands on the opened pieces in order, and what it handed on is the file only
  // once it returns (openEachPiece). It throws DamagedFile or DownloadFailed, or whatever
  // onPiece threw. The message is read from the history again, so its link is a fresh one.
  async function receivedFile(conversationId, messageId) {
    await ready();

    const conversation = conversationId ? find(String(conversationId)) : mainChat();
    const id = String(messageId || "");

    if (!conversation) return { problem: "no_conversation" };
    if (!id) return { problem: "no_message" };

    const found = await findInHistory(conversation, id);

    if (found.missing) return { problem: "no_message" };
    if (!found.message) return { problem: "too_far_back" };

    const message = await view(found.message);

    if (message.unreadable) return { problem: "unreadable", why: message.unreadable };
    if (message.kind !== "file") return { problem: "not_a_file", kind: message.kind };

    const { attachment } = fileOfPayload(await openPayload(found.message));
    const link = found.message.file?.url;

    if (!link) return { problem: "file_gone" };

    return { message, name: attachment.name, size: attachment.size, download: (onPiece) => downloadPieces(link, attachment, onPiece) };
  }


  async function downloadPieces(link, attachment, onPiece) {
    const connection = new AbortController();
    const givesUpAt = Date.now() + DOWNLOAD_WAIT_MS;
    let reader = null;

    // Each wait for the storage has its own clock; the time spent writing does not count.
    // The clock ends the wait by itself: aborting a fetch whose answer has begun does not
    // always end a read of it (Node 23).
    const fromStorage = async (work) => {
      let clock;
      const silence = new Promise((_, reject) => {
        clock = setTimeout(() => reject(new DownloadFailed("the storage stopped answering")), Math.max(0, Math.min(downloadStalledMs, givesUpAt - Date.now())));
      });

      try {
        return await Promise.race([work(), silence]);
      } catch (error) {
        throw error instanceof DownloadFailed ? error : new DownloadFailed(`the download broke off (${error.cause?.code || error.name})`);
      } finally {
        clearTimeout(clock);
      }
    };

    try {
      const response = await fromStorage(() => fetchImpl(link, { redirect: "error", signal: connection.signal }));

      if (!response.ok) throw new DownloadFailed(`the storage no longer has it, or its link has expired (it answered ${response.status})`);

      const stated = Number(response.headers.get("Content-Length"));

      // Seen at once, before 100 MB of something else is downloaded; each piece is checked anyway.
      if (stated && stated !== sealedSize(attachment.size)) throw new DamagedFile("the stored file has another size");

      reader = response.body.getReader();

      await openEachPiece({ read: () => fromStorage(() => reader.read()) }, attachment, { onPiece });
    } catch (error) {
      reader?.cancel().catch(() => {});
      connection.abort();
      throw error;
    }
  }


  // ---------- renaming a thread ----------

  // Gives a thread a name (an empty name puts the default one back), as the app's "Rename
  // thread" does: sealed for every device of the thread's members (this device keeps its
  // own copy), so the server keeps and relays only the envelope. Returns { thread, name }
  // once the server has relayed it, or { problem }.
  async function renameThread(threadId, name) {
    await ready();

    const thread = find(String(threadId || ""));
    const clean = String(name ?? "").trim();

    if (!thread || thread.type !== "thread") return { problem: "no_thread" };
    if (clean.length > core.MAX_THREAD_NAME_LENGTH) return { problem: "too_long", length: clean.length };

    const renameId = randomBytes(16).toString("hex");
    let frame;

    if (thread.encrypted) {
      const memberEmails = thread.member_emails?.length ? thread.member_emails : members.map((member) => member.email);
      const targets = core.recipientsAmong(devices, memberEmails, identity.deviceId);

      if (targets.length === 0) return { problem: "no_recipients" };

      const e2e = await core.seal({
        store,
        identity,
        targets,
        conversationId: thread.id,
        payload: { kind: core.RENAME_KIND, rename_id: renameId, name: clean },
        keepAs: `rename:${renameId}`,
      });

      frame = { action: "rename_thread", conversation_id: thread.id, rename_id: renameId, e2e };
    } else {
      frame = { action: "rename_thread", conversation_id: thread.id, rename_id: renameId, name: clean };
    }

    // The server answers a refusal to this line only, and relays a kept rename to every
    // open line of the members, this one included.
    const answer = await line.request(
      frame,
      (incoming) => (incoming.type === "thread_renamed" && incoming.rename?.id === renameId) || (incoming.type === "thread_rename_failed" && incoming.rename_id === renameId),
    );

    if (answer.type === "thread_rename_failed") return { problem: "refused", reason: answer.reason };

    return { thread, name: clean };
  }


  // ---------- pinning in the chat list ----------

  // Pins (or unpins) a conversation in the member's chat list, as the app's "📌 Pin" /
  // "Unpin" does: the member's own mark, kept by the server, which sends every open line
  // of theirs the new list (this one included), or answers this line with "pin_refused"
  // (at most 5 pinned). No conversation id means the main chat. Returns { conversation,
  // pinned, changed, leftArchive } once the server's list says so, or { problem }.
  async function setPinned(conversationId, pinned) {
    await ready();

    const conversation = conversationId ? find(String(conversationId)) : mainChat();

    if (!conversation) return { problem: "no_conversation" };

    const answer = await line.request(
      { action: pinned ? "pin_conversation" : "unpin_conversation", conversation_id: conversation.id },
      (incoming) => isPinRefusal(incoming, conversation.id) || isListWithPin(incoming, conversation.id, pinned),
    );

    if (answer.type === "pin_refused") return { problem: "refused", reason: answer.reason };

    return { conversation, pinned, changed: Boolean(conversation.pinned) !== pinned, leftArchive: pinned && Boolean(conversation.archived) };
  }


  // ---------- topics (a chat's threads grouped under a name, shared by its members) ----------

  // A new topic in a chat (the main chat unless `chatId` names another, or the chat of
  // `threadId`), optionally with that thread put into it at once, as the app's "+ New
  // topic…" does: the name is sealed for every device of the chat's members (this device
  // keeps its own copy), so the server keeps and relays only the envelope. Returns
  // { chat, topic: { id, name }, thread } once the server's new topic state is here, or
  // { problem }.
  async function createTopic(chatId, name, threadId) {
    await ready();

    const thread = threadId ? await knownThread(threadId) : null;

    if (threadId && !thread) return { problem: "no_thread" };

    const chat = chatId ? find(String(chatId)) : thread ? chatOf(thread) : mainChat();
    const clean = String(name ?? "").trim();

    if (!chat || chat.type === "thread") return { problem: "no_chat" };
    if (thread && chatOf(thread)?.id !== chat.id) return { problem: "thread_of_another_chat" };
    if (!clean) return { problem: "empty_name" };
    if (clean.length > core.MAX_TOPIC_NAME_LENGTH) return { problem: "too_long", length: clean.length };

    const topicId = randomBytes(16).toString("hex");
    const renameId = randomBytes(16).toString("hex");
    const named = await sealedTopicName(chat, topicId, renameId, clean);

    if (named.problem) return named;

    // The server answers a refusal to this line only ("topic_failed", then the state as
    // it is), and tells a made topic to every open line of the members, this one included.
    const answer = await line.request(
      { action: "create_topic", conversation_id: chat.id, topic_id: topicId, rename_id: renameId, ...named, ...(thread ? { thread_id: thread.id } : {}) },
      (frame) => (isTopicsOf(frame, chat.id) && frame.topics.some((topic) => topic.id === topicId)) || (isTopicRefusal(frame, "create_topic") && frame.topic_id === topicId),
    );

    if (answer.type === "topic_failed") return { problem: "refused", reason: answer.reason };

    return { chat: { ...chat, isMain: chat.id === mainChat()?.id }, topic: { id: topicId, name: clean }, thread };
  }


  // A topic's name as it travels, exactly as the app's: { e2e } sealed through the ratchet
  // for every device of the chat's members, or { name } in a chat without encryption.
  async function sealedTopicName(chat, topicId, renameId, name) {
    if (!chat.encrypted) return { name };

    const targets = core.recipientsAmong(devices, memberEmailsOf(chat), identity.deviceId);

    if (targets.length === 0) return { problem: "no_recipients" };

    const e2e = await core.seal({
      store,
      identity,
      targets,
      conversationId: chat.id,
      payload: { kind: core.TOPIC_NAME_KIND, chat_id: chat.id, topic_id: topicId, rename_id: renameId, name },
      keepAs: `topic-name:${renameId}`,
    });

    return { e2e };
  }


  // Puts a thread into a topic of its chat (from none, or from another one), or, with
  // `topicId` null, takes it out so it stands on its own again; as the app's "Move to
  // topic…" and "Remove from topic". Nothing is sent when it is already there (or already
  // out). Returns { thread, topic, from, unchanged } (topic and from: { id, name } or
  // null) once the server's new topic state is here, or { problem }.
  async function moveThreadToTopic(threadId, topicId) {
    await ready();

    const thread = await knownThread(threadId);

    if (!thread) return { problem: "no_thread" };

    const chat = chatOf(thread);

    if (!chat) return { problem: "no_chat" };

    const wanted = topicId == null ? null : String(topicId);
    const from = await topicHolding(thread, chat);
    const topic = wanted ? await topicNamed(wanted, chat) : null;

    if (wanted && !topic) return { problem: "no_topic" };
    if ((from?.id || null) === wanted) return { thread, topic, from, unchanged: true };

    const answer = await line.request(
      { action: "move_thread_to_topic", conversation_id: thread.id, topic_id: wanted },
      (frame) => (isTopicsOf(frame, chat.id) && (frame.threads?.[thread.id] || null) === wanted) || (isTopicRefusal(frame, "move_thread_to_topic") && frame.conversation_id === thread.id),
    );

    if (answer.type === "topic_failed") return { problem: "refused", reason: answer.reason };

    return { thread, topic, from, unchanged: false };
  }


  // The topic a thread is in now, as { id, name }, or null.
  function topicHolding(thread, chat) {
    const holderId = topicStates.get(chat.id)?.threads[thread.id];

    return holderId ? topicNamed(holderId, chat) : null;
  }


  // A topic of this chat as { id, name } (its name as this device could open it), or null.
  async function topicNamed(topicId, chat) {
    const topic = topicStates.get(chat.id)?.topics.find((known) => known.id === topicId);

    return topic ? { id: topic.id, name: await openTopicName(topic, chat.id) } : null;
  }


  // The thread with this id in the member's list; the list is asked for again, once, when
  // it is not known here (a thread started on another device a moment ago).
  async function knownThread(threadId) {
    const id = String(threadId || "");
    const isIt = (conversation) => conversation.id === id && conversation.type === "thread";

    if (!conversations.some(isIt)) await line.request({ action: "conversations" }, (frame) => frame.type === "conversations").catch(() => {});

    return conversations.find(isIt) || null;
  }


  // The chat a thread hangs from.
  function chatOf(thread) {
    return thread.parent_conversation_id ? find(thread.parent_conversation_id) : mainChat();
  }


  function memberEmailsOf(conversation) {
    return conversation.member_emails?.length ? conversation.member_emails : members.map((member) => member.email);
  }


  // ---------- pinning a message inside a conversation ----------

  // Pins a message for everyone in its conversation, as the app's "📌 Pin message" does
  // (message_pins.py): one pinned message per conversation, so it takes the place of the
  // one pinned before. Only the message's id goes to the server, which tells every open
  // line of the members (this one included) with "message_pinned", or answers this line
  // with "message_pin_failed". No conversation id means the main chat. An unknown
  // conversation or message is refused here, without asking for the pin. Returns
  // { conversation, message, changed, replaced } or { problem }.
  async function pinMessage(conversationId, messageId) {
    await ready();

    const conversation = conversationId ? find(String(conversationId)) : mainChat();
    const id = String(messageId || "");

    if (!conversation) return { problem: "no_conversation" };
    if (!id) return { problem: "no_message" };

    const found = await findInHistory(conversation, id);

    if (found.missing) return { problem: "no_message" };

    const message = found.message ? await view(found.message) : null;
    const previous = conversation.pinned_message?.message_id || "";

    if (previous === id) return { conversation, message, changed: false, replaced: false };

    const answer = await line.request(
      { action: "pin_message", conversation_id: conversation.id, message_id: id },
      (incoming) => isMessagePinAnswer(incoming, conversation.id, false) && (incoming.type === "message_pin_failed" ? incoming.message_id === id : incoming.pinned_message?.message_id === id),
    );

    if (answer.type === "message_pin_failed") return { problem: "refused", reason: answer.reason };

    return { conversation, message, changed: true, replaced: Boolean(previous) };
  }


  // Unpins the conversation's pinned message for everyone in it, as the ✕ on the app's
  // pinned bar does. The unpin names the message this device knows as pinned, so it never
  // takes away a pin someone made in the meantime (the server refuses that). Returns
  // { conversation, changed } or { problem }.
  async function unpinMessage(conversationId) {
    await ready();

    const conversation = conversationId ? find(String(conversationId)) : mainChat();

    if (!conversation) return { problem: "no_conversation" };

    const pinnedId = conversation.pinned_message?.message_id || "";

    if (!pinnedId) return { conversation, changed: false };

    const answer = await line.request(
      { action: "unpin_message", conversation_id: conversation.id, message_id: pinnedId },
      (incoming) => isMessagePinAnswer(incoming, conversation.id, true) && (incoming.type === "message_pin_failed" || !incoming.pinned_message),
    );

    if (answer.type === "message_pin_failed") return { problem: "refused", reason: answer.reason };

    return { conversation, changed: true };
  }


  // A message of a conversation by its id, looked for from the newest page back (an id
  // begins with the time it was sent, so the pages before an older id cannot hold it):
  // { message }, { missing: true } when the conversation does not have it, or {} when it
  // is further back than this device reads (the server then decides).
  async function findInHistory(conversation, messageId) {
    let before = null;

    for (let count = 0; count < PAGES_TO_READ_BACK; count += 1) {
      const page = await fetchPage(conversation.id, before);
      const message = page.messages.find((candidate) => candidate.id === messageId);
      const oldest = page.messages[0];

      if (message) return { message };
      if (!oldest || page.start || oldest.id < messageId) return { missing: true };

      before = oldest.id;
    }

    return {};
  }


  // ---------- sending ----------

  // With `replyToId`, the message answers that message of the conversation, as the app's
  // Reply does (its quote sealed inside the message; refused here when the conversation
  // does not have it). Returns { conversation, text, replyTo } (the text as sent, label
  // included) or { problem }.
  async function sendMessage(conversationId, text, replyToId = null) {
    await ready();

    const conversation = conversationId ? find(conversationId) : mainChat();
    const clean = String(text || "").trim();

    if (!conversation) return { problem: "no_conversation" };
    if (!clean) return { problem: "empty" };

    const labelled = withSentByLabel(clean);

    if (labelled.length > core.MAX_DRAFT_LENGTH) return { problem: "too_long", length: labelled.length };

    const reply = await replyTarget(conversation, replyToId);

    if (reply.problem) return reply;

    const replyTo = reply.replyTo;
    const unread = await unreadSinceLastRead(conversation);

    if (unread) return unread;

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
        payload: { kind: "text", text: labelled, reply_preview: replyTo?.preview || "", file: null },
        keepAs: `client:${clientMessageId}`,
      });

      frame = { action: "send", conversation_id: conversation.id, client_message_id: clientMessageId, kind: "text", e2e, reply_to: replyTo?.id ?? null, upload_id: null };
    } else {
      frame = { action: "send", conversation_id: conversation.id, client_message_id: clientMessageId, text: labelled, reply_to: replyTo?.id ?? null, reply_preview: replyTo?.preview ?? null };
    }

    const answer = await line.request(frame, (incoming) => isAnswerTo(incoming, clientMessageId));

    if (answer.type === "send_failed") return { problem: "refused", reason: answer.reason };

    return { conversation, text: labelled, replyTo };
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


// A reply's quote of the message it answers, as the app writes it (messages-view.js
// replyPreviewOf, in English): the text, "📷 caption" for a photo, "🎤 Voice message"
// for a voice message, at most 140 characters. "" for a message this device cannot read
// (the member's app then quotes it from its own copy, when it has one).
export function replyPreviewOf(viewed) {
  let preview = viewed.text || "";

  if (viewed.unreadable) preview = "";
  else if (viewed.kind === "voice") preview = "🎤 Voice message";
  else if (viewed.kind === "file") preview = `📎 ${viewed.file.name}`;
  else if (viewed.kind === "photo") preview = `📷 ${viewed.text || "Photo"}`;

  return preview.length > 140 ? `${preview.slice(0, 139)}…` : preview;
}


export function withSentByLabel(text) {
  return `${text}\n\n${SENT_BY_LABEL}`;
}


function isPinRefusal(frame, conversationId) {
  return frame.type === "pin_refused" && frame.conversation_id === conversationId;
}


// The member's list, saying the conversation is pinned (or is not) as was asked.
function isListWithPin(frame, conversationId, pinned) {
  if (frame.type !== "conversations") return false;

  const listed = (frame.conversations || []).find((conversation) => conversation.id === conversationId);

  return Boolean(listed?.pinned) === pinned;
}


// A chat's whole topic state, as the server sends it after every change.
function isTopicsOf(frame, chatId) {
  return frame.type === "topics" && frame.conversation_id === chatId && Array.isArray(frame.topics);
}


function isTopicRefusal(frame, action) {
  return frame.type === "topic_failed" && frame.action === action;
}


// The server's word on a message pin (or unpin) in a conversation: "message_pinned", sent
// to every member's lines, or "message_pin_failed", to the asking line only.
function isMessagePinAnswer(frame, conversationId, unpinning) {
  if (frame.conversation_id !== conversationId) return false;
  if (frame.type === "message_pin_failed") return Boolean(frame.unpinning) === unpinning;

  return frame.type === "message_pinned";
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


function callLabel(via) {
  if (via === "call_missed") return "Missed call";
  if (via === "call_declined") return "Call declined";

  return "";
}
