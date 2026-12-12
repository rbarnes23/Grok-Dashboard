import { timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb } from "./db.js";
import { bnoUdpSettings, startBnoUdp } from "./bno055-udp.js";
import { ingestGnssText, parseGnssPacket, publishGnssReading } from "./gnss.js";
import { gnssUdpSettings, startGnssUdp } from "./gnss-udp.js";
import { attachMotors } from "./motor-bridge.js";
import { motorList } from "./motor-protocol.js";
import { startPollers } from "./pollers.js";
import { board, ensureCatalog, publishSignal } from "./store.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHUTDOWN_MS = 5000;

function within(ms, work) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    Promise.resolve()
      .then(work)
      .then(() => {
        clearTimeout(timer);
        resolve();
      }, (error) => {
        clearTimeout(timer);
        console.error(error instanceof Error ? error.message : error);
        resolve();
      });
  });
}
let activeRequests = 0;
let drainResolve = () => {};
let drain = Promise.resolve();

function beginRequest() {
  if (activeRequests === 0) {
    drain = new Promise((resolve) => {
      drainResolve = resolve;
    });
  }
  activeRequests += 1;
}

function endRequest() {
  activeRequests = Math.max(0, activeRequests - 1);
  if (activeRequests === 0) drainResolve();
}

export function trackResponse(res) {
  beginRequest();
  let settled = false;
  const done = () => {
    if (settled) return;
    settled = true;
    endRequest();
  };
  res.once("finish", done);
  res.once("close", done);
}

