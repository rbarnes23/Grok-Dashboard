import { publishSignal, recentSignals } from "./store.js";

const GNSS_SOURCE = "rtk";
const GNSS_TITLE = "GNSS";

const QUALITY = {
  0: "Invalid",
  1: "GPS",
  2: "DGPS",
  3: "PPS",
  4: "RTK fixed",
  5: "RTK float",
  6: "Estimated",
  7: "Manual",
  8: "Simulation",
};

export function qualityLabel(code) {
  if (code == null) return null;
  return Object.prototype.hasOwnProperty.call(QUALITY, code) ? QUALITY[code] : String(code);
}

// Degrees clockwise from true north. null stays null; 0 is a real heading.
export function normalizeCog(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^nan$/i.test(value.trim())) return null;
  const n = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(n)) return null;
  return ((n % 360) + 360) % 360;
}

function rawNumber(value) {
  if (value == null) return null;
  const text = String(value).trim();
  if (!text || /^nan$/i.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

function inRange(value, min, max) {
  const n = rawNumber(value);
  if (n == null || n < min || n > max) return null;
  return n;
}

function trimNumber(value, digits) {
  const text = Number(value).toFixed(digits);
  if (!text.includes(".")) return text;
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

export function parseGnssLine(line) {
  const text = String(line ?? "").trim();
  if (!text || text.startsWith("#") || text.length > 2000) return null;
  const parts = text.split(/\s+/);
  let host = "";
  let index = 0;
  if (!parts[0].includes("=")) {
    host = parts[0].slice(0, 80);
    index = 1;
  }
  const fields = {};
  for (const part of parts.slice(index)) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    fields[part.slice(0, eq).toLowerCase()] = part.slice(eq + 1);
  }
  const lat = inRange(fields.lat, -90, 90);
  const lon = inRange(fields.lon, -180, 180);
  if (lat == null || lon == null) return null;
  const satellites = inRange(fields.sv ?? fields.satellites, 0, 99);
  const qualityCode = inRange(fields.q ?? fields.quality, 0, 8);
  return {
    host,
    lat,
    lon,
    alt: inRange(fields.alt ?? fields.altitude, -500, 50000),
    qualityCode: qualityCode == null ? null : Math.round(qualityCode),
    satellites: satellites == null ? null : Math.round(satellites),
    hdop: inRange(fields.hdop, 0, 100),
    cog: normalizeCog(fields.cogt ?? fields.cog),
    speedKmh: inRange(fields.sog_kmh ?? fields.sog ?? fields.speedkmh, 0, 2000),
    ver: null,
    flags: null,
    station: null,
    reserved: null,
    sep: null,
    diffAge: null,
    utcSod: null,
  };
}

// Little-endian layout shared with the Python receiver: <4sBBBBHHddddddddd
export const GNSS_PACKET_SIZE = 84;
const GNSS_MAGIC = Buffer.from("GNSS");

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

export function encodeGnssPacket(fields) {
  const lat = Number(fields.lat);
  const lon = Number(fields.lon);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lon) || lon < -180 || lon > 180) {
    throw new Error("GNSS packet needs a latitude and longitude");
  }
  const buf = Buffer.alloc(GNSS_PACKET_SIZE);
  buf.write("GNSS", 0, 4, "ascii");
  buf.writeUInt8(clampByte(fields.ver ?? 1, 255, "ver"), 4);
  buf.writeUInt8(clampByte(fields.qualityCode ?? fields.quality ?? fields.q ?? 0, 255, "quality"), 5);
  buf.writeUInt8(clampByte(fields.satellites ?? fields.numSv ?? fields.sv ?? 0, 255, "num_sv"), 6);
  buf.writeUInt8(clampByte(fields.flags ?? 0, 255, "flags"), 7);
  buf.writeUInt16LE(clampByte(fields.station ?? 0, 65535, "station"), 8);
  buf.writeUInt16LE(clampByte(fields.reserved ?? 0, 65535, "reserved"), 10);
  const doubles = [
    lat,
    lon,
    encodeDouble(fields.alt),
    encodeDouble(fields.sep),
    encodeDouble(fields.hdop),
    encodeDouble(fields.diffAge ?? fields.diff_age),
    encodeDouble(fields.utcSod ?? fields.utc_sod),
    encodeDouble(fields.cogt ?? fields.cog),
    encodeDouble(fields.speedKmh ?? fields.sog_kmh),
  ];
  doubles.forEach((value, index) => {
    buf.writeDoubleLE(value, 12 + index * 8);
  });
  return buf;
}

