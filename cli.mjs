#!/usr/bin/env node
// The local MCP server's one-time steps, run by the member in a terminal:
//
//   node mcp-local/cli.mjs install-settings <file>      the chat's addresses: the path of the settings file the member
//                                                       received (banana-chat-settings.json) or its JSON, e.g.
//                                                       `terraform output -json local_mcp_settings`; copied into the
//                                                       state folder, never into this folder
//   node mcp-local/cli.mjs sign-in                      browser sign-in, then keys, registration ("Claude on Mac" /
//                                                       "Claude on Windows")
//   node mcp-local/cli.mjs status                       who is signed in, this device, what it can read
//   node mcp-local/cli.mjs reset                        forget this computer's device (keys, state, sign-in)
//
// Nothing here prints a token or a key.

import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalDevice } from "./lib/app.mjs";
import { APP_NAME } from "./lib/app-name.mjs";
import { COMPUTER, installSettings, notConfiguredMessage, readSettings } from "./lib/settings.mjs";

const [command, argument] = process.argv.slice(2);

if (command === "install-settings") {
  try {
    const saved = installSettings(argument, { home: readSettings().home, packageDir: dirname(fileURLToPath(import.meta.url)) });

    console.log(`Saved the chat's addresses in ${saved}. You can delete the file you received.`);
    process.exit(0);
  } catch (error) {
    console.error(`install-settings: ${error.message}`);
    process.exit(1);
  }
}

const local = await createLocalDevice({
  log: () => {},
  onBrowserFailed: (url) => console.log(`The browser did not open by itself. Open this address in your browser:\n${url}`),
});

if (local.missing.length) {
  console.error(notConfiguredMessage(local.missing, `"${process.argv[1]}"`));
  process.exit(1);
}

if (command === "sign-in") {
  console.log(`Opening the ${APP_NAME} sign-in page in your browser: sign in with the emailed code…`);

  const email = await local.auth.signIn();

  console.log(`Signed in as ${email}. Connecting this ${COMPUTER} as a device…`);
  await local.device.ready();

  const device = local.device.thisDevice();

  console.log(`Ready: this ${COMPUTER} is "${local.settings.deviceName}" (device ${device.deviceId.slice(0, 8)}…) of ${device.email}. Restart Claude Code to use it.`);
  local.device.stop();
  process.exit(0);
}

if (command === "status") {
  const email = await local.auth.email();
  const meta = await local.store.readMeta();

  console.log(email ? `Signed in as ${email}.` : `Not signed in (run: node ${process.argv[1]} sign-in).`);
  console.log(meta.registered_at ? `Device ${meta.device_id.slice(0, 8)}… registered ${new Date(meta.registered_at).toISOString()}: messages from then on can be read.` : "No device registered yet.");
  process.exit(0);
}

if (command === "reset") {
  for (const account of ["identity", "state-key", "refresh-token"]) await local.secrets.remove(account);

  await rm(join(local.settings.home, "state.enc"), { force: true });
  console.log(`Forgot this ${COMPUTER}'s ${APP_NAME} device. The next sign-in makes a new one (the others will see "added a new device").`);
  process.exit(0);
}

console.error("Usage: node mcp-local/cli.mjs install-settings <path-to-banana-chat-settings.json> | sign-in | status | reset");
process.exit(1);
