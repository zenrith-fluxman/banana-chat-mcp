// Secrets of this device, in the macOS Keychain (login keychain, generic passwords under
// one service name): the identity's private keys, the key that encrypts the state file,
// and the sign-in's renewal token. Values are JSON, stored base64url-encoded, so they
// never need quoting.
//
// Writing goes through `security -i` with the command on its standard input: a secret
// never appears in a process's arguments (which any local user could list). Reading uses
// `security find-generic-password -w`, whose output only this process sees. Nothing here
// ever prints a secret.
//
// memorySecrets() is the same interface in memory, for the tests and the live check (they
// never touch the Keychain). On Windows the same interface is DPAPI (secrets-windows.mjs);
// Linux has no supported store (platformSecrets refuses rather than keep keys in plain files).

import { execFile, spawn } from "node:child_process";
import { join } from "node:path";

import { APP_NAME } from "./app-name.mjs";
import { windowsSecrets } from "./secrets-windows.mjs";

const SECURITY = "/usr/bin/security";
const NOT_FOUND_EXIT_CODE = 44;
const SAFE_NAME = /^[A-Za-z0-9._-]+$/;


// The secret store of this operating system: the Keychain on macOS (unchanged service and
// account names), DPAPI files under <home>/secrets on Windows.
export function platformSecrets({ platform = process.platform, service, home }) {
  if (platform === "darwin") return keychainSecrets(service);
  if (platform === "win32") return windowsSecrets(service, { dir: join(home, "secrets") });

  return unsupportedSecrets(platform);
}


// Every call fails with a clear message; the CLI and the tools show it.
function unsupportedSecrets(platform) {
  const refuse = async () => {
    throw new Error(`${APP_NAME}'s local MCP keeps its keys in the macOS Keychain or Windows DPAPI; ${platform} is not supported`);
  };

  return { get: refuse, set: refuse, remove: refuse };
}


export function keychainSecrets(service) {
  checkName(service);

  return {
    async get(account) {
      checkName(account);

      const output = await new Promise((resolve, reject) => {
        execFile(SECURITY, ["find-generic-password", "-s", service, "-a", account, "-w"], { encoding: "utf8" }, (error, stdout) => {
          if (error && error.code === NOT_FOUND_EXIT_CODE) return resolve(null);
          if (error) return reject(new Error(`the Keychain refused to read ${account} (exit ${error.code})`));

          resolve(stdout.trim());
        });
      });

      return output === null ? null : decode(output);
    },

    async set(account, value) {
      checkName(account);

      await securityInteractive(`add-generic-password -U -s ${service} -a ${account} -w ${encode(value)}\n`, account);
    },

    async remove(account) {
      checkName(account);

      await new Promise((resolve) => execFile(SECURITY, ["delete-generic-password", "-s", service, "-a", account], () => resolve()));
    },
  };
}


export function memorySecrets(initial = {}) {
  const values = new Map(Object.entries(initial));

  return {
    values,
    async get(account) { return values.has(account) ? structuredClone(values.get(account)) : null; },
    async set(account, value) { values.set(account, structuredClone(value)); },
    async remove(account) { values.delete(account); },
  };
}


function securityInteractive(command, account) {
  return new Promise((resolve, reject) => {
    const child = spawn(SECURITY, ["-i"], { stdio: ["pipe", "ignore", "pipe"] });
    let errors = "";

    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      // `security -i` exits 0 even when a command failed; the failure is on stderr.
      if (code !== 0 || /error|fail/i.test(errors)) return reject(new Error(`the Keychain refused to store ${account}`));

      resolve();
    });
    child.stdin.end(command);
  });
}


function encode(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}


function decode(text) {
  return JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
}


function checkName(name) {
  if (!SAFE_NAME.test(name)) throw new Error(`not a safe Keychain name: ${name}`);
}
