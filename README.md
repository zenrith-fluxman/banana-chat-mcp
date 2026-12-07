# Banana Chat local MCP

A stdio MCP server that lets Claude Code read and draft in Banana Chat, the family's
private, end-to-end encrypted chat. It runs on your own computer as **one more encrypted
device of yours** ("Claude on Windows" / "Claude on Mac"), so the messages are decrypted
here and never by a server.

**To install it, follow [INSTALL.md](INSTALL.md)** (or ask Claude Code to). You also need
`banana-chat-settings.json`, which Elie sends you privately: the chat's addresses are not
in this repository.

## What Claude can do with it

- `list_conversations`: the main chat and its threads, newest activity first.
- `read_messages(limit, thread_id?)`: messages decrypted on this device (text, photo
  captions, voice-message transcripts, replies, reactions).
- `draft_message(text, thread_id?)`: puts a draft in **your** typing box in the app, sealed
  to your own devices only. Nothing is sent until you press send.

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
