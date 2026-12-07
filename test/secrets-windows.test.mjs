// The Windows secret store (DPAPI through PowerShell), with PowerShell mocked: the tests
// run on any system. A fake "DPAPI" seals by reversing and tagging the bytes with the
// entropy the script names, so a wrong script, a wrong account or a lost value shows.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { browserCommand } from "../lib/auth.mjs";
import { platformSecrets } from "../lib/secrets.mjs";
import { powerShellArguments, protectScript, runPowerShell, unprotectScript, windowsSecrets } from "../lib/secrets-windows.mjs";
import { deviceNameFor, defaultHomeFor, installSettings, missingSettings, notConfiguredMessage, readSettings } from "../lib/settings.mjs";

const SECRET = { refresh_token: "very-secret-renewal-token", email: "someone@example.com" };


// Reads what the script asks for, the way the real PowerShell script would.
function fakeDpapi() {
  const calls = [];

  async function powershell(script, input) {
    calls.push({ script, input });

    const operation = /ProtectedData\]::(Protect|Unprotect)\(/.exec(script)[1];
    const entropy = /GetBytes\('([^']+)'\)/.exec(script)[1];

    assert.match(script, /DataProtectionScope\]::CurrentUser/);

    if (operation === "Protect") {
      const data = Buffer.from(input, "base64");

      return Buffer.concat([Buffer.from(`${entropy}|`), Buffer.from(data).reverse()]).toString("base64");
    }

    const sealed = Buffer.from(input, "base64");
    const separator = sealed.indexOf("|");

    if (sealed.subarray(0, separator).toString() !== entropy) throw new Error("wrong entropy");

    return Buffer.from(sealed.subarray(separator + 1)).reverse().toString("base64");
  }

  return { powershell, calls };
}


async function folder() {
  return mkdtemp(join(tmpdir(), "banana-mcp-dpapi-"));
}


test("a value goes through DPAPI into its own file and comes back the same", async () => {
  const dir = join(await folder(), "secrets");
  const dpapi = fakeDpapi();
  const secrets = windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell });

  assert.equal(await secrets.get("refresh-token"), null);

  await secrets.set("refresh-token", SECRET);

  assert.deepEqual(await readdir(dir), ["refresh-token.dpapi"]);

  const onDisk = await readFile(join(dir, "refresh-token.dpapi"), "utf8");

  assert.ok(!onDisk.includes("very-secret"));
  assert.ok(!Buffer.from(onDisk, "base64").toString().includes("very-secret"));

  const reopened = windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell });

  assert.deepEqual(await reopened.get("refresh-token"), SECRET);
});


test("the secret only travels on standard input, never in a script", async () => {
  const dir = await folder();
  const dpapi = fakeDpapi();
  const secrets = windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell });

  await secrets.set("refresh-token", SECRET);
  await windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell }).get("refresh-token");

  for (const call of dpapi.calls) assert.ok(!call.script.includes("very-secret"));

  assert.match(dpapi.calls[0].script, /::Protect\(/);
  assert.match(dpapi.calls[1].script, /::Unprotect\(/);
});


test("an unchanged file is read once; a file rewritten by another process is read again", async () => {
  const dir = await folder();
  const dpapi = fakeDpapi();
  const writer = windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell });
  const reader = windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell });

  await writer.set("state-key", { key: "one" });
  assert.deepEqual(await reader.get("state-key"), { key: "one" });
  assert.deepEqual(await reader.get("state-key"), { key: "one" });
  assert.equal(dpapi.calls.filter((call) => /Unprotect/.test(call.script)).length, 1);

  await new Promise((resolve) => setTimeout(resolve, 20));
  await writer.set("state-key", { key: "two, longer" });
  assert.deepEqual(await reader.get("state-key"), { key: "two, longer" });

  await writer.remove("state-key");
  assert.equal(await reader.get("state-key"), null);
  await writer.remove("state-key");   // removing twice is fine
});


test("a blob moved to another account's file does not open", async () => {
  const dir = await folder();
  const dpapi = fakeDpapi();
  const secrets = windowsSecrets("banana-chat-mcp", { dir, powershell: dpapi.powershell });

  await secrets.set("identity", { a: 1 });
  await writeFile(join(dir, "state-key.dpapi"), await readFile(join(dir, "identity.dpapi"), "utf8"));

  await assert.rejects(secrets.get("state-key"), /DPAPI\) refused to open state-key/);
});


