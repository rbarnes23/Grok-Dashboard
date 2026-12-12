import { publishSignal, recentSignals } from "./store.js";

const EULER_SOURCE = "euler";
const EULER_TITLE = "Attitude";

// Little-endian layout shared with the Python listener: <4sBBBBBBHddddddddd
export const BNO_PACKET_SIZE = 84;
export const BNO_VERSION = 1;
const BNO_MAGIC = Buffer.from("BNO0");

function finiteDouble(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clampByte(value, max, label) {
  const n = Math.round(Number(value));
  if (!Number.isInteger(n) || n < 0 || n > max) {
    throw new Error(`${label} must be an integer from 0 to ${max}`);
  }
  return n;
}

function encodeDouble(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : Number.NaN;
}

export function encodeBnoPacket(fields) {
  const buf = Buffer.alloc(BNO_PACKET_SIZE);
  buf.write("BNO0", 0, 4, "ascii");
  buf.writeUInt8(clampByte(fields.version ?? BNO_VERSION, 255, "version"), 4);
  buf.writeUInt8(clampByte(fields.calSys ?? fields.cal_sys ?? 0, 255, "cal_sys"), 5);
  buf.writeUInt8(clampByte(fields.calGyro ?? fields.cal_gyro ?? 0, 255, "cal_gyro"), 6);
  buf.writeUInt8(clampByte(fields.calAccel ?? fields.cal_accel ?? 0, 255, "cal_accel"), 7);
  buf.writeUInt8(clampByte(fields.calMag ?? fields.cal_mag ?? 0, 255, "cal_mag"), 8);
  buf.writeUInt8(clampByte(fields.flags ?? 0, 255, "flags"), 9);
  buf.writeUInt16LE(clampByte(fields.reserved ?? 0, 65535, "reserved"), 10);
  const doubles = [
    fields.heading,
    fields.quatW ?? fields.quat_w,
    fields.quatX ?? fields.quat_x,
    fields.quatY ?? fields.quat_y,
    fields.quatZ ?? fields.quat_z,
    fields.roll,
    fields.pitch,
    fields.timestamp,
    fields.extra,
  ];
  doubles.forEach((value, index) => {
    buf.writeDoubleLE(encodeDouble(value), 12 + index * 8);
  });
  return buf;
}

export function parseBnoPacket(buffer, host = "") {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (bytes.length < BNO_PACKET_SIZE) return null;
  if (!bytes.subarray(0, 4).equals(BNO_MAGIC)) return null;
  const version = bytes.readUInt8(4);
  if (version !== BNO_VERSION) return null;
  const doubles = [];
  for (let index = 0; index < 9; index += 1) doubles.push(bytes.readDoubleLE(12 + index * 8));
  const [heading, quatW, quatX, quatY, quatZ, roll, pitch, timestamp] = doubles;
  return {
    host: String(host || "").slice(0, 80),
    version,
    calSys: bytes.readUInt8(5),
    calGyro: bytes.readUInt8(6),
    calAccel: bytes.readUInt8(7),
    calMag: bytes.readUInt8(8),
    flags: bytes.readUInt8(9),
    reserved: bytes.readUInt16LE(10),
    heading: finiteDouble(heading),
    quatW: finiteDouble(quatW),
    quatX: finiteDouble(quatX),
    quatY: finiteDouble(quatY),
    quatZ: finiteDouble(quatZ),
    roll: finiteDouble(roll),
    pitch: finiteDouble(pitch),
    timestamp: finiteDouble(timestamp),
  };
}

function signed(value, digits) {
  if (value == null) return "None";
  const text = Number(value).toFixed(digits);
  return Number(value) >= 0 ? `+${text}` : text;
}

function angleText(label, value, held, digits) {
  return `${label}=${signed(value, digits)}${value == null ? "" : "°"}${held ? " held" : ""}`;
}

export function formatBnoBody(reading) {
  const quat = [reading.quatW, reading.quatX, reading.quatY, reading.quatZ].map((value) => signed(value, 3)).join(", ");
  const cal = `${reading.calSys}${reading.calGyro}${reading.calAccel}${reading.calMag}`;
  return [
    angleText("H", reading.heading, reading.headingHeld, 2),
    `Q=(${quat})`,
    angleText("R", reading.roll, reading.rollHeld, 1),
    angleText("P", reading.pitch, reading.pitchHeld, 1),
    `cal=${cal}`,
  ].join("  ");
}

function finiteFrom(payload, keys) {
  for (const key of keys) {
    const raw = payload?.[key];
    if (raw == null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

async function lastAttitude() {
  const rows = await recentSignals({ source: EULER_SOURCE, title: EULER_TITLE, limit: 1 });
  return rows[0]?.payload || null;
}

function holdAngle(value, previous, keys) {
  if (value != null) return { value, held: false };
  const previousValue = finiteFrom(previous, keys);
  if (previousValue == null) return { value: null, held: false };
  return { value: previousValue, held: true };
}

async function writeBnoReading(packet) {
  const previous = await lastAttitude();
  const heading = holdAngle(packet.heading, previous, ["heading", "yaw"]);
  const roll = holdAngle(packet.roll, previous, ["roll"]);
  const pitch = holdAngle(packet.pitch, previous, ["pitch"]);
  const reading = {
    ...packet,
    heading: heading.value,
    headingHeld: heading.held,
    roll: roll.value,
    rollHeld: roll.held,
    pitch: pitch.value,
    pitchHeld: pitch.held,
  };
  return publishSignal({
    source: EULER_SOURCE,
    title: EULER_TITLE,
    body: formatBnoBody(reading),
    level: "info",
    payload: {
      heading: reading.heading,
      yaw: reading.heading,
      headingHeld: reading.headingHeld,
      roll: reading.roll,
      rollHeld: reading.rollHeld,
      pitch: reading.pitch,
      pitchHeld: reading.pitchHeld,
      quatW: reading.quatW,
      quatX: reading.quatX,
      quatY: reading.quatY,
      quatZ: reading.quatZ,
      calSys: reading.calSys,
      calGyro: reading.calGyro,
      calAccel: reading.calAccel,
      calMag: reading.calMag,
      flags: reading.flags,
      reserved: reading.reserved,
      timestamp: reading.timestamp,
      host: reading.host || null,
      version: reading.version,
    },
  });
}

let publishChain = Promise.resolve();

export function publishBnoReading(packet) {
  const run = publishChain.then(() => writeBnoReading(packet));
  publishChain = run.then(() => undefined, () => undefined);
  return run;
}

export async function ingestBnoDatagram(buffer, host = "") {
  const packet = parseBnoPacket(buffer, host);
  if (!packet) {
    const preview = Buffer.isBuffer(buffer) ? buffer.subarray(0, 32).toString("hex") : "";
    console.error(`bno udp ${host || "unknown"} unexpected ${preview}`);
    return [];
  }
  return [await publishBnoReading(packet)];
}
