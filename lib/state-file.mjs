// This device's ratchet state, in one encrypted file: the store that web/e2e-core.js needs
// (the browser app keeps the same in IndexedDB, web/e2e-store.js).
//
//   <home>/state.enc      AES-256-GCM over JSON { sessions, plaintexts, meta }; the key is a
//                         random 32 bytes in the Keychain ("state-key"); mode 600, written
//                         whole to a temporary file and renamed, so it is never half written
//   <home>/ratchet.lock   held while a step runs: two MCP processes (two Claude Code windows)
//                         take turns, like two tabs of the app under the Web Locks API
//
//   sessions    one record per pair of devices (this device -> another), as e2e-core keeps them
//   plaintexts  every message, transcript and draft this device opened or sealed (a message
//               key is used once: this is the only way to read it again; history lives per device)
//   meta        what this device knows of itself: when it was registered, how far each
//               conversation has been read
//
// Ratchet states hold WebCrypto private keys (non-exportable to the ratchet code); here they
// are written as PKCS#8 bytes inside the encrypted file and imported again, non-exportable.

import { AsyncLocalStorage } from "node:async_hooks";
import { KeyObject, webcrypto } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile, chmod } from "node:fs/promises";
import { join } from "node:path";
import { APP_NAME } from "./app-name.mjs";

const subtle = webcrypto.subtle;
const ECDH = { name: "ECDH", namedCurve: "P-256" };
const FILE_LABEL = new TextEncoder().encode("banana-chat-mcp state v1");
const LOCK_WAIT_MS = 30_000;
const LOCK_STALE_MS = 120_000;
const STATE_KEY_ACCOUNT = "state-key";


export async function openStateFile({ home, secrets, lockWaitMs = LOCK_WAIT_MS }) {
  await mkdir(home, { recursive: true, mode: 0o700 });
  await chmod(home, 0o700);

  const statePath = join(home, "state.enc");
  const lockPath = join(home, "ratchet.lock");
  const insideLock = new AsyncLocalStorage();
  const key = await stateKey(secrets, statePath);
  let state = emptyState();
  let loadedVersion = null;   // the file's size and time when last read or written
  let queue = Promise.resolve();

  await reload(true);

  return { withLock, readSessions, readPlaintext, save, readMeta, updateMeta, statePath, lockPath };


  // One step at a time in this process, and across processes through the lock file; the
  // state is read again inside, so a step always starts from what the other process wrote.
  function withLock(work) {
    if (insideLock.getStore()) return work();

    const run = queue.then(() => underFileLock(lockPath, lockWaitMs, async () => {
      await reload(false);

      return insideLock.run(true, work);
    }));

    queue = run.catch(() => {});

    return run;
  }


  async function readSessions(id) {
    await reload(false);

    return state.sessions[id]?.sessions || [];
  }


  async function readPlaintext(id) {
    await reload(false);

    return state.plaintexts[id] || null;
  }


  // All or nothing: the sessions and the plaintexts land in the file together.
  async function save({ sessions = [], plaintexts = [] }) {
    return withLock(async () => {
      for (const record of sessions) state.sessions[record.id] = record;
      for (const record of plaintexts) state.plaintexts[record.id] = record;

      await write();
    });
  }


  async function readMeta() {
    await reload(false);

    return structuredClone(state.meta);
  }


  async function updateMeta(change) {
    return withLock(async () => {
      state.meta = { ...state.meta, ...change(structuredClone(state.meta)) };

      await write();

      return structuredClone(state.meta);
    });
  }


  // ---------- the file ----------

  async function reload(force) {
    const version = await fileVersion(statePath);

    if (!version) return;
    if (!force && version === loadedVersion) return;

    const sealed = JSON.parse(await readFile(statePath, "utf8"));
    const plaintext = await subtle.decrypt({ name: "AES-GCM", iv: Buffer.from(sealed.iv, "base64url"), additionalData: FILE_LABEL }, key, Buffer.from(sealed.data, "base64url"))
      .catch(() => { throw new Error("the state file cannot be opened with the key in the Keychain"); });

    state = await revive(JSON.parse(new TextDecoder().decode(plaintext)));
    loadedVersion = version;
  }


  async function write() {
    const iv = webcrypto.getRandomValues(new Uint8Array(12));
    const plaintext = new TextEncoder().encode(JSON.stringify(flatten(state)));
    const data = new Uint8Array(await subtle.encrypt({ name: "AES-GCM", iv, additionalData: FILE_LABEL }, key, plaintext));
    const temporary = `${statePath}.${process.pid}.tmp`;

    await writeFile(temporary, JSON.stringify({ v: 1, iv: Buffer.from(iv).toString("base64url"), data: Buffer.from(data).toString("base64url") }), { mode: 0o600 });
    await rename(temporary, statePath);

    loadedVersion = await fileVersion(statePath);
  }
}


