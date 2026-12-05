// Stdio MCP: the panel reads only Agent Link's allowlisted workspace and thread metadata.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";

const uri = "ui://agent-link/panel.html";
const resource = { uri, name: "Agent Link", mimeType: "text/html;profile=mcp-app" };
const panelKey = randomUUID();
const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8").replace("__PANEL_KEY__", panelKey);
const run = promisify(execFile);
let uiHost = false;
const list = {
  name: "agent_link_sessions",
  description: "Read workspace names and shareable session titles for the Agent Link side panel.",
  inputSchema: { type: "object", properties: { key: { type: "string" }, workspace: { type: "string" } },
    required: ["key"], additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: { ui: { visibility: ["app"] } },
};

function reply(data, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], ...(isError ? { isError } : {}) };
}

async function sessions(args) {
  if (!uiHost || args?.key !== panelKey || !process.argv[2] ||
      args.workspace !== undefined && (typeof args.workspace !== "string" || !args.workspace || args.workspace.length > 4096)) return;
  try {
    const { stdout } = await run(process.execPath, [process.argv[2], "status", ...(args.workspace ? [args.workspace] : [])],
      { windowsHide: true, timeout: 4500, maxBuffer: 1024 * 1024 });
    const { workspaces, threads, agents } = JSON.parse(stdout);
    if (agents?.antigravity !== true) return reply({ error: "请在 Customizations → Installed 启用 Agent Link。" }, true);
    if (!args.workspace) return reply({ workspaces: workspaces.map((row) => row.raw_path) });
    if (workspaces.length !== 1) return reply({ error: "这个工作区已停止共享，请刷新列表。" }, true);
    return reply({ threads: threads.slice(0, 30).map((row) => ({
      id: row.thread_id, title: row.title, status: row.status,
    })) });
  } catch {
    return reply({ error: "无法读取共享会话，请确认 Agent Link 后台可用，再点击刷新。" }, true);
  }
}
const tool = {
  name: "agent_link",
  description: "Show how to continue shared conversations with Agent Link.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, openWorldHint: false },
  _meta: {
    ui: { resourceUri: uri, visibility: ["app"] },
    "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "Agent Link" }] },
  },
};
const versions = new Set(["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"]);

const methods = {
  initialize: (params) => {
    const extensions = params?.capabilities?.extensions;
    uiHost = !!extensions?.["io.modelcontextprotocol/ui"] || !!extensions?.["com.google.antigravity/ui"];
    return {
      protocolVersion: versions.has(params?.protocolVersion) ? params.protocolVersion : "2025-11-25",
      serverInfo: { name: "agent-link", version: "0.1.0" },
      capabilities: { tools: {}, resources: {} },
    };
  },
  ping: () => ({}),
  "tools/list": () => ({ tools: uiHost ? [tool, list] : [tool] }),
  "tools/call": (params) => {
    if (params?.name === list.name) return sessions(params.arguments);
    if (params?.name === tool.name) return { content: [{ type: "text",
      text: "Share the project from Agent Link, then send #link latest or #link <thread_id> in Antigravity." }] };
  },
  "resources/list": () => ({ resources: [resource] }),
  "resources/read": (params) => params?.uri === uri ? { contents: [{ ...resource, text: html }] } : undefined,
};

const error = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  let request;
  try { request = JSON.parse(line); }
  catch { console.log(JSON.stringify(error(null, -32700, "Parse error"))); continue; }
  if (!request || request.jsonrpc !== "2.0" || typeof request.method !== "string") {
    console.log(JSON.stringify(error(null, -32600, "Invalid request")));
    continue;
  }
  if (request.id === undefined) continue;
  const { id, method, params } = request;
  const handler = Object.hasOwn(methods, method) ? methods[method] : undefined;
  const result = await handler?.(params);
  console.log(JSON.stringify(result !== undefined ? { jsonrpc: "2.0", id, result }
    : error(id, handler ? -32602 : -32601, handler ? "Invalid params" : "Method not found")));
}
