// The files on this computer that may be drafted into the chat (draft_files). A session that
// reads what other people wrote also holds this tool, so it is narrow: ordinary files only,
// by absolute path, and never one from a place, or of a kind, that holds secrets. The rules
// are checked on the path as given AND on the real one behind any links, and the very file
// that was checked is the one read (the open handle is compared with it).
//
// This is a guard against obvious mistakes and tricks, not a wall: whoever is at the
// keyboard still sees the file's name in the typing box before anything is sent.

import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { MAX_FILE_BYTES, MAX_FILES_IN_A_DRAFT } from "../shared/e2e-files.js";
import { fileSizeText } from "../shared/file-names.js";

const words = (text) => new Set(text.trim().split(/\s+/));

// Folders that hold keys, sign-ins or a browser's memory, wherever they are in the path
// (every folder and file whose name starts with a dot is refused already: .ssh, .aws,
// .gnupg, .env, .config, ...). Compared in lower case, with "/" between the parts.
const SECRET_FOLDERS = [
  "library/keychains", "library/cookies", "library/safari", "library/mail", "library/messages", "library/passwords",
  "library/containers", "library/group containers", "library/accounts",
  "application support/google/chrome", "application support/chromium", "application support/bravesoftware",
  "application support/microsoft edge", "application support/firefox", "application support/arc",
  "application support/vivaldi", "application support/com.operasoftware.opera", "application support/com.apple.tcc",
  "application support/claude", "application support/1password", "application support/bitwarden",
  "google/chrome/user data", "chromium/user data", "microsoft/edge/user data", "bravesoftware/brave-browser",
  "vivaldi/user data", "opera software", "mozilla/firefox", "roaming/claude",
  "microsoft/credentials", "microsoft/protect", "microsoft/crypto", "microsoft/vault", "microsoft/systemcertificates",
  "roaming/gcloud", "roaming/gnupg", "banana-chat-mcp", "windows/system32/config",
];
// The system's own places, from the root of the disk.
const SYSTEM_FOLDERS = ["/etc/", "/private/etc/", "/private/var/db/", "/var/db/", "/dev/", "/proc/", "/sys/"];
const SECRET_NAMES = words(`
  id_rsa id_dsa id_ecdsa id_ed25519 id_ecdsa_sk id_ed25519_sk credentials credentials.json credentials.csv
  client_secret.json service-account.json secrets.json secrets.yaml secrets.yml token.json tokens.json
  master.passwd shadow sam ntuser.dat login.keychain wallet.dat terraform.tfvars banana-chat-settings.json
`);
const SECRET_EXTENSIONS = words("env pem p8 p12 pfx ppk kdb kdbx keychain keychain-db jks keystore dpapi tfstate tfvars ovpn agilekeychain opvault 1pux");
const PRIVATE_KEY = /^\s*(-----BEGIN [A-Z0-9 ]*PRIVATE KEY|PuTTY-User-Key-File)/;
const ZIP_START = "PK";                 // a Keynote presentation ("talk.key") is a zip file; a key is not


export class FileRefused extends Error {}


// Every file, checked and open for reading: [{ name, size, read(start, end), close() }].
// One refusal refuses them all (FileRefused, saying which and why) and leaves none open.
export async function openLocalFiles(paths, { platform = process.platform, stateFolder = "" } = {}) {
  if (!Array.isArray(paths) || paths.length === 0) throw new FileRefused("Give at least one file");
  if (paths.length > MAX_FILES_IN_A_DRAFT) throw new FileRefused(`One draft holds at most ${MAX_FILES_IN_A_DRAFT} files`);

  const files = [];

  try {
    for (const path of paths) files.push(await openLocalFile(path, { platform, stateFolder }));
  } catch (error) {
    await closeFiles(files);
    throw error;
  }

  return files;
}


export async function closeFiles(files) {
  for (const file of files) await file.close().catch(() => {});
}


