/**
 * Self-contained MCP-over-stdio client for poietic-mcp.
 * Spawns the server with the workspace fence set to this repository,
 * exposes call(name, args) / rpc(method, params), mirrors the
 * spawnServer() helper in poietic-mcp/src/test/rpc.mjs.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const LIBRARY_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function resolveServerPath() {
  const serverPath =
    process.env.POIETIC_MCP_SERVER ?? path.join(process.env.HOME ?? "", "Documents/github/poietic-mcp/dist/index.js");
  if (!serverPath) throw new Error("Set POIETIC_MCP_SERVER to poietic-mcp/dist/index.js");
  return serverPath;
}

export function spawnServer(workspace = LIBRARY_ROOT, serverPath = resolveServerPath()) {
  const child = spawn("node", [serverPath], {
    stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, POIETIC_MCP_WORKSPACE: workspace },
  });

  let buf = "";
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  function rpc(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, (msg) => {
        if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
        else resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  async function start() {
    await rpc("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "stock-flow-library-makefile", version: "0.1.0" },
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  }

  async function call(name, args) {
    const res = await rpc("tools/call", { name, arguments: args });
    if (res.result?.isError) throw new Error(`${name} failed: ${res.result.content[0].text}`);
    return JSON.parse(res.result.content[0].text);
  }

  function close() {
    child.kill();
  }

  return { rpc, call, close, start };
}
