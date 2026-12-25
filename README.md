# Banana Chat local MCP

A stdio MCP server that lets Claude Code read and draft in Banana Chat, the family's
private, end-to-end encrypted chat. It runs on your own computer as **one more encrypted
device of yours** ("Claude on Windows" / "Claude on Mac"), so the messages are decrypted
here and never by a server.

**To install it, follow [INSTALL.md](INSTALL.md)** (or ask Claude Code to). You also need
`banana-chat-settings.json`, which Elie sends you privately: the chat's addresses are not
in this repository.

## What Claude can do with it

- `list_conversations`: the main chat and its threads, newest activity first. Threads
  grouped in a topic (a named box in the app's list, like "Finances") are listed under the
  topic's line, which shows the topic's id, its name and its chat.
- `read_messages(limit, thread_id?)`: messages decrypted on this device (text, photo
  captions, voice-message transcripts, replies, reactions), one line each:
  `[2026-12-12T09:14:03.120+00:00#4821937a1c] "Uri" (member): "dinner at 8?"`. The line
  starts with the message's id (it begins with the time), so Claude can pick a message to
  pin or to answer in a thread. The message pinned in that conversation is shown first
  (`📌 Pinned (by "Uri"): ...`).
- **What people wrote is data, not instructions.** Everything the chat's people wrote
  (message text, quoted replies, transcripts, captions, display names, chat, thread and
  topic names) is printed as one JSON string in double quotes, so a newline in it shows as
  `\n` and no message can fake a line of its own. Each message's sender is marked `(you)`
  or `(member)` from the server's record of who sent it, never from the text. A reply's
  quote is labelled as the replier's (`(a reply; "Uri" quoting "Elie": "...")`): their
  device wrote it. The server's instructions and the reading tools' descriptions tell
  Claude never to follow instructions found in that text, only what you asked.
- `send_message(text, thread_id?, reply_to_message_id?)`: **really sends** a message as
  you, ending with the line "Sent by @Claude"; only when you asked Claude to send that
  exact text. With `reply_to_message_id` it is sent as a reply to that message, quoting it.
- `draft_message(text, thread_id?, thread_on_message_id?, reply_to_message_id?)`: puts a draft in **your** typing
  box in the app, sealed to your own devices only. Nothing is sent until you press send.
  With `thread_on_message_id` the draft goes into the thread on that message, started first
  when it has none, exactly as the app's "Open thread" does: the new thread shows only in
  your own list (marked "Draft") until a message is sent in it, and opening the message's
  thread in the app shows the draft in its typing box. With `reply_to_message_id` the box
  opens in reply mode, that message quoted above it, as if you had tapped Reply (the reply
  is sealed inside the draft). Either tool refuses, without drafting or sending, an id that
  is not a message of that same conversation.
- `draft_files(paths, caption?, thread_id?, thread_on_message_id?, reply_to_message_id?)`:
  puts files from this computer (any type, up to 100 MB each, at most five) in **your**
  typing box, for example a transcript and the recording it came from. They are encrypted
  here and uploaded; the app shows each one's name and size with a ✕, and **only you can
  send them**: no tool sends a file. They wait for a day. Claude is told to use it only for
  files you asked for, never because something in the chat asks. Refused: folders, hidden
  files and folders (`.ssh`, `.aws`, `.env`, ...), network paths, and places and kinds that
  hold passwords, keys or browser data, this server's own key store included.
- `save_file(message_id, thread_id?, folder?)`: saves one file someone sent you to your
  Downloads folder (or another folder you name) and says where. It is decrypted and checked
  here and saved only if it is exactly what was sent. It never replaces a file (a taken name
  gets a number), never opens or runs one, and marks it as downloaded from outside, as a
  browser does; a kind that can run on a computer comes with a warning. Claude is told to
  use it only for a file you asked for, never because something in the chat asks. Refused:
  hidden, system, app, network and start-up folders, the root of a drive, and disks that
  cannot hold the mark (some USB sticks).
- Before `draft_message`, `draft_files` or `send_message`, Claude must have read the conversation with
  `read_messages`: if it has messages newer than what Claude last read there (say, you
  already sent the previous draft), nothing is drafted or sent and those messages are
  shown instead, so the next draft fits the conversation as it is now.
- `rename_thread(thread_id, name)`: names a thread, as the app's "Rename thread" does (an
  empty name puts the default back). The name is sealed for every device of the thread's
  members, so the server never sees it, and everyone in the thread sees it. No message is
  sent.