export function parseGnssPacket(buffer, host = "") {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer ?? []);
  if (bytes.length < GNSS_PACKET_SIZE) return null;
  if (!bytes.subarray(0, 4).equals(GNSS_MAGIC)) return null;
  const ver = bytes.readUInt8(4);
  const qualityCode = bytes.readUInt8(5);
  const satellites = bytes.readUInt8(6);
  const flags = bytes.readUInt8(7);
  const station = bytes.readUInt16LE(8);
  const reserved = bytes.readUInt16LE(10);
  const doubles = [];
  for (let index = 0; index < 9; index += 1) doubles.push(bytes.readDoubleLE(12 + index * 8));
  const [lat, lon, alt, sep, hdop, diffAge, utcSod, cogt, sog] = doubles;
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) return null;
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) return null;
  return {
    host: String(host || "").slice(0, 80),
    lat,
    lon,
    alt: finiteDouble(alt),
    qualityCode,
    satellites,
    hdop: finiteDouble(hdop),
    cog: normalizeCog(cogt),
    speedKmh: finiteDouble(sog),
    ver,
    flags,
    station,
    reserved,
    sep: finiteDouble(sep),
    diffAge: finiteDouble(diffAge),
    utcSod: finiteDouble(utcSod),
  };
}

export function parseGnssText(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => parseGnssLine(line))
    .filter(Boolean);
}

function formatBody(reading, cog, held) {
  const parts = [`${reading.lat.toFixed(8)}, ${reading.lon.toFixed(8)}`];
  if (reading.alt != null) parts.push(`alt ${trimNumber(reading.alt, 3)} m`);
  if (reading.satellites != null) parts.push(`${reading.satellites} sats`);
  if (reading.hdop != null) parts.push(`HDOP ${trimNumber(reading.hdop, 2)}`);
  if (cog != null) parts.push(`COG ${trimNumber(cog, 1)}°${held ? " held" : ""}`);
  else parts.push("COG unavailable");
  if (reading.speedKmh != null) parts.push(`${trimNumber(reading.speedKmh, 2)} km/h`);
  return parts.join(" · ");
}

async function lastCog() {
  const rows = await recentSignals({ source: GNSS_SOURCE, limit: 10 });
  for (const row of rows) {
    const cog = normalizeCog(row.payload?.cog);
    if (cog != null) return cog;
  }
  return null;
}

async function writeGnssReading(reading) {
  let cog = reading.cog;
  let cogHeld = false;
  if (cog == null) {
    const previous = await lastCog();
    if (previous != null) {
      cog = previous;
      cogHeld = true;
    }
  }
  const label = qualityLabel(reading.qualityCode);
  return publishSignal({
    source: GNSS_SOURCE,
    title: GNSS_TITLE,
    body: formatBody(reading, cog, cogHeld),
    level: "info",
    payload: {
      lat: reading.lat,
      lon: reading.lon,
      altitude: reading.alt,
      quality: label,
      qualityCode: reading.qualityCode,
      satellites: reading.satellites,
      hdop: reading.hdop,
      cog,
      cogHeld,
      speedKmh: reading.speedKmh,
      host: reading.host || null,
      ver: reading.ver ?? null,
      flags: reading.flags ?? null,
      station: reading.station ?? null,
      reserved: reading.reserved ?? null,
      sep: reading.sep ?? null,
      diffAge: reading.diffAge ?? null,
      utcSod: reading.utcSod ?? null,
    },
  });
}

let publishChain = Promise.resolve();

export function publishGnssReading(reading) {
  const run = publishChain.then(() => writeGnssReading(reading));
  publishChain = run.then(() => undefined, () => undefined);
  return run;
}

export async function ingestGnssDatagram(buffer, host = "") {
  const packet = parseGnssPacket(buffer, host);
  if (packet) return [await publishGnssReading(packet)];
  const text = Buffer.isBuffer(buffer) ? buffer.toString("utf8") : String(buffer ?? "");
  const readings = parseGnssText(text);
  if (readings.length) {
    const results = [];
    for (const reading of readings) results.push(await publishGnssReading(reading));
    return results;
  }
  const preview = Buffer.isBuffer(buffer) ? buffer.subarray(0, 32).toString("hex") : "";
  console.error(`gnss udp ${host || "unknown"} unexpected ${preview}`);
  return [];
}

export async function ingestGnssText(text) {
  const readings = parseGnssText(text);
  const results = [];
  for (const reading of readings) {
    results.push(await publishGnssReading(reading));
  }
  return results;
}
