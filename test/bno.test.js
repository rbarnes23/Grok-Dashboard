import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { encodeBnoPacket, formatBnoBody, parseBnoPacket } from "../src/bno055.js";
import { bnoUdpSettings } from "../src/bno055-udp.js";
import { latestEuler } from "../public/euler.js";

const dir = await mkdtemp(path.join(tmpdir(), "signal-bno-"));
process.env.BOARD_DATA_DIR = dir;
process.env.INGEST_TOKEN = "test-token-value";
process.env.POLL = "0";
process.env.DATABASE_URL = "";
delete process.env.COG_UDP_PORT;
delete process.env.COG_UDP_HOST;
delete process.env.BNO_UDP_PORT;
delete process.env.BNO_UDP_HOST;

const { startServer } = await import("../src/server.js");
const running = await startServer({
  port: 0,
  host: "127.0.0.1",
  mqttUrl: "",
  bnoUdp: { port: 0, host: "127.0.0.1" },
});
const base = `http://127.0.0.1:${running.port}`;

test.after(async () => {
  await running.stop();
  await rm(dir, { recursive: true, force: true });
});

function near(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} is not near ${expected}`);
}

const sample = {
  calSys: 3,
  calGyro: 0,
  calAccel: 1,
  calMag: 3,
  flags: 2,
  reserved: 9,
  heading: 40,
  quatW: 0.7071067811865476,
  quatX: 0,
  quatY: 0,
  quatZ: 0.7071067811865476,
  roll: 12.5,
  pitch: -4,
  timestamp: 1734000000.5,
};

test("the packet matches the Python listener layout", () => {
  const encoded = encodeBnoPacket(sample);
  assert.equal(encoded.length, 84);
  const decoded = parseBnoPacket(encoded, "100.109.182.59:8086");
  assert.equal(decoded.version, 1);
  assert.equal(decoded.calSys, 3);
  assert.equal(decoded.calGyro, 0);
  assert.equal(decoded.calAccel, 1);
  assert.equal(decoded.calMag, 3);
  assert.equal(decoded.flags, 2);
  assert.equal(decoded.reserved, 9);
  near(decoded.heading, 40);
  near(decoded.quatW, sample.quatW);
  near(decoded.quatZ, sample.quatZ);
  near(decoded.roll, 12.5);
  near(decoded.pitch, -4);
  near(decoded.timestamp, 1734000000.5);
  assert.equal(decoded.host, "100.109.182.59:8086");
  assert.equal(
    formatBnoBody(decoded),
    "H=+40.00°  Q=(+0.707, +0.000, +0.000, +0.707)  R=+12.5°  P=-4.0°  cal=3013",
  );

  const pythonHex = execFileSync("python3", ["-c", `
import struct
fmt = "<4sBBBBBBHddddddddd"
assert struct.calcsize(fmt) == 84
packet = struct.pack(
    fmt, b"BNO0", 1, 3, 0, 1, 3, 2, 9,
    40.0, 0.7071067811865476, 0.0, 0.0, 0.7071067811865476, 12.5, -4.0, 1734000000.5, float("nan"),
)
print(packet.hex())
`], { encoding: "utf8" }).trim();
  const fromPython = parseBnoPacket(Buffer.from(pythonHex, "hex"));
  near(fromPython.heading, 40);
  near(fromPython.roll, 12.5);
  near(fromPython.pitch, -4);
  assert.equal(fromPython.calSys, 3);
  assert.equal(fromPython.reserved, 9);

  const unpacked = execFileSync("python3", ["-c", `
