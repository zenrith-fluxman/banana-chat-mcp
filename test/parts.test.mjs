// The parts around the device: the encrypted state file and its lock (two MCP processes
// take turns), the stdio protocol, and the browser sign-in (PKCE, mocked Cognito).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";

import { generateKeyPair } from "../shared/e2e-ratchet.js";
import { createAuth } from "../lib/auth.mjs";
import { answerFor, serveStdio } from "../lib/mcp-stdio.mjs";
import { memorySecrets } from "../lib/secrets.mjs";
import { openStateFile } from "../lib/state-file.mjs";
import { TOOLS } from "../lib/tools.mjs";


async function home() {
  return mkdtemp(join(tmpdir(), "banana-mcp-parts-"));
}


test("the state file keeps sessions with private keys and plaintexts, encrypted, mode 600", async () => {
  const folder = await home();
  const secrets = memorySecrets();
  const store = await openStateFile({ home: folder, secrets });
  const pair = await generateKeyPair();

  await store.save({ sessions: [{ id: "a>b", sessions: [{ sendingKeyPair: pair, rootKey: new Uint8Array([1, 2, 3]), skipped: [] }] }], plaintexts: [{ id: "m1", payload: { text: "secret words" }, at: 1 }] });

  const raw = await readFile(join(folder, "state.enc"), "utf8");

  assert.ok(!raw.includes("secret words"));
  assert.equal((await stat(join(folder, "state.enc"))).mode & 0o777, 0o600);
  assert.equal((await stat(folder)).mode & 0o777, 0o700);

  const reopened = await openStateFile({ home: folder, secrets });
  const [session] = await reopened.readSessions("a>b");

  assert.deepEqual([...session.rootKey], [1, 2, 3]);
  assert.equal(session.sendingKeyPair.privateKey.type, "private");
  assert.equal(session.sendingKeyPair.privateKey.extractable, false);
  assert.equal((await reopened.readPlaintext("m1")).payload.text, "secret words");
});


test("without its Keychain key the state file is refused, never replaced", async () => {
  const folder = await home();

  await (await openStateFile({ home: folder, secrets: memorySecrets() })).save({ plaintexts: [{ id: "x", payload: {} }] });

  await assert.rejects(openStateFile({ home: folder, secrets: memorySecrets() }), /key is not in the Keychain/);
});


test("two processes on the same state take turns and see each other's writes", async () => {
  const folder = await home();
  const secrets = memorySecrets();
  const first = await openStateFile({ home: folder, secrets });
  const second = await openStateFile({ home: folder, secrets });
  const order = [];

  await Promise.all([
    first.withLock(async () => {
      order.push("first in");
      await new Promise((resolve) => setTimeout(resolve, 80));
      await first.save({ plaintexts: [{ id: "from-first", payload: {} }] });
      order.push("first out");
    }),
    new Promise((resolve) => setTimeout(resolve, 10)).then(() => second.withLock(async () => {
      order.push("second in");
      order.push(Boolean(await second.readPlaintext("from-first")) ? "second sees first" : "second missed it");
      await second.save({ plaintexts: [{ id: "from-second", payload: {} }] });
    })),
  ]);

  assert.deepEqual(order, ["first in", "first out", "second in", "second sees first"]);
  assert.ok(await first.readPlaintext("from-second"));
  assert.ok(await first.readPlaintext("from-first"));
});


test("a lock left by a process that died is taken over", async () => {
  const folder = await home();
  const store = await openStateFile({ home: folder, secrets: memorySecrets(), lockWaitMs: 500 });

  await writeFile(join(folder, "ratchet.lock"), `999999 ${Date.now()}`);
  await store.save({ plaintexts: [{ id: "after", payload: {} }] });

  assert.ok(await store.readPlaintext("after"));
});


test("a lock held by a live process makes the other wait, then give up", async () => {
  const folder = await home();
  const store = await openStateFile({ home: folder, secrets: memorySecrets(), lockWaitMs: 150 });

  await writeFile(join(folder, "ratchet.lock"), `${process.pid} ${Date.now()}`);

  await assert.rejects(store.save({ plaintexts: [{ id: "x", payload: {} }] }), /holding the ratchet lock/);
});


