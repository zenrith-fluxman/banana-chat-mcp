// Secrets of this device on Windows: the same three values as the Mac's Keychain (identity,
// state-key, refresh-token), each sealed with DPAPI for the current Windows user
// (ProtectedData, scope CurrentUser) and kept as one file per value:
//
//   %APPDATA%\banana-chat-mcp\secrets\<account>.dpapi     base64 of the DPAPI blob
//
// Only this Windows account, on this PC, can open them (DPAPI ties the key to the user's
// logon secret); copied elsewhere, the files are useless. Like the Keychain, any program
// running as the same user could ask DPAPI to open them.
//
// DPAPI is reached through Windows PowerShell (always installed), with no dependencies. The
// script travels as -EncodedCommand and holds no secret; the value goes in and out over the
// process's standard input and output only, so a secret never appears in a process's
// arguments (which any local user could list). Everything on those pipes is base64 (ASCII),
// so console code pages cannot garble it.
//
// A value read is remembered with the file's size and time, so a second read of an unchanged
// file does not start PowerShell again (another process, e.g. `cli.mjs sign-in`, rewriting
// the file is noticed).

import { spawn } from "node:child_process";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

const SAFE_NAME = /^[A-Za-z0-9._-]+$/;


export function windowsSecrets(service, { dir, powershell = runPowerShell } = {}) {
  checkName(service);

  const remembered = new Map();   // account -> { version, value }

  return {
    async get(account) {
      const path = pathOf(account);
      const version = await fileVersion(path);

      if (!version) {
        remembered.delete(account);
        return null;
      }

      const known = remembered.get(account);

      if (known && known.version === version) return structuredClone(known.value);

      const sealed = (await readFile(path, "utf8")).trim();
      const opened = await powershell(unprotectScript(service, account), sealed).catch(() => {
        throw new Error(`Windows (DPAPI) refused to open ${account}: it was sealed by another Windows user or PC`);
      });
      const value = decode(opened);

      remembered.set(account, { version, value });

      return structuredClone(value);
    },

    async set(account, value) {
      const path = pathOf(account);
      const sealed = await powershell(protectScript(service, account), encode(value)).catch(() => {
        throw new Error(`Windows (DPAPI) refused to store ${account}`);
      });

      if (!/^[A-Za-z0-9+/=]+$/.test(sealed)) throw new Error(`Windows (DPAPI) returned something unexpected for ${account}`);

      await mkdir(dir, { recursive: true, mode: 0o700 });

      const temporary = `${path}.${process.pid}.tmp`;

      await writeFile(temporary, sealed, { mode: 0o600 });
      await rename(temporary, path);
      remembered.set(account, { version: await fileVersion(path), value: structuredClone(value) });
    },

    async remove(account) {
      remembered.delete(account);
      await unlink(pathOf(account)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    },
  };


  function pathOf(account) {
    checkName(account);

    return join(dir, `${account}.dpapi`);
  }
}


// The PowerShell scripts. Each reads base64 from standard input and writes base64 to
// standard output. The entropy ties a blob to its service and account (a blob moved to
// another account's file does not open).
export function protectScript(service, account) {
  return dpapiScript("Protect", service, account);
}


export function unprotectScript(service, account) {
  return dpapiScript("Unprotect", service, account);
}


function dpapiScript(operation, service, account) {
  checkName(service);
  checkName(account);

  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    `$entropy = [Text.Encoding]::UTF8.GetBytes('${service}/${account}')`,
    `$result = [Security.Cryptography.ProtectedData]::${operation}($data, $entropy, [Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($result))",
  ].join("\n");
}


// Runs a script in Windows PowerShell: the script as -EncodedCommand (UTF-16LE base64, as
// PowerShell expects), `input` on standard input. Resolves with standard output, trimmed.
export function runPowerShell(script, input, { spawnImpl = spawn, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawnImpl(powerShellPath(env), powerShellArguments(script), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "";
    let errors = "";

    child.stdout.on("data", (chunk) => { output += chunk; });
    child.stderr.on("data", (chunk) => { errors += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      // stderr is not passed on: it never holds a secret, but keep error messages short.
      if (code !== 0) return reject(new Error(`PowerShell exited ${code}${errors ? `: ${errors.split("\n")[0].slice(0, 200)}` : ""}`));

      resolve(output.trim());
    });
    child.stdin.end(input);
  });
}


export function powerShellArguments(script) {
  return ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")];
}


function powerShellPath(env) {
  return join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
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


function encode(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64");
}


function decode(text) {
  return JSON.parse(Buffer.from(text, "base64").toString("utf8"));
}


function checkName(name) {
  if (!SAFE_NAME.test(name)) throw new Error(`not a safe secret name: ${name}`);
}