test("PowerShell failing is an error that names the account, never the value", async () => {
  const dir = await folder();
  const failing = windowsSecrets("banana-chat-mcp", { dir, powershell: async () => { throw new Error("PowerShell exited 1"); } });

  await assert.rejects(failing.set("refresh-token", SECRET), (error) => /refused to store refresh-token/.test(error.message) && !error.message.includes("very-secret"));

  const garbage = windowsSecrets("banana-chat-mcp", { dir, powershell: async () => "not base64 at all!" });

  await assert.rejects(garbage.set("refresh-token", SECRET), /returned something unexpected/);
});


test("unsafe names never reach a script or a path", async () => {
  const secrets = windowsSecrets("banana-chat-mcp", { dir: await folder(), powershell: fakeDpapi().powershell });

  await assert.rejects(secrets.get("..\\evil"), /not a safe secret name/);
  assert.throws(() => protectScript("banana-chat-mcp", "x'; Remove-Item C:\\"), /not a safe secret name/);
  assert.throws(() => windowsSecrets("bad name", { dir: "x" }), /not a safe secret name/);
});


test("runPowerShell: Windows PowerShell by full path, the script encoded, the input on stdin", async () => {
  const spawned = [];

  function fakeSpawn(command, args, options) {
    const child = new EventEmitter();

    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();

    let input = "";

    child.stdin.on("data", (chunk) => { input += chunk; });
    child.stdin.on("end", () => {
      spawned.push({ command, args, options, input });
      child.stdout.end(` ${Buffer.from(input).toString("hex")}\r\n`);
      setImmediate(() => child.emit("close", 0));
    });

    return child;
  }

  const script = unprotectScript("banana-chat-mcp", "identity");
  const output = await runPowerShell(script, "c2VjcmV0", { spawnImpl: fakeSpawn, env: { SystemRoot: "C:\\Windows" } });
  const [call] = spawned;

  assert.equal(output, Buffer.from("c2VjcmV0").toString("hex"));
  assert.match(call.command, /System32[\\/]WindowsPowerShell[\\/]v1\.0[\\/]powershell\.exe$/);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.args.slice(0, 5), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand"]);
  assert.equal(Buffer.from(call.args[5], "base64").toString("utf16le"), script);
  assert.ok(!call.args.join(" ").includes("c2VjcmV0"));
  assert.equal(call.input, "c2VjcmV0");
  assert.deepEqual(powerShellArguments(script), call.args);
});


test("runPowerShell: a non-zero exit is an error", async () => {
  function fakeSpawn() {
    const child = new EventEmitter();

    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin.on("finish", () => {
      child.stderr.end("Exception calling \"Unprotect\": Key not valid for use in specified state.\r\n");
      setImmediate(() => child.emit("close", 1));
    });

    return child;
  }

  await assert.rejects(runPowerShell("x", "y", { spawnImpl: fakeSpawn, env: {} }), /PowerShell exited 1: Exception calling "Unprotect"/);
});


test("each system: its device name, its state folder and its secret store", async () => {
  assert.equal(deviceNameFor("darwin"), "Claude on Mac");
  assert.equal(deviceNameFor("win32"), "Claude on Windows");
  assert.equal(defaultHomeFor("win32", { APPDATA: "C:\\Users\\u\\AppData\\Roaming" }, "C:\\Users\\u"), join("C:\\Users\\u\\AppData\\Roaming", "banana-chat-mcp"));
  assert.equal(defaultHomeFor("darwin", {}, "/Users/u"), join("/Users/u", "Library", "Application Support", "banana-chat-mcp"));

  const windows = readSettings({ APPDATA: "/tmp/appdata" }, { platform: "win32" });

  assert.equal(windows.deviceName, "Claude on Windows");
  assert.equal(windows.home, join("/tmp/appdata", "banana-chat-mcp"));

  await assert.rejects(platformSecrets({ platform: "linux", service: "banana-chat-mcp", home: "/tmp" }).get("identity"), /linux is not supported/);
  assert.equal(typeof platformSecrets({ platform: "win32", service: "banana-chat-mcp", home: "/tmp" }).get, "function");
});


const RECEIVED = { BANANA_CHAT_SOCKET_URL: "wss://chat.example/live", BANANA_CHAT_SIGN_IN: "https://sign-in.example/", BANANA_CHAT_CLIENT_ID: "client-1", BANANA_CHAT_CALLBACK_PORT: "47832", OTHER: "dropped" };


