// The four tools, with the names and descriptions of the remote MCP (lambdas/mcp_server.py)
// so Claude's habits keep working, answered from this Mac's own encrypted device.

import { fileURLToPath } from "node:url";

import { SignedOut } from "./auth.mjs";
import { SENT_BY_LABEL } from "./device.mjs";
import { COMPUTER, DEVICE_NAME, notConfiguredMessage } from "./settings.mjs";

const CLI_PATH = fileURLToPath(new URL("../cli.mjs", import.meta.url));

export const READ_LIMIT_MAX = 50;
export const CANNOT_READ = "[can't be read on this device]";

export const TOOLS = [
  {
    name: "list_conversations",
    description:
      "List the conversations the signed-in member can see: the main chat first, then every " +
      "thread, newest activity first. Each thread shows its thread_id, who wrote the message it " +
      "started from and a preview of it, its reply count, and the time and a preview of its last " +
      "message. Use it to pick the right thread before reading it (read_messages with thread_id) " +
      "or drafting into it (draft_message with thread_id).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "draft_message",
    description:
      "Write a draft message for the signed-in member, in the main chat or (with thread_id) in a " +
      "thread. Nothing is sent: the text REPLACES whatever is in that conversation's typing box in " +
      "the Banana Chat app (at once if the app is open there; a thread not open is marked " +
      "\"draft\" in the chat list and the draft appears when the member opens it; with the app " +
      "closed, the next time they open it), and the member reviews it and presses send themselves. " +
      "Calling it again replaces that conversation's draft only. Find a thread_id with " +
      "list_conversations.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "The draft text (up to 2000 characters)." },
        thread_id: { type: "string", description: "Draft into this thread instead of the main chat (from list_conversations)." },
      },
      required: ["text"],
    },
  },
  {
    name: "send_message",
    description:
      "SEND a message as the signed-in member, in the main chat or (with thread_id) in a thread. " +
      "Unlike draft_message, this really sends it: everyone in the conversation receives it at " +
      `once. Every message sent this way always ends with the line "${SENT_BY_LABEL}" (added ` +
      "automatically, cannot be removed), so the family can tell it apart from a typed message. " +
      "Only use it when the member explicitly asked to send (not draft) this exact text; " +
      "otherwise use draft_message. Find a thread_id with list_conversations.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: `The message text (up to 2000 characters including the "${SENT_BY_LABEL}" line).` },
        thread_id: { type: "string", description: "Send in this thread instead of the main chat (from list_conversations)." },
      },
      required: ["text"],
    },
  },
  {
    name: "read_messages",
    description:
      "Read the latest messages of the main chat, or of one thread when thread_id is given, oldest " +
      "first, with sender name and time (UTC). In the main chat a message that started a thread is " +
      "marked [thread <thread_id>: N replies]. Use list_conversations to see every thread and pick " +
      `the right thread_id. Messages are end-to-end encrypted and read on this ${COMPUTER}'s own device ` +
      `("${DEVICE_NAME}"), so only messages sent after it was added can be read.`,
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: READ_LIMIT_MAX, description: "How many (default 20)." },
        thread_id: { type: "string", description: "Read this thread instead of the main chat (from list_conversations)." },
      },
    },
  },
];


export function createToolHandler({ device, auth, missingSettings = [] }) {
  return async function callTool(name, args = {}) {
    if (!TOOLS.some((tool) => tool.name === name)) return text(`Unknown tool: ${name}`, true);

    if (missingSettings.length) return text(notConfiguredMessage(missingSettings, `"${CLI_PATH}"`), true);

    try {
      if (name === "list_conversations") return text(formatList(await device.listConversations()));
      if (name === "read_messages") return await readMessages(args);
      if (name === "send_message") return await sendMessage(args);

      return await draftMessage(args);
    } catch (error) {
      if (error instanceof SignedOut || error.name === "SignedOut") return signInNeeded();

      return text(`Banana Chat could not do that: ${error.message}`, true);
    }
  };


  async function readMessages(args) {
    const limit = Math.min(Math.max(Number.parseInt(args.limit ?? 20, 10) || 20, 1), READ_LIMIT_MAX);
    const result = await device.readConversation(args.thread_id || null, limit);

    if (!result) return text("There is no such thread.", true);

    return text(formatMessages(result));
  }


  async function draftMessage(args) {
    const result = await device.writeDraft(args.thread_id || null, args.text);
    const name = device.memberName();

    if (result.problem === "no_conversation") return text("There is no such thread (see list_conversations), so nothing was drafted.", true);
    if (result.problem === "empty") return text("The draft was empty, so nothing was drafted.", true);
    if (result.problem === "too_long") return text(`A message can be at most 2000 characters (this draft has ${result.length}), so nothing was drafted.`, true);
    if (result.problem === "no_other_device") return text(`${name} has no other device with encryption keys to put the draft on (open the Banana Chat app once), so nothing was drafted.`, true);
    if (result.problem === "refused") return text(`The chat server refused the draft (${result.reason}), so nothing was drafted.`, true);

    const where = result.conversation.type === "thread" ? "the thread's" : "the main chat's";
    const sealed = result.sealed ? " It was end-to-end encrypted to their own devices; the server never saw it." : "";

    if (result.devicesReached > 0) return text(`Draft placed in ${name}'s typing box, ${where} (app open on ${result.devicesReached} device(s)). Nothing was sent.${sealed}`);

    return text(`Draft saved for ${name} in ${where} typing box; the app is closed, so it appears there when they open it (a notification was sent). Nothing was sent.${sealed}`);
  }


  async function sendMessage(args) {
    const result = await device.sendMessage(args.thread_id || null, args.text);

    if (result.problem === "no_conversation") return text("There is no such thread (see list_conversations), so nothing was sent.", true);
    if (result.problem === "empty") return text("The message was empty, so nothing was sent.", true);
    if (result.problem === "too_long") return text(`A message can be at most 2000 characters including the "${SENT_BY_LABEL}" line (this one has ${result.length}), so nothing was sent.`, true);
    if (result.problem === "no_recipients") return text("Nobody in this conversation has a device with encryption keys yet, so nothing was sent.", true);
    if (result.problem === "refused") return text(`The chat server refused the message (${result.reason}), so nothing was sent.`, true);

    const where = result.conversation.type === "thread" ? "the thread" : "the main chat";

    return text(`Sent in ${where} as ${device.memberName()}, ending with "${SENT_BY_LABEL}".`);
  }


  function signInNeeded() {
    auth.startSignIn();

    return text(
      `Banana Chat is not signed in on this ${COMPUTER} yet. A sign-in page has opened in the browser: sign in there with the ` +
        `emailed code, then ask again. (Or run: node ${CLI_PATH} sign-in)`,
      true,
    );
  }
}


