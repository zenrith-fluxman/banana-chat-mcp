// This device's identity keys, made the way the app makes them (web/e2e-keys.js): an ECDH
// P-256 pair (the ratchet's identity key) and an ML-KEM-768 pair (published like the app's,
// not used by v1 messages), with a random 32-hex device id. The private halves live in the
// Keychain only ("identity"): the ECDH key as PKCS#8 bytes, the ML-KEM key as its 64-byte
// seed (ML-KEM key generation from a seed is deterministic). Loaded, the ECDH private key
// is a non-exportable WebCrypto key, as in the browser.

import { createPublicKey, webcrypto } from "node:crypto";

import { APP_NAME } from "./app-name.mjs";
import { ml_kem768 } from "../shared/ml-kem.js";

const subtle = webcrypto.subtle;
const ECDH = { name: "ECDH", namedCurve: "P-256" };
const IDENTITY_ACCOUNT = "identity";


// The identity of this Mac's device for this member, made on first use. Returns
// { deviceId, privateKey, publicKey, ecdhPublic, mlkemPublic, email, createdAt, isNew }.
export async function loadOrCreateIdentity(secrets, email) {
  const stored = await secrets.get(IDENTITY_ACCOUNT);

  if (stored) {
    if (stored.email !== email) throw new Error(`this computer's ${APP_NAME} device belongs to ${stored.email}; signed in as someone else (run \`node cli.mjs reset\` in the mcp-local folder to start over)`);

    return { ...(await fromStored(stored)), isNew: false };
  }

  const created = await createIdentity(email);

  await secrets.set(IDENTITY_ACCOUNT, created);

  return { ...(await fromStored(created)), isNew: true };
}


export async function readIdentity(secrets) {
  const stored = await secrets.get(IDENTITY_ACCOUNT);

  return stored ? fromStored(stored) : null;
}


export async function forgetIdentity(secrets) {
  await secrets.remove(IDENTITY_ACCOUNT);
}


async function createIdentity(email) {
  const pair = await subtle.generateKey(ECDH, true, ["deriveBits"]);
  const pkcs8 = new Uint8Array(await subtle.exportKey("pkcs8", pair.privateKey));
  const seed = webcrypto.getRandomValues(new Uint8Array(64));
  const deviceId = Buffer.from(webcrypto.getRandomValues(new Uint8Array(16))).toString("hex");

  return {
    v: 1,
    email,
    device_id: deviceId,
    ecdh_private_pkcs8: Buffer.from(pkcs8).toString("base64url"),
    mlkem_seed: Buffer.from(seed).toString("base64url"),
    created_at: Date.now(),
  };
}


async function fromStored(stored) {
  const pkcs8 = Buffer.from(stored.ecdh_private_pkcs8, "base64url");
  const privateKey = await subtle.importKey("pkcs8", pkcs8, ECDH, false, ["deriveBits"]);
  const publicKey = new Uint8Array(rawPublicKey(pkcs8));
  const mlkem = ml_kem768.keygen(new Uint8Array(Buffer.from(stored.mlkem_seed, "base64url")));

  mlkem.secretKey.fill(0);

  return {
    email: stored.email,
    deviceId: stored.device_id,
    privateKey,
    publicKey,
    ecdhPublic: Buffer.from(publicKey).toString("base64url"),
    mlkemPublic: Buffer.from(mlkem.publicKey).toString("base64url"),
    createdAt: stored.created_at,
  };
}


// The uncompressed P-256 public point (65 bytes, 0x04 x y), as the app publishes it.
function rawPublicKey(pkcs8) {
  const jwk = createPublicKey({ key: pkcs8, format: "der", type: "pkcs8" }).export({ format: "jwk" });

  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
}
