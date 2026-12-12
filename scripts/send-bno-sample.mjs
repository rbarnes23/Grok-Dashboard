import dgram from "node:dgram";
import { encodeBnoPacket } from "../src/bno055.js";

function destination(value) {
  const text = String(value || "127.0.0.1:8086").trim();
  const colon = text.lastIndexOf(":");
  if (colon <= 0) throw new Error("Usage: node scripts/send-bno-sample.mjs [host:port]");
  const host = text.slice(0, colon);
  const port = Number(text.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Usage: node scripts/send-bno-sample.mjs [host:port]");
  }
  return { host, port };
}

const sample = {
  calSys: 3,
  calGyro: 3,
  calAccel: 3,
  calMag: 3,
  heading: 40,
  quatW: 0.7071067811865476,
  quatX: 0,
  quatY: 0,
  quatZ: 0.7071067811865476,
  roll: 12.5,
  pitch: -4,
  timestamp: Date.now() / 1000,
};

let target;
try {
  target = destination(process.argv[2]);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}

const packet = encodeBnoPacket(sample);
const socket = dgram.createSocket("udp4");
await new Promise((resolve, reject) => {
  socket.send(packet, target.port, target.host, (error) => {
    socket.close();
    if (error) reject(error);
    else resolve();
  });
});
console.log(
  `sent ${packet.length} bytes to ${target.host}:${target.port} H=${sample.heading.toFixed(2)} R=${sample.roll.toFixed(1)} P=${sample.pitch.toFixed(1)}`,
);