export function requestsSettled(timeoutMs) {
  if (activeRequests === 0) return Promise.resolve();
  return Promise.race([
    drain,
    new Promise((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}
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
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function bearer(req) {
  const header = String(req.headers.authorization || "");
  return header.slice(0, 7).toLowerCase() === "bearer " ? header.slice(7).trim() : "";
}

function mediaType(req) {
  return String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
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
  const stream = createReadStream(file);
  stream.pipe(res);
  await new Promise((resolve) => {
    const done = () => resolve();
    res.once("finish", done);
    res.once("close", done);
    stream.once("error", () => {
      res.destroy();
    });
  });
}

export async function handleRequest(req, res) {
  const url = new URL(req.url || "/", "http://127.0.0.1");
  try {
    if (req.method === "GET" && url.pathname === "/api/health") {
      send(res, 200, { ok: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/config") {
      const googleMapsKey = String(process.env.GOOGLE_MAPS_API_KEY || "");
      const provider = String(process.env.COG_MAP_PROVIDER || "").trim().toLowerCase();
      const useGoogle = provider === "google" && googleMapsKey !== "";
      send(res, 200, {
        mapProvider: useGoogle ? "google" : "osm",
        googleMapsKey: useGoogle ? googleMapsKey : "",
      });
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
      if (mediaType(req) === "application/octet-stream") {
        const from = String(req.headers["x-gnss-from"] || "").slice(0, 80);
        const reading = parseGnssPacket(raw, from);
        if (!reading) {
          send(res, 400, { error: "Expected an 84-byte GNSS packet." });
          return;
        }
        const result = await publishGnssReading(reading);
        send(res, result.created ? 201 : 200, { ok: true, count: 1, signal: result.signal });
        return;
      }
      if (mediaType(req) === "text/plain") {
        const results = await ingestGnssText(raw.toString("utf8"));
        if (results.length === 0) {
          send(res, 400, { error: "No GNSS lines." });
          return;
        }
        send(res, results.some((result) => result.created) ? 201 : 200, {
          ok: true,
          count: results.length,
          signals: results.map((result) => result.signal),
        });
        return;
      }
      let body;
      try {
        body = JSON.parse(raw.toString("utf8") || "");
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

async function shutDown({ pollers, bridge, udp, bno, server }) {
  await within(SHUTDOWN_MS, () => pollers.stop());
  const closed = new Promise((resolve) => server.close(resolve));
  await within(SHUTDOWN_MS, () => bridge.close());
  if (udp) await within(SHUTDOWN_MS, () => udp.stop());
  if (bno) await within(SHUTDOWN_MS, () => bno.stop());
  await within(SHUTDOWN_MS, () => requestsSettled(SHUTDOWN_MS));
  server.closeAllConnections?.();
  await within(SHUTDOWN_MS, () => closed);
  await closeDb();
}

export async function startServer({ port, host, mqttUrl, motors, reconnectPeriod, gnssUdp, bnoUdp, poll } = {}) {
  await ensureCatalog();
  const pollers = startPollers(poll ? { poll } : {});
  const server = http.createServer((req, res) => {
    trackResponse(res);
    Promise.resolve()
      .then(() => handleRequest(req, res))
      .catch((error) => {
        console.error(error);
        if (!res.headersSent) {
          send(res, 500, { error: "Something went wrong." });
        } else if (!res.writableEnded) {
          res.destroy();
        }
      });
  });
  const bridge = attachMotors(server, {
    mqttUrl: mqttUrl || "",
    motors: motors ?? motorList(motorCount()),
    username: process.env.MQTT_USERNAME?.trim() || "",
    password: process.env.MQTT_PASSWORD ?? "",
    reconnectPeriod,
  });
  const udpSettings = gnssUdpSettings({ gnssUdp });
  let udp = null;
  if (udpSettings) {
    udp = startGnssUdp(udpSettings);
    try {
      udp.bound = await udp.ready;
    } catch (error) {
      await shutDown({ pollers, bridge, udp, server });
      throw error;
    }
  }
  const bnoSettings = bnoUdpSettings({ bnoUdp });
  let bno = null;
  if (bnoSettings) {
    bno = startBnoUdp(bnoSettings);
    try {
      bno.bound = await bno.ready;
    } catch (error) {
      await shutDown({ pollers, bridge, udp, bno, server });
      throw error;
    }
  }
  const chosenPort = Number(port ?? process.env.PORT ?? 4173);
  const chosenHost = host || process.env.HOST || "0.0.0.0";
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(chosenPort, chosenHost, resolve);
    });
  } catch (error) {
    await shutDown({ pollers, bridge, udp, bno, server });
    throw error;
  }
  const address = server.address();
  return {
    server,
    port: typeof address === "object" && address ? address.port : chosenPort,
    host: chosenHost,
    gnssUdp: udp ? { host: udp.bound.address, port: udp.bound.port } : null,
    bnoUdp: bno ? { host: bno.bound.address, port: bno.bound.port } : null,
    stop: () => shutDown({ pollers, bridge, udp, bno, server }),
  };
}

// Closed until BNO_UDP_PORT is set. The packet has no token, so a default
// listener would let any reachable peer overwrite the attitude row.
function bnoListen() {
  const raw = process.env.BNO_UDP_PORT;
  if (raw === undefined || !String(raw).trim()) return false;
  const port = Number(String(raw).trim());
  const host = process.env.BNO_UDP_HOST?.trim() || "0.0.0.0";
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("BNO_UDP_PORT must be a UDP port from 1 to 65535");
    process.exit(1);
  }
  return { port, host };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mqttHost = process.env.MQTT_HOST?.trim() || "209.133.208.58";
  const mqttPort = Number(process.env.MQTT_PORT?.trim() || "1883");
  if (!Number.isInteger(mqttPort) || mqttPort < 1 || mqttPort > 65535) {
    console.error("MQTT_PORT must be a TCP port");
    process.exit(1);
  }
  startServer({ mqttUrl: `mqtt://${mqttHost}:${mqttPort}`, bnoUdp: bnoListen() })
    .then((running) => {
      console.error(`signal board listening on http://${running.host}:${running.port}`);
      if (running.gnssUdp) console.error(`gnss udp listening on ${running.gnssUdp.host}:${running.gnssUdp.port}`);
      if (running.bnoUdp) console.error(`bno udp listening on ${running.bnoUdp.host}:${running.bnoUdp.port}`);
      let stopping = false;
      const shutdown = (signal) => {
        if (stopping) return;
        stopping = true;
        console.error(`signal board stopping (${signal})`);
        running.stop()
          .then(() => process.exit(0))
          .catch((error) => {
            console.error(error);
            process.exit(1);
          });
      };
      process.on("SIGTERM", () => shutdown("SIGTERM"));
      process.on("SIGINT", () => shutdown("SIGINT"));
    })
    .catch((error) => {
      console.error(error);
      process.exit(1);
    });
}