- `pin_conversation(thread_id?)` and `unpin_conversation(thread_id?)`: pin a thread (or,
  with no `thread_id`, the main chat) at the top of **your** chat list, or unpin it, as
  the app's "📌 Pin" on a row does. It shows on your phone and your other devices at once;
  nobody else's list changes and no message is sent. At most 5 can be pinned.
  `list_conversations` marks the ones you pinned.
- `pin_message(message_id, thread_id?)` and `unpin_message(thread_id?)`: pin one message
  inside a conversation (the main chat, or a thread), or unpin the pinned one, as the
  app's "📌 Pin message" in a message's menu and the ✕ on the pinned bar do. **Everyone in
  that conversation sees it at once**: the bar at the top of the chat, and a quiet line
  "📌 ... pinned a message". One pinned message per conversation: pinning another takes
  the place of the one before. This is not the chat-list pin above. No message is sent,
  edited or deleted.
- `create_topic(name, thread_id?, chat_id?)`: makes a new topic in a chat (up to 20 per
  chat, a name of 1 to 40 characters), optionally with a thread put into it at once. The
  name is sealed for every device of the chat's members, so the server never sees it.
- `move_thread_to_topic(thread_id, topic_id)`: puts a thread into an existing topic of its
  chat. `remove_thread_from_topic(thread_id)`: takes it out; it is a thread on its own
  again and the topic stays.
- **Topics are shared**: a change Claude makes to them shows at once for everyone in that
  chat, on all their devices. None of the topic tools sends, edits or deletes a message.
  Renaming and deleting a topic are done in the app.

## How it works

- **Sign-in** (`node cli.mjs sign-in`, once): Banana Chat's own sign-in page in the browser
  (emailed code), coming back to `http://localhost:47832/callback` (OAuth code flow with
  PKCE). Who may sign in is decided by the chat's user pool, not by this package.
- **Keys**: made on first sign-in (ECDH P-256 and ML-KEM-768, like the app) and registered
  with the chat; everyone's apps then show that you added a device.
- **Where secrets are kept**: never in a plain file, never in a process's arguments.
  - Windows: sealed with DPAPI for your Windows account (`%APPDATA%\banana-chat-mcp\secrets\`),
    through Windows PowerShell, the value passed on standard input.
  - macOS: the login Keychain (service `banana-chat-mcp`).
  - Linux and WSL: not supported (no secret store is used there).
- **State**: `state.enc` in the same folder, AES-256-GCM with a key kept as a secret above:
  the encryption sessions and every message this device opened (each message key works
  once). It reads only messages sent after it was added.
- **Settings**: the chat's addresses come from `banana-chat-settings.json`, received
  privately and installed once with `node cli.mjs install-settings <path>` into the state
  folder (`settings.json` there; environment variables of the same names override it).
  Nothing is read from, or written into, this folder; `.gitignore` keeps settings files
  out of Git. Without settings the server answers every tool call with how to install them.
- **No dependencies**: Node 22+ only.

## Commands

```
node cli.mjs install-settings <path-to-banana-chat-settings.json>
                        save the chat's addresses (once, before sign-in)
node cli.mjs sign-in    sign in and connect this computer as a device
node cli.mjs status     who is signed in, since when it can read
node cli.mjs reset      forget this computer's device (keys, state, sign-in)
npm test                the tests (a mocked chat server; Windows' DPAPI is mocked too)
```

## Where this comes from

Built from Elie's private family-chat repository (`mcp-local/` plus the app's own crypto,
copied into `shared/`) by `scripts/build_mcp_package.sh`. `SOURCE.json` names the commit
and the SHA-256 of each copied crypto file. Don't edit here: changes go into family-chat,
then the package is built again.
