import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { board, publishSignal, recentSignals } from "./store.js";
import { startServer } from "./server.js";

function text(value) {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

function dashboardUrl() {
  return (process.env.DASHBOARD_URL || `http://127.0.0.1:${process.env.PORT || 4173}`).replace(/\/$/, "");
}

async function healthUp(url) {
  try {
    const response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(800) });
    return response.ok;
  } catch {
    return false;
  }
}

async function remoteBoard(url) {
  const response = await fetch(`${url}/api/board`, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`Board returned HTTP ${response.status}`);
  return response.json();
}

async function remotePublish(url, input) {
  const token = process.env.INGEST_TOKEN || "";
  if (!token) throw new Error("INGEST_TOKEN is not set, so this process cannot publish to the running board.");
  const response = await fetch(`${url}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(input),
    signal: AbortSignal.timeout(4000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Ingest returned HTTP ${response.status}`);
  return body;
}

export function createMcpServer({ remote } = {}) {
  const mcp = new McpServer({
    name: "signal-board",
    version: "0.1.0",
  });

  mcp.registerTool(
    "list_sources",
    {
      description: "List bots and external signals on the board, with live, sample, stale, or offline status.",
      inputSchema: {},
    },
    async () => {
      const snapshot = remote ? await remote.board() : await board();
      return text({ mode: snapshot.mode, sources: snapshot.sources });
    },
  );

  mcp.registerTool(
    "recent_signals",
    {
      description: "Read the latest readings. Omit source to see every bot. Sample rows are left out.",
      inputSchema: {
        source: z.string().optional().describe("Source id, such as visionbot, rtk, alexa, agents, or weather."),
        limit: z.number().int().min(1).max(50).optional().describe("How many readings to return. Default 20."),
      },
    },
    async ({ source, limit }) => {
      if (remote) {
        const snapshot = await remote.board();
        let rows = snapshot.signals.filter((signal) => !signal.sample);
        if (source) rows = rows.filter((signal) => signal.sourceId === source.trim().toLowerCase());
        return text(rows.slice(0, limit || 20));
      }
      return text(await recentSignals({ source, limit }));
    },
  );

  mcp.registerTool(
    "publish_signal",
    {
      description: "Publish one reading from a bot. Repeating the same title and body refreshes the existing row.",
      inputSchema: {
        source: z.string().describe("Source id. Use visionbot, rtk, alexa, agents, or a new id like mower."),
        title: z.string().describe("Short reading, shown as the row title."),
        body: z.string().optional().describe("One or two sentences of detail."),
        level: z.enum(["info", "warn", "alert"]).optional(),
        name: z.string().optional().describe("Display name when the source is new."),
        kind: z.enum(["camera", "gnss", "voice", "agent", "external", "bot", "webhook"]).optional(),
        payload: z.record(z.unknown()).optional().describe("Structured fields such as lat, lon, or fps."),
      },
    },
    async (input) => {
      if (remote) return text(await remote.publish(input));
      const result = await publishSignal(input);
      return text({ ok: true, created: result.created, signal: result.signal });
    },
  );

  return mcp;
}

export async function startMcp() {
  const url = dashboardUrl();
  let remote;
  if (await healthUp(url)) {
    remote = {
      board: () => remoteBoard(url),
      publish: (input) => remotePublish(url, input),
    };
    console.error(`signal board mcp attached to ${url}`);
  } else {
    try {
      const running = await startServer();
      console.error(`signal board listening on http://127.0.0.1:${running.port}`);
    } catch (error) {
      if (error?.code !== "EADDRINUSE" || !(await healthUp(url))) throw error;
      remote = {
        board: () => remoteBoard(url),
        publish: (input) => remotePublish(url, input),
      };
      console.error(`signal board mcp attached to ${url}`);
    }
  }
  const mcp = createMcpServer({ remote });
  const transport = new StdioServerTransport();
  await mcp.connect(transport);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  startMcp().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