test("install-settings copies the received file (a path, or its JSON) into the state folder; environment variables win", async () => {
  const dir = await folder();
  const received = join(dir, "downloads", "banana-chat-settings.json");
  const home = join(dir, "home");
  const packageDir = join(dir, "package");

  await mkdir(join(dir, "downloads"));
  await writeFile(received, JSON.stringify(RECEIVED));

  const unset = readSettings({ BANANA_CHAT_MCP_HOME: home }, { platform: "win32" });

  assert.deepEqual(missingSettings(unset), ["BANANA_CHAT_SOCKET_URL", "BANANA_CHAT_SIGN_IN", "BANANA_CHAT_CLIENT_ID"]);
  assert.match(notConfiguredMessage(missingSettings(unset)), /install-settings <path-to-banana-chat-settings\.json>/);

  const saved = installSettings(received, { home, packageDir });

  assert.equal(saved, join(home, "settings.json"));
  assert.deepEqual(Object.keys(JSON.parse(await readFile(saved, "utf8"))), ["BANANA_CHAT_SOCKET_URL", "BANANA_CHAT_SIGN_IN", "BANANA_CHAT_CLIENT_ID", "BANANA_CHAT_CALLBACK_PORT"]);
  if (process.platform !== "win32") assert.equal((await stat(saved)).mode & 0o777, 0o600);

  const installed = readSettings({ BANANA_CHAT_MCP_HOME: home }, { platform: "win32" });

  assert.equal(installed.socketUrl, "wss://chat.example/live");
  assert.equal(installed.signInUrl, "https://sign-in.example");
  assert.equal(installed.callbackPort, 47832);
  assert.deepEqual(missingSettings(installed), []);

  assert.equal(readSettings({ BANANA_CHAT_MCP_HOME: home, BANANA_CHAT_CLIENT_ID: "env-client" }, { platform: "win32" }).clientId, "env-client");

  const fromJson = join(dir, "home-2");

  installSettings(JSON.stringify(RECEIVED), { home: fromJson, packageDir });
  assert.equal(readSettings({ BANANA_CHAT_MCP_HOME: fromJson }, { platform: "win32" }).clientId, "client-1");
  assert.deepEqual(await readdir(packageDir).catch(() => []), []);
});


test("install-settings refuses a missing or broken file, and the package folder as the state folder", async () => {
  const dir = await folder();
  const packageDir = join(dir, "package");
  const broken = join(dir, "broken.json");

  await writeFile(broken, "not json");

  assert.throws(() => installSettings(undefined, { home: join(dir, "h"), packageDir }), /path of the settings file/);
  assert.throws(() => installSettings(join(dir, "nowhere.json"), { home: join(dir, "h"), packageDir }), /No settings file at/);
  assert.throws(() => installSettings(broken, { home: join(dir, "h"), packageDir }), /not a settings file/);
  assert.throws(() => installSettings("{oops", { home: join(dir, "h"), packageDir }), /not valid JSON/);
  assert.throws(() => installSettings(JSON.stringify({ BANANA_CHAT_SOCKET_URL: "wss://x" }), { home: join(dir, "h"), packageDir }), /lack BANANA_CHAT_SIGN_IN, BANANA_CHAT_CLIENT_ID/);
  assert.throws(() => installSettings(JSON.stringify({ ...RECEIVED, BANANA_CHAT_SOCKET_URL: "http://x" }), { home: join(dir, "h"), packageDir }), /wss:/);
  assert.throws(() => installSettings(JSON.stringify(RECEIVED), { home: packageDir, packageDir }), /inside the package folder/);
  assert.throws(() => installSettings(JSON.stringify(RECEIVED), { home: join(packageDir, "state"), packageDir }), /inside the package folder/);

  await mkdir(packageDir);
  await symlink(packageDir, join(dir, "link"), "junction");
  assert.throws(() => installSettings(JSON.stringify(RECEIVED), { home: join(dir, "link", "state"), packageDir }), /inside the package folder/);
  assert.deepEqual(await readdir(packageDir), []);
});


test("the browser opens without a shell on every system (the address keeps its &)", () => {
  const url = "https://sign-in.example/oauth2/authorize?a=1&b=2";

  assert.deepEqual(browserCommand(url, "darwin"), ["/usr/bin/open", [url]]);
  assert.deepEqual(browserCommand(url, "win32"), ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]);
  assert.deepEqual(browserCommand(url, "linux"), ["xdg-open", [url]]);
});
