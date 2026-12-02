import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb } from "./db.js";
import { attachMotors } from "./motor-bridge.js";
import { motorList } from "./motor-protocol.js";
import { startPollers } from "./pollers.js";
import { board, ensureCatalog, publishSignal } from "./store.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = path.join(root, "public");
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "content-type": type,
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function readBody(req, limit = 32_768) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Body is too large."), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function bearer(req) {
  const header = String(req.headers.authorization || "");
  return header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : "";
}

function authorized(req) {
  const expected = process.env.INGEST_TOKEN || "";
  const provided = bearer(req);
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function serveStatic(res, pathname) {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  let file = path.resolve(publicDir, rel);
  if (file !== publicDir && !file.startsWith(publicDir + path.sep)) {
    send(res, 404, { error: "Not found." });
    return;
  }
  let info;
  try {
    info = await stat(file);
  } catch {
    if (!path.extname(file)) {
      const html = `${file}.html`;
      if (html.startsWith(`${publicDir}${path.sep}`)) {
        try {
          info = await stat(html);
          if (info.isFile()) file = html;
        } catch {
          info = undefined;
        }
      }
    }
  }
  if (!info || !info.isFile()) {
    send(res, 404, { error: "Not found." });
    return;
  }
  const type = TYPES[path.extname(file)] || "application/octet-stream";
  res.writeHead(200, {
    "content-type": type,
    "content-length": info.size,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  createReadStream(file).pipe(res);
}

export async function handleRequest(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/board") {
      send(res, 200, await board());
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/ingest") {
      if (!process.env.INGEST_TOKEN) {
        send(res, 503, { error: "Ingest is off until INGEST_TOKEN is set." });
        return;
      }
      if (!authorized(req)) {
        send(res, 401, { error: "Unauthorized." });
        return;
      }
      const raw = await readBody(req);
      let body;
      try {
        body = JSON.parse(raw || "");
      } catch {
        send(res, 400, { error: "Expected JSON." });
        return;
      }
      const result = await publishSignal(body);
      send(res, result.created ? 201 : 200, { ok: true, signal: result.signal });
      return;
    }
    if (req.method === "GET") {
      if (url.pathname.startsWith("/api/")) {
        send(res, 404, { error: "Not found." });
        return;
      }
      let pathname = url.pathname;
      try {
        pathname = decodeURIComponent(url.pathname);
      } catch {
        send(res, 400, { error: "Bad path." });
        return;
      }
      await serveStatic(res, pathname);
      return;
    }
    send(res, 405, { error: "Method not allowed." });
  } catch (error) {
    const status = Number(error?.status) || 500;
    if (status >= 500) console.error(error);
    send(res, status, { error: status >= 500 ? "Something went wrong." : error.message });
  }
}

function motorCount() {
  const raw = process.env.MOTOR_COUNT;
  if (raw === undefined || raw === "") return 3;
  const count = Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 8) {
    throw new Error("MOTOR_COUNT must be a whole number from 1 to 8");
  }
  return count;
}

export async function startServer({ port, host, mqttUrl, motors, reconnectPeriod } = {}) {
  await ensureCatalog();
  const pollers = startPollers();
  const server = http.createServer((req, res) => {
    handleRequest(req, res);
  });
  const bridge = attachMotors(server, {
    mqttUrl: mqttUrl || "",
    motors: motors ?? motorList(motorCount()),
    username: process.env.MQTT_USERNAME?.trim() || "",
    password: process.env.MQTT_PASSWORD ?? "",
    reconnectPeriod,
  });
  const chosenPort = Number(port ?? process.env.PORT ?? 4173);
  const chosenHost = host || process.env.HOST || "0.0.0.0";
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(chosenPort, chosenHost, resolve);
  });
  const address = server.address();
  return {
    server,
    port: typeof address === "object" && address ? address.port : chosenPort,
    host: chosenHost,
    stop: async () => {
      pollers.stop();
      await bridge.close();
      await new Promise((resolve) => server.close(resolve));
      await closeDb();
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mqttHost = process.env.MQTT_HOST?.trim() || "209.133.208.58";
  const mqttPort = Number(process.env.MQTT_PORT?.trim() || "1883");
  if (!Number.isInteger(mqttPort) || mqttPort < 1 || mqttPort > 65535) {
    console.error("MQTT_PORT must be a TCP port");
    process.exit(1);
  }
  startServer({ mqttUrl: `mqtt://${mqttHost}:${mqttPort}` })
    .then(({ port, host }) => {
      console.error(`signal board listening on http://${host}:${port}`);
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