import struct, sys
fmt = "<4sBBBBBBHddddddddd"
data = bytes.fromhex(sys.argv[1])
(
    magic, version, cal_sys, cal_gyro, cal_accel, cal_mag, flags, reserved,
    heading, qw, qx, qy, qz, roll, pitch, timestamp, unused,
) = struct.unpack(fmt, data[:84])
assert magic == b"BNO0" and version == 1
print("|".join([
    str(cal_sys), str(cal_gyro), str(cal_accel), str(cal_mag), str(flags), str(reserved),
    f"{heading:.2f}", f"{qw:.3f}", f"{qx:.3f}", f"{qy:.3f}", f"{qz:.3f}",
    f"{roll:.1f}", f"{pitch:.1f}", f"{timestamp:.1f}",
]))
`, encoded.toString("hex")], { encoding: "utf8" }).trim();
  assert.equal(unpacked, "3|0|1|3|2|9|40.00|0.707|0.000|0.000|0.707|12.5|-4.0|1734000000.5");

  assert.equal(parseBnoPacket(Buffer.from("short")), null);
  const wrong = Buffer.alloc(84);
  wrong.write("GNSS");
  assert.equal(parseBnoPacket(wrong), null);
  const otherVersion = Buffer.from(encoded);
  otherVersion.writeUInt8(2, 4);
  assert.equal(parseBnoPacket(otherVersion), null);
  const nanHeading = encodeBnoPacket({ ...sample, heading: Number.NaN });
  assert.equal(parseBnoPacket(nanHeading).heading, null);

  assert.equal(bnoUdpSettings({ env: {} }), null);
  assert.deepEqual(bnoUdpSettings({ env: { BNO_UDP_PORT: "8086" } }), { port: 8086, host: "0.0.0.0" });
  assert.deepEqual(
    bnoUdpSettings({ env: { BNO_UDP_PORT: "8086", BNO_UDP_HOST: "100.99.241.64" } }),
    { port: 8086, host: "100.99.241.64" },
  );
  assert.throws(() => bnoUdpSettings({ env: { BNO_UDP_PORT: "nope" } }), /BNO_UDP_PORT/);
  assert.equal(bnoUdpSettings({ bnoUdp: false, env: { BNO_UDP_PORT: "8086" } }), null);
});

async function board() {
  const response = await fetch(`${base}/api/board`);
  assert.equal(response.status, 200);
  return response.json();
}

function sendUdp(packet) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.send(packet, running.bnoUdp.port, "127.0.0.1", (error) => {
      socket.close();
      if (error) reject(error);
      else resolve();
    });
  });
}

async function waitAttitude(predicate) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < 4000) {
    const snapshot = await board();
    const signal = snapshot.signals.find((row) => row.sourceId === "euler" && row.title === "Attitude");
    last = signal ? latestEuler([signal]) : null;
    if (signal && predicate(signal, last)) return { signal, reading: last, snapshot };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for a BNO055 packet: ${JSON.stringify(last)}`);
}

test("a BNO055 datagram turns the attitude page and a missing heading is held", async () => {
  assert.equal(running.bnoUdp.host, "127.0.0.1");
  const page = await fetch(`${base}/euler`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /euler-heading/);
  assert.match(html, /euler-quat/);
  assert.match(html, /Calibration/);
  const home = await fetch(`${base}/`);
  assert.match(await home.text(), /BNO055/);

  await sendUdp(encodeBnoPacket(sample));
  const first = await waitAttitude((signal, reading) => reading && Math.abs(reading.heading - 40) < 1e-9);
  assert.equal(first.reading.roll, 12.5);
  assert.equal(first.reading.pitch, -4);
  assert.equal(first.reading.yaw, 40);
  assert.equal(first.reading.headingHeld, false);
  near(first.reading.quatW, sample.quatW);
  near(first.reading.quatZ, sample.quatZ);
  assert.equal(first.reading.quatX, 0);
  assert.equal(first.reading.calSys, 3);
  assert.equal(first.reading.calGyro, 0);
  assert.equal(first.reading.calAccel, 1);
  assert.equal(first.reading.calMag, 3);
  assert.match(first.signal.payload.host, /^127\.0\.0\.1:\d+$/);
  assert.match(first.signal.body, /cal=3013/);
  assert.equal(first.snapshot.signals.some((signal) => signal.sourceId === "euler" && signal.sample), false);

  const stamped = first.signal.updatedAt;
  await sendUdp(Buffer.from("not a bno packet"));
  await sendUdp(Buffer.alloc(20));
  const wrongMagic = Buffer.alloc(84);
  wrongMagic.write("XXXX");
  await sendUdp(wrongMagic);
  const otherVersion = encodeBnoPacket(sample);
  otherVersion.writeUInt8(2, 4);
  await sendUdp(otherVersion);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const unchanged = (await board()).signals.find((signal) => signal.title === "Attitude");
  assert.equal(unchanged.updatedAt, stamped);

  await sendUdp(encodeBnoPacket({ ...sample, heading: Number.NaN, roll: 8, pitch: 1.5, quatW: 0.5 }));
  const held = await waitAttitude((signal, reading) => reading && reading.headingHeld && reading.roll === 8);
  assert.equal(held.reading.heading, 40);
  assert.equal(held.reading.yaw, 40);
  assert.equal(held.reading.pitch, 1.5);
  assert.equal(held.reading.rollHeld, false);
  assert.equal(held.reading.pitchHeld, false);
  near(held.reading.quatW, 0.5);
  assert.match(held.signal.body, /H=\+40\.00° held/);
  assert.match(held.signal.body, /R=\+8\.0°/);

  await sendUdp(encodeBnoPacket({ ...sample, roll: Number.NaN, pitch: Number.NaN, heading: 90 }));
  const axes = await waitAttitude((signal, reading) => reading && reading.heading === 90 && reading.rollHeld);
  assert.equal(axes.reading.roll, 8);
  assert.equal(axes.reading.pitch, 1.5);
  assert.equal(axes.reading.pitchHeld, true);
  assert.equal(axes.reading.headingHeld, false);
});
