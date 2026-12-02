import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import mqtt from "mqtt";
import { WebSocket, WebSocketServer } from "ws";
import { formatCommand, motorList, parseEncoder } from "./protocol.js";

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

function envCount(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 8) {
    throw new Error(`${name} must be a whole number from 1 to 8`);
  }
  return count;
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
  const motors = options.motors ?? motorList(3);
  if (!motors) throw new Error("Motor count must be a whole number from 1 to 8");
  const byId = new Map(motors.map((motor) => [motor.id, motor]));
  const byFeedback = new Map(motors.map((motor) => [motor.feedbackTopic, motor]));

  let mqttOpen = false;
  const lastEncoders = new Map();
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

  function statusMessage() {
    return {
      type: "status",
      mqtt: mqttOpen,
      motors: motors.map((motor) => ({
        ...motor,
        encoder: lastEncoders.get(motor.id) ?? null,
      })),
    };
  }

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
    const topics = motors.map((motor) => motor.feedbackTopic);
    mqttClient.subscribe(topics, { qos: 0 }, (error) => {
      if (error) {
        console.error("Could not subscribe to the encoder topics");
        return;
      }
      mqttOpen = true;
      broadcast(statusMessage());
    });
  });

  mqttClient.on("offline", () => {
    mqttOpen = false;
    broadcast(statusMessage());
  });

  mqttClient.on("error", (error) => {
    console.error(`MQTT: ${error.message}`);
  });

  mqttClient.on("message", (topic, payload) => {
    const motor = byFeedback.get(topic);
    if (!motor) return;
    const encoder = parseEncoder(payload);
    if (!encoder) return;
    lastEncoders.set(motor.id, encoder);
    broadcast({ type: "encoder", motor: motor.id, raw: encoder.raw, position: encoder.position });
  });

  sockets.on("connection", (socket) => {
    send(socket, statusMessage());

    const recent = new Map();
    socket.on("message", (data) => {
      let message;
      try {
        message = JSON.parse(data.toString("utf8"));
      } catch {
        return;
      }
      if (!message || message.type !== "set") return;

      const motor = byId.get(message.motor);
      if (!motor) {
        send(socket, { type: "rejected", error: "Unknown motor." });
        return;
      }

      const now = Date.now();
      const stamps = (recent.get(motor.id) ?? []).filter((stamp) => now - stamp <= 1000);
      if (stamps.length >= 8) {
        send(socket, { type: "rejected", motor: motor.id, error: "Wait a moment before sending another position." });
        return;
      }
      stamps.push(now);
      recent.set(motor.id, stamps);

      const command = formatCommand(message.position);
      if (!command) {
        send(socket, { type: "rejected", motor: motor.id, error: "Position must be a number from -180 to 180." });
        return;
      }
      if (!mqttOpen) {
        send(socket, { type: "rejected", motor: motor.id, error: "The motor broker is not connected." });
        return;
      }

      mqttClient.publish(motor.commandTopic, command.payload, { qos: 0 }, (error) => {
        if (error) {
          send(socket, { type: "rejected", motor: motor.id, error: "The position could not be sent." });
          return;
        }
        send(socket, {
          type: "accepted",
          motor: motor.id,
          position: command.position,
          payload: command.payload,
        });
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
  const motors = motorList(envCount("MOTOR_COUNT", 3));
  startServer({
    host: process.env.HOST?.trim() || "127.0.0.1",
    port: envPort("PORT", 3000),
    mqttUrl: `mqtt://${mqttHost}:${mqttPort}`,
    motors,
    username: process.env.MQTT_USERNAME?.trim() || "",
    password: process.env.MQTT_PASSWORD ?? "",
  })
    .then((server) => {
      console.log(`Motor sliders at http://${process.env.HOST?.trim() || "127.0.0.1"}:${server.port}`);
    })
    .catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
