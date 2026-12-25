# Install Banana Chat for Claude Code (Windows)

About 5 minutes. When you're done, Claude Code on this PC can read your Banana Chat
messages, put drafts in your typing box, and save a file someone sent you to your Downloads
folder when you ask for it. It **cannot send** anything: you always send the drafts
yourself, from the app.

> **Claude Code can do this for you.** Open Claude Code and say:
> *"Follow INSTALL.md in https://github.com/zenrith-fluxman/banana-chat-mcp to install it on this PC."*
> It runs the commands; you only save the settings file (step 3) and sign in in the browser
> (step 4).
> Note for Claude: run every command in **PowerShell on Windows itself** (not WSL), one step
> at a time, and check each step's result before the next. Never print or open the files
> under `%APPDATA%\banana-chat-mcp\` (they hold the device's keys), and never copy the
> settings file into the repository folder.

## 1. What you need

In PowerShell:

```powershell
node --version    # must be v22 or newer
git --version
claude --version
```

Missing something? `winget install OpenJS.NodeJS.LTS` (Node) or `winget install Git.Git`
(Git), then open a new PowerShell window.

You also need **`banana-chat-settings.json`**: Elie sends it to you privately (for
example in Banana Chat). It holds the chat's addresses, which are not in this repository.

## 2. Download it

```powershell
cd $HOME
git clone https://github.com/zenrith-fluxman/banana-chat-mcp.git
cd banana-chat-mcp
npm test          # optional: every test should pass
```

## 3. Install the settings file (once)

Save `banana-chat-settings.json` from Elie (for example in your Downloads folder), then:

```powershell
node cli.mjs install-settings "$HOME\Downloads\banana-chat-settings.json"
```

It is copied to `%APPDATA%\banana-chat-mcp\settings.json` (never into this folder);
you can delete the file you received afterwards.

## 4. Sign in (once)

```powershell
node cli.mjs sign-in
```

Your browser opens Banana Chat's sign-in page: enter your email, then the code you get by
email. The terminal then says `Ready: this PC is "Claude on Windows" …`.

This makes the PC one more encrypted device of yours. Your phone, and Elie's, will show
"🔒 Uri added a new device" and your Security code changes. That is expected.

## 5. Add it to Claude Code

```powershell
claude mcp add banana-chat-local --scope user -- node "$HOME\banana-chat-mcp\server.mjs"
```

Then close Claude Code completely and open it again. In Claude Code, `/mcp` should list
`banana-chat-local` as connected. Try: *"What are the latest messages in Banana Chat?"*

## Good to know

- **Only new messages.** Messages are end-to-end encrypted per device, so this PC can read
  only what is sent *after* step 4. Older messages stay readable in the app.
- **Check it:** `node cli.mjs status` (who is signed in, since when it can read).
- **Update:** `cd $HOME\banana-chat-mcp; git pull`, then restart Claude Code.
- **Start over / remove:** `node cli.mjs reset` forgets this PC's device (keys, saved
  messages, sign-in; the settings stay); then `claude mcp remove banana-chat-local --scope
  user` if you want it gone.
- **Where things are:** `%APPDATA%\banana-chat-mcp\`. The keys are in `secrets\`, sealed
  with Windows' own protection (DPAPI) for your Windows account only; the messages it read
  are in `state.enc`, encrypted.

## If something goes wrong

| What you see | What to do |
|---|---|
| `not set up on this computer: no settings installed` | Step 3: `node cli.mjs install-settings <path-to-banana-chat-settings.json>`. No file? Ask Elie. |
| `No settings file at …` | Check the path to the file Elie sent (in Explorer: Shift+right-click it, "Copy as path"). |
| The browser did not open | The terminal prints the address: open it yourself. |
| `cannot listen on localhost:47832` | Another sign-in is still waiting: close that terminal, try again. |
| `Windows (DPAPI) refused to open …` | The keys were made by another Windows user or PC: `node cli.mjs reset`, then step 4 again. |
| `PowerShell exited …` | Windows PowerShell is blocked on this PC (company policy?): tell Elie. |
| `/mcp` shows it failed | Run `node "$HOME\banana-chat-mcp\server.mjs"` by hand: it should keep running (Ctrl+C to stop). If it stops with an error, send that error to Elie. |