function emptyState() {
  return { sessions: {}, plaintexts: {}, meta: {} };
}


async function fileVersion(path) {
  try {
    const info = await stat(path);

    return `${info.size}:${info.mtimeMs}:${info.ino}`;
  } catch (error) {
    if (error.code === "ENOENT") return null;

    throw error;
  }
}


// The key of the state file: made once, kept in the Keychain. A state file without its key
// cannot be read, and is never silently replaced by an empty one.
async function stateKey(secrets, statePath) {
  let stored = await secrets.get(STATE_KEY_ACCOUNT);

  if (!stored) {
    if (await fileVersion(statePath)) throw new Error("the state file exists but its key is not in the Keychain");

    stored = { key: Buffer.from(webcrypto.getRandomValues(new Uint8Array(32))).toString("base64url") };
    await secrets.set(STATE_KEY_ACCOUNT, stored);
  }

  return subtle.importKey("raw", Buffer.from(stored.key, "base64url"), "AES-GCM", false, ["encrypt", "decrypt"]);
}


// ---------- the lock file ----------

export async function underFileLock(lockPath, waitMs, work) {
  const deadline = Date.now() + waitMs;

  while (true) {
    try {
      const handle = await open(lockPath, "wx", 0o600);

      await handle.writeFile(`${process.pid} ${Date.now()}`);
      await handle.close();
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;

      if (await lockIsStale(lockPath)) {
        await unlink(lockPath).catch(() => {});
        continue;
      }

      if (Date.now() > deadline) throw new Error(`another ${APP_NAME} MCP process is holding the ratchet lock`);

      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  try {
    return await work();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}


// A lock whose process is gone (or that is very old) was left by a crash.
async function lockIsStale(lockPath) {
  try {
    const [pid, since] = (await readFile(lockPath, "utf8")).split(" ").map(Number);

    if (Date.now() - since > LOCK_STALE_MS) return true;

    try {
      process.kill(pid, 0);

      return false;
    } catch (error) {
      return error.code === "ESRCH";
    }
  } catch {
    return false;   // being written right now
  }
}


// ---------- keys and bytes in JSON ----------

function flatten(value) {
  if (value instanceof Uint8Array) return { $bytes: Buffer.from(value).toString("base64url") };

  if (value instanceof globalThis.CryptoKey) {
    if (value.type !== "private" || value.algorithm.name !== "ECDH") throw new Error("only ECDH private keys are kept in the state");

    return { $ecdh_private: KeyObject.from(value).export({ format: "der", type: "pkcs8" }).toString("base64url") };
  }

  if (Array.isArray(value)) return value.map(flatten);

  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, flatten(inner)]));

  return value;
}


async function revive(value) {
  if (Array.isArray(value)) return Promise.all(value.map(revive));

  if (value && typeof value === "object") {
    if (typeof value.$bytes === "string") return new Uint8Array(Buffer.from(value.$bytes, "base64url"));
    if (typeof value.$ecdh_private === "string") return subtle.importKey("pkcs8", Buffer.from(value.$ecdh_private, "base64url"), ECDH, false, ["deriveBits"]);

    const entries = await Promise.all(Object.entries(value).map(async ([name, inner]) => [name, await revive(inner)]));

    return Object.fromEntries(entries);
  }

  return value;
}
