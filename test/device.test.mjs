// The local MCP device against a mocked chat server (fake-chat.mjs): registration, reading
// what it was sent (live and from history, after a restart too), the per-device history
// rule, drafts sealed to the member's own devices, reconnecting, and the state file.
//
//   node --test mcp-local/test/

import assert from "node:assert/strict";
import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as core from "../shared/e2e-core.js";
import { createDevice } from "../lib/device.mjs";
import { memorySecrets } from "../lib/secrets.mjs";
import { openStateFile } from "../lib/state-file.mjs";
import { createToolHandler } from "../lib/tools.mjs";
import { ELIE, FakeChat, URI } from "./fake-chat.mjs";

const SETTINGS = { socketUrl: "wss://chat.example/live", deviceName: "Claude on Mac" };


function fakeAuth(email = ELIE) {
  return {
    email: async () => email,
    isSignedIn: async () => Boolean(email),
    accessToken: async () => (email === ELIE ? "token-elie" : "token-uri"),
    startSignIn: () => { fakeAuth.started = true; return Promise.resolve(); },
  };
}


async function start(chat, { home = null, secrets = memorySecrets(), auth = fakeAuth() } = {}) {
  home ||= await mkdtemp(join(tmpdir(), "banana-mcp-test-"));

  const store = await openStateFile({ home, secrets });
  const device = createDevice({ settings: SETTINGS, secrets, store, auth, openSocket: chat.openSocket, now: () => chat.clock });
  const callTool = createToolHandler({ device, auth });

  return { home, secrets, store, device, callTool, text: async (name, args) => (await callTool(name, args)).content[0].text };
}


async function family(options) {
  const chat = new FakeChat(options);
  const elieApp = await chat.addApp("Safari on iPhone", ELIE);
  const uriApp = await chat.addApp("Chrome on Android", URI);

  return { chat, elieApp, uriApp };
}


test("first start makes keys, keeps them in the Keychain and registers as Claude on Mac", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();

  const registered = chat.devices.find((device) => device.device_name === "Claude on Mac");
  const identity = await local.secrets.get("identity");

  assert.equal(registered.email, ELIE);
  assert.equal(identity.device_id, registered.device_id);
  assert.ok(identity.ecdh_private_pkcs8 && identity.mlkem_seed);
  assert.equal(Buffer.from(registered.mlkem_public, "base64url").length, 1184);
  assert.ok(await local.secrets.get("state-key"));

  // The line names the device once it is registered: the next connect carries it.
  local.device.stop();
  const again = await start(chat, { home: local.home, secrets: local.secrets });

  await again.device.ready();
  assert.equal(chat.devices.filter((device) => device.device_name === "Claude on Mac").length, 1);
  assert.ok([...chat.sockets].some((socket) => socket.device === registered.device_id));
  again.device.stop();
});


test("it reads what Uri sends, decrypted, live and after a restart from its own copy", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();
  await chat.send("Chrome on Android", { kind: "text", text: "dinner at 8?" });
  await new Promise((resolve) => setTimeout(resolve, 50));

  const stored = await readFile(join(local.home, "state.enc"), "utf8");
  assert.ok(!stored.includes("dinner"), "the state file is encrypted");
  assert.equal((await stat(join(local.home, "state.enc"))).mode & 0o777, 0o600);

  assert.match(await local.text("read_messages", {}), /Uri: dinner at 8\?/);
  local.device.stop();

  // A message key is used once: after a restart the text comes from the state file.
  const restarted = await start(chat, { home: local.home, secrets: local.secrets });
  assert.match(await restarted.text("read_messages", {}), /Uri: dinner at 8\?/);
  restarted.device.stop();
});


