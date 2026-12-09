import dgram from "node:dgram";
import { encodeGnssPacket } from "../src/gnss.js";
import { SAMPLE_FIXES } from "../src/gnss-sample.js";

function destination(value) {
  const text = String(value || "127.0.0.1:8085").trim();
  const colon = text.lastIndexOf(":");
  if (colon <= 0) throw new Error("Usage: node scripts/send-gnss-sample.mjs [host:port]");
  const host = text.slice(0, colon);
  const port = Number(text.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Usage: node scripts/send-gnss-sample.mjs [host:port]");
  }
  return { host, port };
}

function send(socket, packet, port, host) {
  return new Promise((resolve, reject) => {
    socket.send(packet, port, host, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function describe(fix) {
  const cog = Number.isFinite(fix.cog) ? fix.cog.toFixed(2) : "nan";
  return `lat=${fix.lat.toFixed(8)} lon=${fix.lon.toFixed(8)} alt=${Number(fix.alt).toFixed(3)} q=${fix.qualityCode} sv=${fix.satellites} hdop=${Number(fix.hdop).toFixed(2)} cogt=${cog} sog_kmh=${Number(fix.speedKmh).toFixed(2)}`;
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let targetText = "127.0.0.1:8085";
let interval = Number(process.env.GNSS_SAMPLE_INTERVAL_MS ?? 1600);
for (const arg of process.argv.slice(2)) {
  if (arg.startsWith("--interval=")) interval = Number(arg.slice("--interval=".length));
  else targetText = arg;
}
if (!Number.isFinite(interval) || interval < 0) {
  console.error("GNSS_SAMPLE_INTERVAL_MS must be a number of milliseconds");
  process.exit(1);
}

let target;
try {
  target = destination(targetText);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const socket = dgram.createSocket("udp4");
try {
  for (let i = 0; i < SAMPLE_FIXES.length; i += 1) {
    if (i > 0 && interval > 0) await delay(interval);
    const packet = encodeGnssPacket(SAMPLE_FIXES[i]);
    await send(socket, packet, target.port, target.host);
    console.log(`sent ${i + 1}/${SAMPLE_FIXES.length} binary ${packet.length} bytes to ${target.host}:${target.port} ${describe(SAMPLE_FIXES[i])}`);
  }
} finally {
  socket.close();
}
