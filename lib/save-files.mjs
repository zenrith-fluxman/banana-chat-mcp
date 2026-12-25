// A file someone sent in the chat, written to a folder of this computer (save_file). Its
// name and its content come from another person, so:
//
//   - the folder is an ordinary one: the member's own, or another disk's. Never a hidden
//     folder, the system's or the apps' places, a network place, or one whose files start
//     by themselves. The rules of local-files.mjs hold too, on the path as given and on
//     the real one behind any links
//   - the name is made safe (file-names.js) and nothing is ever replaced: a taken name
//     gets a number
//   - it is written under a name of our own, marked as downloaded from outside before it
//     holds anything, and gets its real name only once every piece has passed
//   - it is never opened, and never made executable
//
// Nothing of a file that did not pass stays behind (except when this process is killed
// outright: then "banana-chat-<random>.part" does, which is marked and useless).

import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { link, open, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { DamagedFile } from "../shared/e2e-files.js";
import { safeFileName, splitFileName } from "../shared/file-names.js";
import { APP_NAME } from "./app-name.mjs";
import { partsOf, pathProblem, secretProblem } from "./local-files.mjs";

const run = promisify(execFile);
const COMMAND_WAIT_MS = 10_000;
const MOST_NUMBERED_NAMES = 1000;       // up to " (999)"
// Linux and some disks count a name's bytes in UTF-8, macOS and Windows its UTF-16 units
// (never more than the bytes): 255 of either.
const MAX_NAME_BYTES = 255;

// Folders that are really one document or one program.
const PACKAGE = /\.(app|appex|bundle|framework|plugin|kext|pkg|prefpane|saver|component|vst3?|workflow|action|scptd|photoslibrary|photolibrary|musiclibrary|tvlibrary|aplibrary|imovielibrary|fcpbundle|logicx|band|sparsebundle|backupbundle)$/;
// On a Mac or another disk's root.
const SYSTEM_PLACES = new Set(["system", "library", "applications", "network", "private", "usr", "bin", "sbin", "etc", "var", "opt", "cores", "dev"]);
// On any Windows drive's root ("$recycle.bin" and the like start with "$").
const WINDOWS_SYSTEM_PLACES = new Set(["windows", "windows.old", "program files", "program files (x86)", "program files (arm)", "programdata", "system volume information", "recovery", "perflogs", "boot", "efi", "msocache", "config.msi"]);
// PowerShell runs the profile it finds in these at every start.
const WINDOWS_STARTUP = ["/start menu/", "/documents/windowspowershell/", "/documents/powershell/"];

// Names that Windows keeps for devices, beyond the ones file-names.js knows.
const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(?=\.|$)/i;
// Names that something acts on just because a file is called so: Explorer, a drive being
// plugged in, or an AI agent started in that folder.
const ACTED_ON_BY_NAME = /^(desktop\.ini|autorun\.inf|folder\.htt|claude(\.local)?\.md|agents(\.override)?\.md|gemini\.md)$/i;


export class SaveRefused extends Error {}


// ---------- the folder ----------

// The real path of the folder to save in (Downloads when none is given), or SaveRefused.
export async function folderToSaveIn(folder, { platform = process.platform, home = homedir(), stateFolder = "", mounts = listMounts } = {}) {
  const given = folder || join(home, "Downloads");

  refuse(given, pathProblem(given, platform) || secretProblem(given, { platform, stateFolder }));

  const real = await realpath(given).catch((error) => refuse(given, whyNot(error)));
  const found = await stat(real).catch((error) => refuse(given, whyNot(error)));

  refuse(given, found.isDirectory() ? null : "it is not a folder");

  const realHome = await realpath(home).catch(() => home);
  const realStateFolder = await realpath(stateFolder).catch(() => stateFolder);

  // A Windows drive letter may stand for a network place: its real path then says so.
  refuse(given, pathProblem(real, platform) || secretProblem(real, { platform, stateFolder: realStateFolder }) || placeProblem(real, { platform, home: realHome }));

  if (platform === "darwin") refuse(given, mountProblem(real, await mounts().catch(() => "")));

  return real;
}


// Why a folder (its real path) is not an ordinary one, else null.
export function placeProblem(path, { platform = process.platform, home = homedir() } = {}) {
  const parts = partsOf(path, platform);
  const joined = `/${parts.join("/")}/`;
  const homeJoined = `/${partsOf(home, platform).join("/")}/`;
  const inHome = joined.startsWith(homeJoined);

  if (parts.some((part) => PACKAGE.test(part))) return "it is inside an app or a library";

  if (platform === "win32") return windowsPlaceProblem(parts, joined, inHome);

  if (inHome) {
    const [first] = joined.slice(homeJoined.length).split("/");

    return first === "library" || first === "applications" ? "it is where apps keep their own files" : null;
  }

  if (parts[0] === "users" && parts[1] === "shared") return null;

  if (parts[0] === "volumes" && parts.length >= 2) {
    const [, , first, , inThatHome] = parts;

    return SYSTEM_PLACES.has(first) || (first === "users" && inThatHome === "library") ? "it is one of the system's or the apps' own places" : null;
  }

  return "it is outside the member's own folders and disks";
}


function windowsPlaceProblem(parts, joined, inHome) {
  const [, first, second] = parts;

  if (!first) return "it is the root of a drive";
  if (WINDOWS_SYSTEM_PLACES.has(first) || first.startsWith("$")) return "it is one of the system's own places";
  if (joined.includes("/appdata/")) return "it is where apps keep their own files";
  if (WINDOWS_STARTUP.some((place) => joined.includes(place))) return "what is in it can start by itself";
  if (first === "users" && !inHome && second !== "public") return "it is another account's folder";

  return null;
}


// `listed` is what macOS's mount command prints: "<what> on <where> (apfs, local, ...)". The
// disk that holds the path must be marked "local"; when that cannot be told, it is refused.
export function mountProblem(path, listed) {
  const wanted = `${path}/`.normalize("NFC").toLowerCase();
  let holding = null;

  for (const line of listed.split("\n")) {
    const [, where, options] = /^.*? on (\/.*) \(([^()]*)\)$/.exec(line) || [];

    if (!where) continue;

    const start = where === "/" ? "/" : `${where}/`.normalize("NFC").toLowerCase();

    if (wanted.startsWith(start) && start.length >= (holding?.start.length || 0)) holding = { start, options: options.split(", ") };
  }

  if (!holding) return "this Mac did not say which disk it is on";

  return holding.options.includes("local") ? null : "it is on a network disk";
}


async function listMounts() {
  return (await run("/sbin/mount", [], { timeout: COMMAND_WAIT_MS })).stdout;
}


function refuse(folder, problem) {
  if (problem) throw new SaveRefused(`Files cannot be saved in ${JSON.stringify(String(folder).slice(0, 300))}: ${problem}`);
}


// ---------- the name ----------

export function nameToSaveAs(name) {
  const safe = safeFileName(name);

  return fitting(WINDOWS_DEVICE.test(safe) || ACTED_ON_BY_NAME.test(safe) ? `_${safe}` : safe);
}


// The name with its stem cut at the end, by whole characters as a reader sees them (an
// emoji of several parts, a letter with its accents), so that a disk takes it with the
// longest number too. The extension always stays.
function fitting(name) {
  const longest = MAX_NAME_BYTES - bytesIn(` (${MOST_NUMBERED_NAMES - 1})`);

  if (bytesIn(name) <= longest) return name;

  const { stem, extension } = splitFileName(name);
  let left = longest - bytesIn(`…${extension}`);
  let kept = "";

  for (const { segment } of new Intl.Segmenter("en", { granularity: "grapheme" }).segment(stem)) {
    left -= bytesIn(segment);

    if (left < 0) break;

    kept += segment;
  }

  return `${kept || "file"}…${extension}`;
}


function bytesIn(text) {
  return Buffer.byteLength(text, "utf8");
}


// "notes.txt", then "notes (1).txt", "notes (2).txt", ...
function numbered(name, number) {
  const { stem, extension } = splitFileName(name);

  return number ? `${stem} (${number})${extension}` : name;
}


// ---------- writing ----------

// Writes the file `download(onPiece)` gives and returns its path. `folder` comes from
// folderToSaveIn. Throws, leaving nothing behind, unless all of it arrived and passed.
export async function saveInto(folder, { name, size, download }, { platform = process.platform, mark = markAsDownloaded, linkFile = link } = {}) {
  const temporary = join(folder, `banana-chat-${randomBytes(8).toString("hex")}.part`);
  let handle = null;

  cleanUpOnExit(temporary);

  try {
    handle = await open(temporary, "wx", 0o600).catch((error) => refuse(folder, whyNot(error)));
    await mark(temporary, platform).catch(() => refuse(folder, "a file there cannot be marked as downloaded from outside, the mark that makes this computer careful with it. Choose a folder on the computer's own disk"));

    let written = 0;

    await download(async (piece) => {
      await handle.appendFile(piece).catch((error) => refuse(folder, whyNot(error)));
      written += piece.length;
    });

    if (written !== size || (await handle.stat()).size !== size) throw new DamagedFile("the file has another size");

    await handle.sync().catch((error) => refuse(folder, whyNot(error)));
    await handle.close();

    // Minutes may have passed: the folder must still be the one that was checked.
    if (await realpath(folder).catch(() => "") !== folder) refuse(folder, "it was moved or replaced while the file was arriving");

    return await giveName(temporary, folder, nameToSaveAs(name), linkFile);
  } finally {
    await handle?.close().catch(() => {});
    await rm(temporary, { force: true }).then(() => unfinished.delete(temporary), () => {});
  }
}


async function giveName(temporary, folder, name, linkFile) {
  for (let number = 0; number < MOST_NUMBERED_NAMES; number += 1) {
    const path = join(folder, numbered(name, number));

    if (await takeName(temporary, path, linkFile)) return path;
  }

  return refuse(folder, "it already has too many files of this name");
}


// Gives the finished file this name if it is free; false when it is taken (by anything, a
// link that leads nowhere included). A second hard link is made or refused in one step, so
// nothing can come between looking and taking.
async function takeName(temporary, path, linkFile) {
  try {
    await linkFile(temporary, path);

    return true;
  } catch (error) {
    if (error.code === "EEXIST") return false;
  }

  // A disk without hard links (exFAT): an empty file takes the name, in one step as well,
  // and the finished one then replaces that empty file.
  try {
    await (await open(path, "wx", 0o600)).close();
  } catch (error) {
    if (error.code === "EEXIST") return false;

    throw new SaveRefused(`The file could not be given its name: ${whyNot(error)}`);
  }

  try {
    await rename(temporary, path);

    return true;
  } catch (error) {
    await unlink(path).catch(() => {});
    throw new SaveRefused(`The file could not be given its name: ${whyNot(error)}`);
  }
}


function whyNot(error) {
  if (error.code === "ENOENT" || error.code === "ENOTDIR") return "there is no such folder";
  if (error.code === "EACCES" || error.code === "EPERM") return "this computer does not let Claude write there";
  if (error.code === "EROFS") return "that disk cannot be written to";
  if (error.code === "ENOSPC" || error.code === "EDQUOT") return "the disk is full";

  return `it did not work (${error.code || error.name})`;
}


// ---------- the mark of a file from outside ----------

// What a browser puts on a download, so that Gatekeeper (macOS) or SmartScreen and Office
// (Windows) treat it with care. Read back, since a disk may drop it silently; throws when
// it is not there. Only our own temporary name is ever part of a command.
export async function markAsDownloaded(path, platform = process.platform) {
  if (platform === "darwin") {
    const mark = `0081;${Math.floor(Date.now() / 1000).toString(16)};${APP_NAME};${randomUUID().toUpperCase()}`;

    await run("/usr/bin/xattr", ["-w", "com.apple.quarantine", mark, path], { timeout: COMMAND_WAIT_MS });

    const { stdout } = await run("/usr/bin/xattr", ["-p", "com.apple.quarantine", path], { timeout: COMMAND_WAIT_MS });

    if (!stdout.includes(APP_NAME)) throw new Error("the mark did not stay");
  }

  if (platform === "win32") {
    const mark = "[ZoneTransfer]\r\nZoneId=3\r\n";

    await writeFile(`${path}:Zone.Identifier`, mark);

    if (await readFile(`${path}:Zone.Identifier`, "utf8") !== mark) throw new Error("the mark did not stay");
  }
}


// ---------- when this process ends in the middle ----------

const unfinished = new Set();


function cleanUpOnExit(path) {
  if (!process.listeners("exit").includes(removeUnfinished)) process.on("exit", removeUnfinished);

  unfinished.add(path);
}


function removeUnfinished() {
  for (const path of unfinished) {
    try {
      rmSync(path, { force: true });
    } catch {
      // The process is ending: nothing more can be done about it here.
    }
  }
}


// Being told to stop ends the process the ordinary way, so that the above runs.
export function exitOnSignals() {
  for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) process.on(signal, () => process.exit(code));
}