async function openLocalFile(path, { platform, stateFolder }) {
  refuse(path, pathProblem(path, platform) || secretProblem(path, { platform, stateFolder }));

  const real = await realpath(path).catch((error) => refuse(path, whyNot(error)));

  refuse(path, secretProblem(real, { platform, stateFolder: await realpath(stateFolder).catch(() => stateFolder) }));

  // Looked at before it is opened: opening a pipe or a device may hang, or do something.
  const found = await lstat(real).catch((error) => refuse(path, whyNot(error)));

  refuse(path, kindProblem(found));

  const handle = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)).catch((error) => refuse(path, whyNot(error)));

  try {
    const opened = await handle.stat();

    refuse(path, opened.dev !== found.dev || opened.ino !== found.ino ? "it changed while it was being opened" : kindProblem(opened));

    const read = (start, end) => readPart(handle, start, end);

    refuse(path, contentProblem(real, await read(0, Math.min(opened.size, 4096)), platform));

    return { name: pathOf(platform).basename(real), size: opened.size, read, close: () => handle.close() };
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}


async function readPart(handle, start, end) {
  const bytes = new Uint8Array(end - start);
  let filled = 0;

  while (filled < bytes.length) {
    const { bytesRead } = await handle.read(bytes, filled, bytes.length - filled, start + filled);

    if (bytesRead === 0) break;

    filled += bytesRead;
  }

  return bytes.subarray(0, filled);
}


// ---------- the rules ----------

function refuse(path, problem) {
  if (problem) throw new FileRefused(`${JSON.stringify(String(path).slice(0, 300))} cannot be drafted: ${problem}`);
}


function pathOf(platform) {
  return platform === "win32" ? win32 : posix;
}


export function pathProblem(path, platform = process.platform) {
  if (typeof path !== "string" || !path || path.includes("\0")) return "it is not a path";

  if (platform !== "win32") return posix.isAbsolute(path) ? null : "give its absolute path";

  // "\\server\share" would sign in to that server; "\\?\" and "\\.\" name devices.
  if (/^[\\/]{2}/.test(path)) return "network and device paths are not allowed: copy it to this PC";
  if (!/^[A-Za-z]:[\\/]/.test(path)) return "give its absolute path (C:\\...)";
  if (path.slice(2).includes(":")) return "it is not an ordinary file";

  return null;
}


// Why a path is refused for where it is or what it is called, else null.
export function secretProblem(path, { platform = process.platform, stateFolder = "" } = {}) {
  const parts = partsOf(path, platform);
  const joined = `/${parts.join("/")}/`;
  const name = parts.at(-1) || "";
  const extension = name.includes(".") ? name.split(".").at(-1) : "";
  const ownFolder = stateFolder ? `/${partsOf(stateFolder, platform).join("/")}/` : "";

  if (ownFolder && joined.startsWith(ownFolder)) return "it is in this server's own key store";
  if (parts.some((part) => part.startsWith("."))) return "it is hidden, or in a hidden folder, where keys and settings are kept";
  if (platform !== "win32" && SYSTEM_FOLDERS.some((folder) => joined.startsWith(folder))) return "it is one of the system's own files";
  if (SECRET_FOLDERS.some((folder) => joined.includes(`/${folder}/`))) return "it is in a place where passwords, keys or browser data are kept";
  if (SECRET_NAMES.has(name) || SECRET_EXTENSIONS.has(extension) || /^env\.|\.env\./.test(name)) return "a file of this name usually holds passwords or keys";

  return null;
}


// The path's parts as the rules compare them: in lower case, links not followed.
export function partsOf(path, platform) {
  return pathOf(platform).normalize(path).normalize("NFC").toLowerCase().split(platform === "win32" ? /[\\/]/ : "/")
    // Windows ignores dots and spaces at the end of a name: ".ssh. " is ".ssh".
    .map((part) => (platform === "win32" ? part.replace(/[. ]+$/, "") : part))
    .filter(Boolean);
}


function kindProblem(stats) {
  if (stats.isDirectory()) return "it is a folder: only single files can be drafted";
  if (!stats.isFile()) return "it is not an ordinary file";
  if (stats.size > MAX_FILE_BYTES) return `it is ${fileSizeText(stats.size)}, and a file can be at most ${fileSizeText(MAX_FILE_BYTES)}`;

  return null;
}


function contentProblem(path, start, platform) {
  const beginning = Buffer.from(start).toString("latin1");
  const isKeyFile = pathOf(platform).extname(path).toLowerCase() === ".key" && !beginning.startsWith(ZIP_START);

  return PRIVATE_KEY.test(beginning) || isKeyFile ? "it is a private key" : null;
}


function whyNot(error) {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return "there is no such file";
  if (error.code === "EACCES" || error.code === "EPERM") return "this computer does not let Claude read it";

  return `it cannot be opened (${error.code || error.message})`;
}