test("stdio: initialize, tools/list with the remote MCP's tool names (plus rename_thread, the list pins, the topic tools and the message pins), tools/call, notifications", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const answers = [];

  output.on("data", (chunk) => answers.push(...chunk.toString().trim().split("\n").map((line) => JSON.parse(line))));
  serveStdio({ tools: TOOLS, callTool: async (name) => ({ content: [{ type: "text", text: `called ${name}` }], isError: false }), input, output });

  input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "read_messages", arguments: {} } }) + "\n");
  await new Promise((resolve) => setTimeout(resolve, 30));

  assert.equal(answers.length, 3);
  assert.equal(answers[0].result.protocolVersion, "2025-06-18");
  assert.equal(answers[0].result.serverInfo.name, "banana-chat-local");
  assert.deepEqual(answers[1].result.tools.map((tool) => tool.name), ["list_conversations", "draft_message", "draft_files", "save_file", "send_message", "read_messages", "rename_thread", "pin_conversation", "unpin_conversation", "create_topic", "move_thread_to_topic", "remove_thread_from_topic", "pin_message", "unpin_message"]);
  assert.equal(answers[2].result.content[0].text, "called read_messages");
  assert.equal((await answerFor({ id: 9, method: "nope" }, { tools: TOOLS, callTool: () => {} })).error.code, -32601);
});


test("sign-in: PKCE in the browser, the renewal token into the Keychain, silent renewal", async () => {
  const secrets = memorySecrets();
  const requests = [];
  const idToken = `x.${Buffer.from(JSON.stringify({ email: "elie@example.com" })).toString("base64url")}.y`;
  let challenge = "";

  const fetchImpl = async (url, options) => {
    const fields = Object.fromEntries(new URLSearchParams(options.body));

    requests.push(fields);

    if (fields.grant_type === "authorization_code") {
      assert.equal(createHash("sha256").update(fields.code_verifier).digest("base64url"), challenge);

      return { json: async () => ({ access_token: "access-1", refresh_token: "renewal", id_token: idToken, expires_in: 1 }) };
    }

    return { json: async () => ({ access_token: "access-2", expires_in: 3600 }) };
  };

  const openBrowser = async (url) => {
    const asked = new URL(url);

    assert.equal(asked.searchParams.get("scope"), "openid email aws.cognito.signin.user.admin");
    assert.equal(asked.searchParams.get("code_challenge_method"), "S256");
    challenge = asked.searchParams.get("code_challenge");

    const back = await fetch(`http://localhost:47999/callback?code=the-code&state=${asked.searchParams.get("state")}`);

    assert.equal(back.status, 200);
  };

  const auth = createAuth({ settings: { signInUrl: "https://sign-in.example", clientId: "client", callbackPort: 47999 }, secrets, fetchImpl, openBrowser });

  assert.equal(await auth.signIn(), "elie@example.com");
  assert.deepEqual(await secrets.get("refresh-token"), { ...(await secrets.get("refresh-token")), refresh_token: "renewal", email: "elie@example.com" });
  assert.equal(requests[0].code, "the-code");

  // The first access token expires at once: the next one is renewed silently.
  assert.equal(await auth.accessToken(), "access-2");
  assert.equal(requests[1].grant_type, "refresh_token");
  assert.equal(requests[1].refresh_token, "renewal");
});


test("sign-in: a revoked renewal token signs out", async () => {
  const secrets = memorySecrets({ "refresh-token": { refresh_token: "old", email: "elie@example.com" } });
  const auth = createAuth({ settings: { signInUrl: "https://sign-in.example", clientId: "client" }, secrets, fetchImpl: async () => ({ json: async () => ({ error: "invalid_grant" }) }) });

  await assert.rejects(auth.accessToken(), (error) => error.name === "SignedOut");
  assert.equal(await secrets.get("refresh-token"), null);
});