// ---------- what the tools say ----------

export function formatList({ entries, registeredAt }) {
  const main = entries.find((entry) => entry.isMain);
  const chats = entries.filter((entry) => entry.type === "chat" && !entry.isMain);
  const threads = entries.filter((entry) => entry.type === "thread").sort((first, second) => activity(second).localeCompare(activity(first)));
  const lines = [];

  if (main) lines.push(`Main chat (no thread_id). ${lastMessageLine(main.last)}`);

  for (const chat of chats) lines.push(`Chat ${chat.id} ("${chat.title || "Chat"}"; read or draft with thread_id=${chat.id}).`);

  if (threads.length === 0) lines.push("No threads yet.");

  for (const thread of threads) {
    const rootSender = thread.root?.sender_name || thread.root_message?.sender_name || thread.root?.sender_name || "someone";

    lines.push(`Thread ${thread.id}: on ${rootSender}'s message "${oneLine(preview(thread.root))}". ${thread.replies} ${thread.replies === 1 ? "reply" : "replies"}. ${lastMessageLine(thread.last)}${thread.archived ? " (archived)" : ""}`);
  }

  if (registeredAt) lines.push(`(Read on this ${COMPUTER}'s own encrypted device, added ${new Date(registeredAt).toISOString().slice(0, 16).replace("T", " ")} UTC.)`);

  return lines.join("\n");
}


export function formatMessages({ conversation, messages, root, registeredAt }) {
  const older = messages.filter((message) => message.unreadable === "before_this_device");
  const shown = messages.filter((message) => message.unreadable !== "before_this_device");
  const lines = [];

  if (conversation.type === "thread") lines.push(`Thread on ${root?.sender_name || "someone"}'s message: "${preview(root)}"`);

  if (older.length) {
    const since = registeredAt ? new Date(registeredAt).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "recently";

    lines.push(`(${older.length} earlier message(s) here were sent before this ${COMPUTER}'s device ("${DEVICE_NAME}") was added on ${since}. History is end-to-end encrypted per device, so they cannot be read here; the member can read them in the app.)`);
  }

  for (const message of shown) lines.push(`[${message.sent_at}] ${message.sender_name}: ${readableText(message)}${reactionNote(message)}${threadNote(message)}`);

  if (shown.length === 0 && older.length === 0) return conversation.type === "thread" ? "The thread has no messages yet." : "The chat has no messages yet.";

  return lines.join("\n");
}


function readableText(message) {
  if (message.unreadable) return CANNOT_READ;

  const reply = message.reply_to;
  const prefix = reply ? `(replying to ${reply.sender_name}: "${message.quote || ""}") ` : "";

  return prefix + bodyText(message);
}


function bodyText(message) {
  if (message.kind === "photo") return `[photo] ${message.text}`.trimEnd();

  if (message.kind === "voice") {
    const seconds = message.duration_seconds;
    let body = `[voice message, ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}]`;

    if (message.locked) body += " 🔒 (the sender asked not to transcribe it)";
    else if (message.transcript?.text) body += ` (automatic transcript, ${providerName(message.transcript.provider)}: "${message.transcript.text}")`;

    return body;
  }

  return message.text;
}


function preview(message) {
  if (!message) return "";
  if (message.unreadable) return CANNOT_READ;

  const body = bodyText(message);

  return body.length > 80 ? `${body.slice(0, 79)}…` : body;
}


function lastMessageLine(message) {
  if (!message) return "No messages yet.";

  return `Last message [${message.sent_at}] ${message.sender_name}: "${oneLine(preview(message))}"`;
}


function activity(entry) {
  return entry.last?.id || entry.created_at || "";
}


function threadNote(message) {
  return message.thread_id ? `  [thread ${message.thread_id}: ${message.thread_reply_count} replies]` : "";
}


function reactionNote(message) {
  const emojis = Object.values(message.reactions || {}).join("");

  return emojis ? `  (${emojis})` : "";
}


function providerName(provider) {
  return { google: "Google", elevenlabs: "ElevenLabs" }[provider] || provider || "automatic";
}


function oneLine(value) {
  return String(value).split(/\s+/).filter(Boolean).join(" ");
}


function text(value, isError = false) {
  return { content: [{ type: "text", text: value }], isError };
}
