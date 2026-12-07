// MCP over stdio in its plainest form: one JSON-RPC message per line on stdin, one answer
// per line on stdout. Logs go to stderr only (stdout belongs to the protocol).

import { createInterface } from "node:readline";

import { COMPUTER } from "./settings.mjs";

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "banana-chat-local", version: "1.0.0" };
const INSTRUCTIONS =
  "Banana Chat is a private family chat. Use list_conversations to see the main chat and its threads, " +
  "read_messages for context (thread_id reads a thread). You cannot send messages: draft_message puts text " +
  "in the member's typing box (of the main chat, or of a thread with thread_id) for them to send. This " +
  `server is one of the member's end-to-end encrypted devices, on this ${COMPUTER}.`;


export function answerFor(request, { tools, callTool }) {
  const id = request.id;
  const params = request.params || {};

  if (request.method === "initialize") {
    const version = SUPPORTED_PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : SUPPORTED_PROTOCOL_VERSIONS[0];

    return { jsonrpc: "2.0", id, result: { protocolVersion: version, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS } };
  }

  if (request.method === "ping") return { jsonrpc: "2.0", id, result: {} };
  if (request.method === "tools/list") return { jsonrpc: "2.0", id, result: { tools } };

  if (request.method === "tools/call") {
    return Promise.resolve(callTool(params.name, params.arguments || {})).then((result) => ({ jsonrpc: "2.0", id, result }));
  }

  return { jsonrpc: "2.0", id, error: { code: -32601, message: `Unknown method: ${request.method}` } };
}


export function serveStdio({ tools, callTool, input = process.stdin, output = process.stdout, onClose = () => {} }) {
  const lines = createInterface({ input });

  lines.on("line", async (line) => {
    if (!line.trim()) return;

    let request;

    try {
      request = JSON.parse(line);
    } catch {
      return output.write(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Expected one JSON-RPC message per line." } }) + "\n");
    }

    // A notification (no id) needs no answer.
    if (request.id === undefined || request.id === null) return;

    try {
      output.write(JSON.stringify(await answerFor(request, { tools, callTool })) + "\n");
    } catch (error) {
      output.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32603, message: error.message } }) + "\n");
    }
  });

  lines.on("close", onClose);
}