test("history it was sent while it was not running is opened on the next start", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();
  local.device.stop();

  for (let count = 1; count <= 60; count += 1) await chat.send("Chrome on Android", { kind: "text", text: `message ${count}` });

  const restarted = await start(chat, { home: local.home, secrets: local.secrets });
  await restarted.device.ready();
  await restarted.device.sync();

  const plaintexts = (await readFile(join(local.home, "state.enc"))).length;
  assert.ok(plaintexts > 0);

  const answer = await restarted.text("read_messages", { limit: 50 });
  assert.match(answer, /message 60/);
  assert.match(answer, /message 11\b/);
  assert.doesNotMatch(answer, /can't be read/);
  restarted.device.stop();
});


test("messages from before this device are summed up; later ones it cannot open say so", async () => {
  const { chat } = await family();

  await chat.send("Chrome on Android", { kind: "text", text: "before the Mac" });
  chat.sendPlain(URI, "plaintext from long ago");

  const local = await start(chat);
  await local.device.ready();
  chat.advance(5000);
  await chat.send("Chrome on Android", { kind: "text", text: "not for the Mac" }, { onlyTo: ["Safari on iPhone"] });
  await chat.send("Chrome on Android", { kind: "text", text: "for everyone" });

  const answer = await local.text("read_messages", {});

  assert.match(answer, /1 earlier message\(s\) here were sent before this Mac's device \("Claude on Mac"\) was added/);
  assert.match(answer, /Uri: plaintext from long ago/);
  assert.match(answer, /Uri: \[can't be read on this device\]/);
  assert.match(answer, /Uri: for everyone/);
  assert.doesNotMatch(answer, /before the Mac/);
  local.device.stop();
});


test("photos, voice messages, automatic transcripts, the lock, replies and reactions", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();

  const question = await chat.send("Safari on iPhone", { kind: "text", text: "where are you?" });
  question.reactions = { [URI]: "👍" };
  await chat.send("Chrome on Android", { kind: "photo", text: "the view", file: { id: "f1" } }, { replyTo: { id: question.id, sender_name: "Elie" } });
  chat.messages.get("main").at(-1).reply_to = { id: question.id, sender_name: "Elie", preview: "" };
  chat.messages.get("main").at(-1).reply_to = { id: question.id, sender_name: "Elie" };
  await chat.send("Chrome on Android", { kind: "voice", text: "", file: { id: "f2", duration_seconds: 75 } }, { transcript: { text: "on my way home", language: "en", provider: "google" } });
  await chat.send("Chrome on Android", { kind: "voice", text: "", file: { id: "f3", duration_seconds: 9 }, no_transcribe: true }, { noTranscribe: true });

  const answer = await local.text("read_messages", {});

  assert.match(answer, /Elie: where are you\?  \(👍\)/);
  assert.match(answer, /Uri: \(replying to Elie: ""\) \[photo\] the view/);
  assert.match(answer, /Uri: \[voice message, 1:15\] \(automatic transcript, Google: "on my way home"\)/);
  assert.match(answer, /Uri: \[voice message, 0:09\] 🔒 \(the sender asked not to transcribe it\)/);
  local.device.stop();
});


test("a reply's quote comes from inside the encryption", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();

  const question = await chat.send("Safari on iPhone", { kind: "text", text: "tea or coffee?" });
  await chat.send("Chrome on Android", { kind: "text", text: "tea", reply_preview: "tea or coffee?" }, { replyTo: { id: question.id, sender_name: "Elie" } });

  assert.match(await local.text("read_messages", { limit: 1 }), /Uri: \(replying to Elie: "tea or coffee\?"\) tea/);
  local.device.stop();
});


test("threads: listed with their root and last message, read with thread_id", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();

  const root = await chat.send("Safari on iPhone", { kind: "text", text: "trip plans" });
  const threadId = chat.startThread(root);
  await chat.send("Chrome on Android", { kind: "text", text: "Lisbon?" }, { conversationId: threadId });
  root.thread_reply_count = 1;
  chat.broadcast(chat.listFrame());
  await new Promise((resolve) => setTimeout(resolve, 20));

  const list = await local.text("list_conversations", {});
  assert.match(list, /^Main chat \(no thread_id\)\. Last message \[.*\] Elie: "trip plans"/);
  assert.match(list, new RegExp(`Thread ${threadId}: on Elie's message "trip plans"\\. 1 reply\\. Last message \\[.*\\] Uri: "Lisbon\\?"`));

  const thread = await local.text("read_messages", { thread_id: threadId });
  assert.match(thread, /^Thread on Elie's message: "trip plans"/);
  assert.match(thread, /Uri: Lisbon\?/);

  assert.match(await local.text("read_messages", {}), new RegExp(`trip plans  \\[thread ${threadId}: 1 replies\\]`));
  assert.equal((await local.callTool("read_messages", { thread_id: "nope" })).isError, true);
  local.device.stop();
});


test("a draft is sealed to Elie's own other devices only and opens in their typing box", async () => {
  const { chat, elieApp } = await family();
  const local = await start(chat);

  await local.device.ready();

  // Elie's phone has its line open: it gets the draft at once.
  const phone = chat.openSocket(`wss://x?token=token-elie&protocol=2&device=${elieApp.identity.deviceId}`);
  const frames = [];
  phone.addEventListener("message", (event) => frames.push(JSON.parse(event.data)));
  await new Promise((resolve) => setTimeout(resolve, 10));

  const answer = await local.text("draft_message", { text: "  see you at 8?  " });
  assert.match(answer, /Draft placed in Elie's typing box, the main chat's \(app open on 1 device\(s\)\)\. Nothing was sent\./);
  assert.match(answer, /never saw it/);

  const [draftFrame] = frames.filter((frame) => frame.type === "draft");
  assert.deepEqual(Object.keys(draftFrame.draft.e2e.to), [elieApp.identity.deviceId]);

  const [, sent] = chat.received.find(([, frame]) => frame.action === "ai_draft");
  const uriDevice = chat.devices.find((device) => device.email === URI).device_id;
  assert.ok(!(uriDevice in sent.e2e.to), "never sealed for Uri");
  assert.ok(!chat.storedText().includes("see you at 8"), "the server holds no draft text");

  const opened = await core.openDraft({ store: elieApp.store, identity: elieApp.identity, draft: draftFrame.draft, conversationId: "main", deviceById: chat.deviceById, ownEmail: ELIE });
  assert.equal(opened.text, "see you at 8?");

  // The phone would refuse it as a chat message.
  const payload = await core.openEnvelope({ store: elieApp.store, identity: elieApp.identity, envelope: draftFrame.draft.e2e, conversationId: "main", id: `draft:${draftFrame.draft.draft_id}`, ownCopyId: "x", deviceById: chat.deviceById });
  assert.throws(() => core.asMessagePayload(payload), /not a chat message/);
  phone.close();
  local.device.stop();
});


test("with the app closed the draft waits, in a thread too; empty and unknown threads are refused", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();

  const root = await chat.send("Safari on iPhone", { kind: "text", text: "gift ideas" });
  const threadId = chat.startThread(root);
  chat.broadcast(chat.listFrame());
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.match(await local.text("draft_message", { text: "a book", thread_id: threadId }), /Draft saved for Elie in the thread's typing box; the app is closed/);
  assert.ok(chat.drafts.get(ELIE)[threadId].e2e);
  assert.equal((await local.callTool("draft_message", { text: "   " })).isError, true);
  assert.match(await local.text("draft_message", { text: "x", thread_id: "nope" }), /no such thread/);
  assert.match(await local.text("draft_message", { text: "y".repeat(2001) }), /at most 2000/);
  local.device.stop();
});


test("send_message sends a sealed message that always ends with the Banana MCP label", async () => {
  const { chat, uriApp } = await family();
  const local = await start(chat);

  await local.device.ready();

  const answer = await local.text("send_message", { text: "  dinner at 8  " });
  assert.match(answer, /Sent in the main chat as Elie, ending with "Sent by @Claude"/);

  const message = chat.messages.get("main").at(-1);
  assert.equal(message.sender_email, ELIE);
  assert.ok(!chat.storedText().includes("dinner at 8"), "the server holds no message text");

  const payload = core.asMessagePayload(await core.openEnvelope({ store: uriApp.store, identity: uriApp.identity, envelope: message.e2e, conversationId: "main", id: message.id, ownCopyId: "x", deviceById: chat.deviceById }));
  assert.equal(payload.text, "dinner at 8\n\nSent by @Claude");

  // The MCP reads its own message back from the copy it kept.
  assert.match(await local.text("read_messages", {}), /Elie: dinner at 8\s+Sent by @Claude/);
  local.device.stop();
});


test("send_message: plaintext conversations, threads, and refusals", async () => {
  const { chat } = await family({ encrypted: false });
  const local = await start(chat);

  await local.device.ready();

  assert.match(await local.text("send_message", { text: "plain" }), /Sent in the main chat/);
  assert.equal(chat.messages.get("main").at(-1).text, "plain\n\nSent by @Claude");

  const root = chat.sendPlain(URI, "gift ideas");
  const threadId = chat.startThread(root);
  chat.broadcast(chat.listFrame());
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.match(await local.text("send_message", { text: "a book", thread_id: threadId }), /Sent in the thread/);
  assert.equal(chat.messages.get(threadId).at(-1).text, "a book\n\nSent by @Claude");
  assert.equal((await local.callTool("send_message", { text: "   " })).isError, true);
  assert.match(await local.text("send_message", { text: "x", thread_id: "nope" }), /no such thread/);
  assert.match(await local.text("send_message", { text: "y".repeat(1990) }), /at most 2000 characters including/);
  local.device.stop();
});


test("in a conversation without encryption the draft goes as text", async () => {
  const { chat } = await family({ encrypted: false });
  const local = await start(chat);

  await local.device.ready();

  assert.match(await local.text("draft_message", { text: "plain draft" }), /Draft saved for Elie/);
  assert.equal(chat.drafts.get(ELIE).main.text, "plain draft");
  local.device.stop();
});


test("it never takes the member's waiting drafts meant for the app", async () => {
  const { chat } = await family({ encrypted: false });
  chat.drafts.set(ELIE, { main: { draft_id: "d1", text: "waiting" } });

  const local = await start(chat);
  await local.device.ready();
  await local.text("read_messages", {});

  assert.ok(!chat.received.some(([, frame]) => frame.action === "draft_taken"));
  local.device.stop();
});


test("a dropped line reconnects and what came meanwhile is read", async () => {
  const { chat } = await family();
  const local = await start(chat);

  await local.device.ready();
  chat.closeEveryLine();
  await chat.send("Chrome on Android", { kind: "text", text: "while you were away" });
  await new Promise((resolve) => setTimeout(resolve, 1300));

  assert.ok([...chat.sockets].some((socket) => socket.readyState === 1));
  assert.match(await local.text("read_messages", {}), /while you were away/);
  local.device.stop();
});


test("not signed in: the tool opens the sign-in and says so", async () => {
  const { chat } = await family();
  let started = false;
  const auth = { ...fakeAuth(""), startSignIn: () => { started = true; return Promise.resolve(); } };
  const local = await start(chat, { auth });
  const result = await local.callTool("read_messages", {});

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not signed in on this Mac yet\. A sign-in page has opened/);
  assert.ok(started);
});


test("a device of another member's draft, and a draft for the wrong device, never reach the typing box", async () => {
  const { chat, elieApp, uriApp } = await family();
  const draftId = "a".repeat(32);
  const e2e = await core.seal({ store: uriApp.store, identity: uriApp.identity, targets: [chat.devices.find((device) => device.device_id === elieApp.identity.deviceId)], conversationId: "main", payload: { kind: "draft", draft_id: draftId, text: "words in your mouth" }, keepAs: "x" });

  await assert.rejects(core.openDraft({ store: elieApp.store, identity: elieApp.identity, draft: { draft_id: draftId, e2e }, conversationId: "main", deviceById: chat.deviceById, ownEmail: ELIE }), /own devices/);
});
