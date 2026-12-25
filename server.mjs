#!/usr/bin/env node
// Banana Chat's local MCP server (stdio), registered in ~/.claude.json as
// "banana-chat-local". Claude Code starts it; it connects this Mac's encrypted device in
// the background when someone has signed in here, and answers list_conversations,
// read_messages, draft_message and the other tools. See README.md in this folder.

import { createLocalDevice } from "./lib/app.mjs";
import { serveStdio } from "./lib/mcp-stdio.mjs";
import { exitOnSignals } from "./lib/save-files.mjs";
import { TOOLS, createToolHandler } from "./lib/tools.mjs";

exitOnSignals();

const local = await createLocalDevice();
const callTool = createToolHandler({ device: local.device, auth: local.auth, missingSettings: local.missing, stateFolder: local.settings.home });

serveStdio({
  tools: TOOLS,
  callTool,
  onClose: () => {
    local.device.stop();
    process.exit(0);
  },
});

// Connected from the start (live messages are opened as they arrive), if signed in.
if (local.missing.length === 0 && (await local.auth.isSignedIn())) {
  local.device.ready().catch((error) => local.log(`not connected yet: ${error.message}`));
}
