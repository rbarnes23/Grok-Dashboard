import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import mqtt from "mqtt";
import { WebSocket, WebSocketServer } from "ws";
import { formatCommand, parseEncoder } from "./protocol.js";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "../public");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

function envPort(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`${name} must be a TCP port`);
  }
  return port;
}

function envTopic(name, fallback) {
  const topic = (process.env[name] ?? fallback).trim();
  if (!topic || topic.includes("#") || topic.includes("+") || topic.includes("\0")) {
    throw new Error(`${name} must be one MQTT topic, without wildcards`);
  }
  return topic;
}

function publicFile(urlPath) {
  const pathname = urlPath.split("?")[0];
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (!relative || relative.includes("\0")) return null;
  const root = normalize(PUBLIC_DIR);
  const full = normalize(join(root, relative));
  if (full !== root && !full.startsWith(root + sep)) return null;
  if (!MIME[extname(full)]) return null;
  return full;
}

export async function startServer(options = {}) {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 3000;
  const mqttUrl = options.mqttUrl ?? "mqtt://209.133.208.58:1883";
  const commandTopic = options.commandTopic ?? "/ROBOT/S/1";
  const feedbackTopic = options.feedbackTopic ?? "/ROBOT/MS/1";

  let mqttOpen = false;
  let lastEncoder = null;
  const httpServer = createServer(async (request, response) => {
    const pathname = (request.url ?? "/").split("?")[0];
    if (pathname === "/favicon.ico") {
      response.writeHead(204);
      response.end();
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" });
      response.end();
      return;
    }
    const file = publicFile(request.url ?? "/");
    if (!file) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }
    try {
      const body = await readFile(file);
      response.writeHead(200, {
        "Content-Type": MIME[extname(file)],
        "Cache-Control": "no-cache",
      });
      response.end(request.method === "HEAD" ? undefined : body);
    } catch {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
    }
  });

  const sockets = new WebSocketServer({ server: httpServer, path: "/ws", maxPayload: 1024 });

  function send(socket, message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function broadcast(message) {
    const body = JSON.stringify(message);
    for (const socket of sockets.clients) {
      if (socket.readyState === WebSocket.OPEN) socket.send(body);
    }
  }

  const mqttClient = mqtt.connect(mqttUrl, {
    reconnectPeriod: options.reconnectPeriod ?? 2000,
    connectTimeout: 8000,
    clientId: `grok-dashboard-${Math.random().toString(16).slice(2, 10)}`,
    username: options.username || undefined,
    password: options.password || undefined,
  });

  mqttClient.on("connect", () => {
    mqttClient.subscribe(feedbackTopic, { qos: 0 }, (error) => {
      if (error) {
        console.error(`Could not subscribe to ${feedbackTopic}`);
        return;
      }
      mqttOpen = true;
      broadcast({ type: "status", mqtt: true, commandTopic, feedbackTopic, encoder: lastEncoder });
    });
  });

  mqttClient.on("offline", () => {
    mqttOpen = false;
    broadcast({ type: "status", mqtt: false, commandTopic, feedbackTopic, encoder: lastEncoder });
  });

  mqttClient.on("error", (error) => {
    console.error(`MQTT: ${error.message}`);
  });

  mqttClient.on("message", (topic, payload) => {
    if (topic !== feedbackTopic) return;
    const encoder = parseEncoder(payload);
    if (!encoder) return;
    lastEncoder = encoder;
    broadcast({ type: "encoder", raw: encoder.raw, position: encoder.position });
  });

  sockets.on("connection", (socket) => {
    send(socket, {
      type: "status",
      mqtt: mqttOpen,
      commandTopic,
      feedbackTopic,
      encoder: lastEncoder,
    });

    const recent = [];
    socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      if (!message || message.type !== "set") return;

      const now = Date.now();
      while (recent.length > 0 && now - recent[0] > 1000) recent.shift();
      if (recent.length >= 8) {
        send(socket, { type: "rejected", error: "Wait a moment before sending another position." });
        return;
      }
      recent.push(now);

      const command = formatCommand(message.position);
      if (!command) {
        send(socket, { type: "rejected", error: "Position must be a number from -180 to 180." });
        return;
      }
      if (!mqttOpen) {
        send(socket, { type: "rejected", error: "The motor broker is not connected." });
        return;
      }

      mqttClient.publish(commandTopic, command.payload, { qos: 0 }, (error) => {
        if (error) {
          send(socket, { type: "rejected", error: "The position could not be sent." });
          return;
        }
        send(socket, { type: "accepted", position: command.position, payload: command.payload });
      });
    });
  });

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(port, host, resolve);
  });

  const address = httpServer.address();
  return {
    port: typeof address === "object" && address ? address.port : port,
    close: async () => {
      await new Promise((resolve) => sockets.close(resolve));
      await new Promise((resolve) => httpServer.close(resolve));
      await new Promise((resolve) => mqttClient.end(true, {}, resolve));
    },
  };
}

function main() {
  const mqttHost = process.env.MQTT_HOST?.trim() || "209.133.208.58";
  const mqttPort = envPort("MQTT_PORT", 1883);
  startServer({
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: envPort("PORT", 3000),
    mqttUrl: `mqtt://${mqttHost}:${mqttPort}`,
    commandTopic: envTopic("MQTT_COMMAND_TOPIC", "/ROBOT/S/1"),
    feedbackTopic: envTopic("MQTT_FEEDBACK_TOPIC", "/ROBOT/MS/1"),
    username: process.env.MQTT_USERNAME?.trim() || "",
    password: process.env.MQTT_PASSWORD ?? "",
  })
    .then((server) => {
      console.log(`Motor slider at http://${process.env.HOST?.trim() || "127.0.0.1"}:${server.port}`);
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
