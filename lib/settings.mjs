// Where mcp-local keeps its state and how it reaches the chat. The addresses are not secret,
// but they stay out of the code and out of the published package. They come, first found
// wins, from:
//   1. environment variables (an entry in ~/.claude.json may set them)
//   2. settings.json in the state folder, written by `cli.mjs install-settings <file>` from
//      the settings file a member receives privately (made from
//      `terraform output -json local_mcp_settings`)
// Nothing is read from, or written into, the package's own folder.
//
// The state folder and the device's name depend on the operating system:
//   macOS     ~/Library/Application Support/banana-chat-mcp     "Claude on Mac"
//   Windows   %APPDATA%\banana-chat-mcp                          "Claude on Windows"
//   Linux     $XDG_CONFIG_HOME (or ~/.config)/banana-chat-mcp    "Claude on Linux" (no secret store: unsupported)

import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { APP_NAME } from "./app-name.mjs";

const NAMES = ["BANANA_CHAT_SOCKET_URL", "BANANA_CHAT_SIGN_IN", "BANANA_CHAT_CLIENT_ID", "BANANA_CHAT_CALLBACK_PORT"];
const REQUIRED = NAMES.slice(0, 3);

export const DEVICE_NAME = deviceNameFor(process.platform);
export const COMPUTER = computerWordFor(process.platform);
export const DEFAULT_HOME = defaultHomeFor(process.platform);


export function deviceNameFor(platform) {
  return `Claude on ${{ darwin: "Mac", win32: "Windows", linux: "Linux" }[platform] || platform}`;
}


// How the messages say "this Mac" on each system.
export function computerWordFor(platform) {
  return { darwin: "Mac", win32: "PC" }[platform] || "computer";
}


export function defaultHomeFor(platform, env = process.env, home = homedir()) {
  if (platform === "win32") return join(env.APPDATA || join(home, "AppData", "Roaming"), "banana-chat-mcp");
  if (platform === "darwin") return join(home, "Library", "Application Support", "banana-chat-mcp");

  return join(env.XDG_CONFIG_HOME || join(home, ".config"), "banana-chat-mcp");
}


export function readSettings(env = process.env, { platform = process.platform } = {}) {
  const home = env.BANANA_CHAT_MCP_HOME || defaultHomeFor(platform, env);
  const saved = readJson(join(home, "settings.json"));
  const value = (name) => env[name] || saved[name] || "";

  return {
    home,
    platform,
    socketUrl: value("BANANA_CHAT_SOCKET_URL"),
    signInUrl: value("BANANA_CHAT_SIGN_IN").replace(/\/$/, ""),
    clientId: value("BANANA_CHAT_CLIENT_ID"),
    callbackPort: Number(value("BANANA_CHAT_CALLBACK_PORT") || 47832),
    keychainService: env.BANANA_CHAT_KEYCHAIN_SERVICE || "banana-chat-mcp",
    deviceName: deviceNameFor(platform),
  };
}


export function missingSettings(settings) {
  return [["BANANA_CHAT_SOCKET_URL", settings.socketUrl], ["BANANA_CHAT_SIGN_IN", settings.signInUrl], ["BANANA_CHAT_CLIENT_ID", settings.clientId]]
    .filter(([, value]) => !value)
    .map(([name]) => name);
}


export function notConfiguredMessage(missing, cliPath = "cli.mjs") {
  return `${APP_NAME}'s local MCP is not set up on this computer: no settings installed (missing ${missing.join(", ")}). `
    + `Save the settings file you received (banana-chat-settings.json), then run: node ${cliPath} install-settings <path-to-banana-chat-settings.json>`;
}


// What a member hands to `install-settings`: the path of the settings file they received
// (banana-chat-settings.json), or that file's JSON itself. Returns the checked values.
export function readSettingsSource(argument, { exists = existsSync, read = (path) => readFileSync(path, "utf8") } = {}) {
  if (!argument) throw new Error("Give the path of the settings file you received (banana-chat-settings.json).");

  const isJson = argument.trim().startsWith("{");

  if (!isJson && !exists(argument)) throw new Error(`No settings file at ${argument}.`);

  let values;

  try {
    values = JSON.parse(isJson ? argument : read(argument));
  } catch {
    throw new Error(isJson ? "The settings are not valid JSON." : `${argument} is not a settings file (not valid JSON).`);
  }

  validateSettingsValues(values);

  return values;
}


// `install-settings`: copies the received settings into <home>/settings.json (mode 600). The
// state folder must not be inside the package folder, so a settings file never lands in
// a Git checkout of the package.
export function installSettings(argument, { home, packageDir }) {
  const values = readSettingsSource(argument);
  const target = join(resolve(home), "settings.json");
  const fromPackage = relative(realPath(packageDir), realPath(target));

  if (!fromPackage.startsWith("..") && !isAbsolute(fromPackage)) throw new Error(`Refusing to save settings inside the package folder (${target}).`);

  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(target, settingsFileContent(values), { mode: 0o600 });

  return target;
}


export function validateSettingsValues(values) {
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new Error("The settings are not a JSON object.");

  const missing = REQUIRED.filter((name) => !values[name]);

  if (missing.length) throw new Error(`The settings lack ${missing.join(", ")}.`);

  if (!/^wss:\/\//.test(values.BANANA_CHAT_SOCKET_URL)) throw new Error("BANANA_CHAT_SOCKET_URL must start with wss://.");
  if (!/^https:\/\//.test(values.BANANA_CHAT_SIGN_IN)) throw new Error("BANANA_CHAT_SIGN_IN must start with https://.");
}


export function settingsFileContent(values) {
  return JSON.stringify(Object.fromEntries(NAMES.filter((name) => values[name]).map((name) => [name, String(values[name])])), null, 2) + "\n";
}


function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}


// The real path of a file that may not exist yet: its nearest existing folder resolved
// (on macOS /tmp is /private/tmp), the rest appended.
function realPath(path) {
  const absolute = resolve(path);

  if (existsSync(absolute)) return realpathSync(absolute);

  const parent = dirname(absolute);

  return parent === absolute ? absolute : join(realPath(parent), basename(absolute));
}
