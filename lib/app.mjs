// Wires the pieces together for the server and the CLI: settings, the secret store (Keychain
// on macOS, DPAPI on Windows), state file,
// sign-in, the device.

import { createAuth } from "./auth.mjs";
import { createDevice } from "./device.mjs";
import { platformSecrets } from "./secrets.mjs";
import { missingSettings, readSettings } from "./settings.mjs";
import { openStateFile } from "./state-file.mjs";

export async function createLocalDevice({ env = process.env, secrets = null, openSocket, fetchImpl, openBrowser, onBrowserFailed, log = (line) => process.stderr.write(`banana-chat-local: ${line}\n`) } = {}) {
  const settings = readSettings(env);
  const keychain = secrets || platformSecrets({ platform: settings.platform, service: settings.keychainService, home: settings.home });
  const store = await openStateFile({ home: settings.home, secrets: keychain });
  const auth = createAuth({ settings, secrets: keychain, fetchImpl, openBrowser, onBrowserFailed, log });
  const device = createDevice({ settings, secrets: keychain, store, auth, openSocket, log });

  return { settings, missing: missingSettings(settings), secrets: keychain, store, auth, device, log };
}
