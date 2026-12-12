import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import dgram from "node:dgram";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { encodeGnssPacket, normalizeCog, parseGnssLine, parseGnssPacket, parseGnssText } from "../src/gnss.js";
import { gnssUdpSettings } from "../src/gnss-udp.js";
import { SAMPLE_FIXES } from "../src/gnss-sample.js";
import { cogReadout, latestCog, markerPresentation, utcText } from "../public/cog.js";
import { latestRtkFix } from "../public/map.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = await mkdtemp(path.join(tmpdir(), "signal-gnss-"));
process.env.BOARD_DATA_DIR = dir;
process.env.INGEST_TOKEN = "test-token-value";
process.env.POLL = "0";
process.env.DATABASE_URL = "";
delete process.env.COG_UDP_PORT;
delete process.env.COG_UDP_HOST;
delete process.env.BNO_UDP_PORT;
delete process.env.BNO_UDP_HOST;
delete process.env.GOOGLE_MAPS_API_KEY;
delete process.env.COG_MAP_PROVIDER;

const { startServer } = await import("../src/server.js");
const running = await startServer({
  port: 0,
  host: "127.0.0.1",
  gnssUdp: { port: 0, host: "127.0.0.1" },
});
const base = `http://127.0.0.1:${running.port}`;
const userLine = "100.109.182.59:8085 lat=28.25951433 lon=-82.28451367 alt=36.800 q=5 sv=12 hdop=0.59 cogt=nan sog_kmh=0.03";

test.after(async () => {
  await running.stop();
  await rm(dir, { recursive: true, force: true });
});

function near(actual, expected, epsilon = 1e-8) {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} vs ${expected}`);
}

test("the line parser reads a fix and treats cogt nan as no heading", () => {
  const reading = parseGnssLine(userLine);
  assert.equal(reading.host, "100.109.182.59:8085");
  near(reading.lat, 28.25951433);
  near(reading.lon, -82.28451367);
  near(reading.alt, 36.8);
  assert.equal(reading.qualityCode, 5);
  assert.equal(reading.satellites, 12);
  near(reading.hdop, 0.59);
  assert.equal(reading.cog, null);
  near(reading.speedKmh, 0.03);

  const heading = parseGnssLine("100.109.182.59:8085 lat=28.26 lon=-82.28 alt=37 q=4 sv=16 hdop=0.4 cogt=180.5 sog_kmh=9");
  near(heading.cog, 180.5);
  assert.equal(heading.qualityCode, 4);
  assert.equal(normalizeCog(360), 0);
  assert.equal(normalizeCog(-90), 270);
  assert.equal(normalizeCog(0), 0);
  assert.equal(normalizeCog("nan"), null);
  assert.equal(parseGnssLine("not a fix"), null);
  assert.equal(parseGnssLine("lat=91 lon=0"), null);

  const lines = parseGnssText(`${userLine}\nnoise\nlat=28.1 lon=-82.1 cogt=15 sog_kmh=1\n`);
  assert.equal(lines.length, 2);
  near(lines[1].cog, 15);
  assert.equal(lines[1].host, "");

  const encoded = encodeGnssPacket({
    ver: 1,
    qualityCode: 5,
    satellites: 12,
    flags: 3,
    station: 2101,
    reserved: 7,
    lat: 28.25951433,
    lon: -82.28451367,
    alt: 36.8,
    sep: -26.234,
    hdop: 0.59,
    diffAge: 1.25,
    utcSod: 54321.5,
    cog: Number.NaN,
    speedKmh: 0.03,
  });
  assert.equal(encoded.length, 84);
  assert.equal(encoded.toString("ascii", 0, 4), "GNSS");
  const decoded = parseGnssPacket(encoded, "100.109.182.59:44000");
  assert.equal(decoded.host, "100.109.182.59:44000");
  assert.equal(decoded.ver, 1);
  assert.equal(decoded.flags, 3);
  assert.equal(decoded.station, 2101);
  assert.equal(decoded.reserved, 7);
  assert.equal(decoded.cog, null);
  near(decoded.sep, -26.234);
  near(decoded.diffAge, 1.25);
  near(decoded.utcSod, 54321.5);
  assert.equal(utcText(decoded.utcSod), "15:05:21.5 UTC");
  assert.equal(utcText(59.96), "00:01:00 UTC");
  assert.equal(utcText(86399.96), "00:00:00 UTC");
  assert.equal(utcText(54326), "15:05:26 UTC");
  const borrowed = latestCog([
    { sample: false, sourceId: "rtk", payload: { lat: 1, lon: 2, quality: "fixed" } },
    { sample: false, sourceId: "rtk", payload: { lat: 3, lon: 4, cog: 45, cogHeld: false } },
  ]);
  assert.equal(borrowed.lat, 1);
  assert.equal(borrowed.cog, 45);
  assert.equal(borrowed.cogHeld, true);
  assert.equal(borrowed.cogReported, false);
  assert.equal(cogReadout(borrowed).cog, "45° held");
  assert.equal(cogReadout(borrowed).note, "Last heading.");
  assert.equal(/nan/i.test(cogReadout(borrowed).note), false);
  assert.equal(parseGnssPacket(Buffer.from("short")), null);
  const wrong = Buffer.alloc(84);
  wrong.write("XXXX");
  assert.equal(parseGnssPacket(wrong), null);

  const pythonHex = execFileSync("python3", ["-c", `
import struct
fmt = "<4sBBBBHHddddddddd"
packet = struct.pack(
    fmt, b"GNSS", 1, 5, 12, 3, 2101, 7,
    28.25951433, -82.28451367, 36.8, -26.234, 0.59, 1.25, 54321.5, float("nan"), 0.03,
)
print(packet.hex())
`], { encoding: "utf8" }).trim();
  const fromPython = parseGnssPacket(Buffer.from(pythonHex, "hex"), "100.109.182.59:8085");
  assert.equal(fromPython.qualityCode, 5);
  assert.equal(fromPython.satellites, 12);
  assert.equal(fromPython.flags, 3);
  assert.equal(fromPython.station, 2101);
  assert.equal(fromPython.cog, null);
  near(fromPython.lat, 28.25951433);
  near(fromPython.lon, -82.28451367);
  near(fromPython.speedKmh, 0.03);
  const unpacked = execFileSync("python3", ["-c", `
import struct, sys
fmt = "<4sBBBBHHddddddddd"
data = bytes.fromhex(sys.argv[1])
(
    magic, ver, quality, num_sv, flags, station, reserved,
    lat, lon, alt, sep, hdop, diff_age, utc_sod, cogt, sog_kmh,
) = struct.unpack(fmt, data[:84])
assert magic == b"GNSS" and struct.calcsize(fmt) == 84
cog = "nan" if cogt != cogt else f"{cogt:.2f}"
print("|".join([
    str(ver), str(quality), str(num_sv), str(flags), str(station), str(reserved),
    f"{lat:.8f}", f"{lon:.8f}", f"{alt:.3f}", f"{sep:.3f}", f"{hdop:.2f}",
    f"{diff_age:.2f}", f"{utc_sod:.1f}", cog, f"{sog_kmh:.2f}",
]))
`, encoded.toString("hex")], { encoding: "utf8" }).trim();
  assert.equal(
    unpacked,
    "1|5|12|3|2101|7|28.25951433|-82.28451367|36.800|-26.234|0.59|1.25|54321.5|nan|0.03",
  );

  assert.equal(gnssUdpSettings({ env: {} }), null);
  assert.deepEqual(gnssUdpSettings({ env: { COG_UDP_PORT: "8085" } }), { port: 8085, host: "0.0.0.0" });
  assert.deepEqual(
    gnssUdpSettings({ env: { COG_UDP_PORT: "8085", COG_UDP_HOST: "100.99.241.64" } }),
    { port: 8085, host: "100.99.241.64" },
  );
  assert.throws(() => gnssUdpSettings({ env: { COG_UDP_PORT: "nope" } }), /COG_UDP_PORT/);
  assert.deepEqual(
    gnssUdpSettings({ gnssUdp: { port: 0, host: "127.0.0.1" }, env: { COG_UDP_PORT: "8085" } }),
    { port: 0, host: "127.0.0.1" },
  );
});

async function board() {
  const response = await fetch(`${base}/api/board`);
  assert.equal(response.status, 200);
  return response.json();
}

async function waitCog(predicate) {
  const start = Date.now();
  let last = null;
  while (Date.now() - start < 4000) {
    const snapshot = await board();
    last = latestCog(snapshot.signals);
    if (last && predicate(last, snapshot)) return { reading: last, snapshot };
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for a GNSS fix: ${JSON.stringify(last)}`);
}

function sendUdp(text) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket("udp4");
    socket.send(Buffer.from(text), running.gnssUdp.port, "127.0.0.1", (error) => {
      socket.close();
      if (error) reject(error);
      else resolve();
    });
  });
}

async function postText(body, { token = "test-token-value" } = {}) {
  return fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "text/plain; charset=utf-8",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body,
  });
}

test("gnss lines move and rotate the course marker, including a nan heading", async () => {
  assert.equal(running.gnssUdp.host, "127.0.0.1");
  assert.equal(typeof running.gnssUdp.port, "number");

  const page = await fetch(`${base}/cog`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /id="cog-map"/);
  assert.match(html, /Fix quality/);
  assert.match(html, /Satellites/);
  assert.match(html, /HDOP/);
  assert.match(html, />COG</);
  assert.match(html, />Sep</);
  assert.match(html, /Diff age/);
  assert.match(html, />UTC</);
  assert.match(html, />Flags</);
  assert.match(html, />Station</);
  assert.match(html, />Ver</);
  assert.match(html, /cog-page\.js/);
  assert.equal(html.includes("test-token-value"), false);
  const home = await fetch(`${base}/`);
  assert.match(await home.text(), /href="\/cog"/);

  process.env.GOOGLE_MAPS_API_KEY = "browser-key";
  delete process.env.COG_MAP_PROVIDER;
  const config = await fetch(`${base}/api/config`);
  assert.deepEqual(await config.json(), { mapProvider: "osm", googleMapsKey: "" });
  process.env.COG_MAP_PROVIDER = "google";
  assert.deepEqual(await (await fetch(`${base}/api/config`)).json(), {
    mapProvider: "google",
    googleMapsKey: "browser-key",
  });
  delete process.env.GOOGLE_MAPS_API_KEY;
  delete process.env.COG_MAP_PROVIDER;
  assert.deepEqual(await (await fetch(`${base}/api/config`)).json(), { mapProvider: "osm", googleMapsKey: "" });
  assert.equal((await (await fetch(`${base}/cog`)).text()).includes("browser-key"), false);

  const denied = await postText(userLine, { token: "" });
  assert.equal(denied.status, 401);
  const empty = await postText("\n\n");
  assert.equal(empty.status, 400);

  const first = await postText(userLine);
  assert.equal(first.status, 201);
  const created = await first.json();
  assert.equal(created.count, 1);
  const dot = await waitCog((reading) => reading.cog == null && Math.abs(reading.lat - 28.25951433) < 1e-8);
  const dotMarker = markerPresentation(dot.reading);
  assert.equal(dotMarker.shape, "dot");
  assert.equal(dotMarker.rotation, null);
  const dotView = cogReadout(dot.reading);
  assert.equal(dotView.lat, "28.25951433");
  assert.equal(dotView.lon, "-82.28451367");
  assert.equal(dotView.alt, "36.8 m");
  assert.equal(dotView.quality, "RTK float (5)");
  assert.equal(dotView.satellites, "12");
  assert.equal(dotView.hdop, "0.59");
  assert.equal(dotView.cog, "—");
  assert.equal(dotView.speed, "0.03 km/h");
  assert.equal(dotView.sep, "—");
  assert.equal(dotView.station, "—");
  assert.match(dotView.note, /nan/);
  assert.equal(dotView.host, "100.109.182.59:8085");
  const mapped = latestRtkFix(dot.snapshot.signals);
  near(mapped.lat, 28.25951433);
  near(mapped.lon, -82.28451367);
  assert.equal(mapped.quality, "RTK float");
  assert.equal(dot.snapshot.signals.some((signal) => signal.sourceId === "rtk" && signal.sample), false);

  const headed = await postText(
    "100.109.182.59:8085 lat=28.25920000 lon=-82.28520000 alt=35.4 q=5 sv=14 hdop=0.52 cogt=45 sog_kmh=5.4",
  );
  assert.equal(headed.status, 200);
  const arrow = await waitCog((reading) => !reading.cogHeld && Math.abs(reading.cog - 45) < 1e-8);
  const arrowMarker = markerPresentation(arrow.reading);
  assert.equal(arrowMarker.shape, "arrow");
  assert.equal(arrowMarker.rotation, 45);
  assert.equal(arrowMarker.held, false);
  near(arrowMarker.lat, 28.2592);

  const heldResponse = await postText(
    "100.109.182.59:8085 lat=28.25951433 lon=-82.28451367 alt=36.8 q=5 sv=12 hdop=0.59 cogt=nan sog_kmh=0.03",
  );
  assert.equal(heldResponse.status, 200);
  const held = await waitCog((reading) => reading.cogHeld && Math.abs(reading.lat - 28.25951433) < 1e-8);
  const heldMarker = markerPresentation(held.reading);
  assert.equal(heldMarker.shape, "arrow");
  assert.equal(heldMarker.rotation, 45);
  assert.equal(heldMarker.held, true);
  assert.notEqual(heldMarker.lat, arrowMarker.lat);
  assert.equal(cogReadout(held.reading).cog, "45° held");
  assert.match(cogReadout(held.reading).note, /last heading/);

  const stamped = (await board()).signals.find((signal) => signal.title === "GNSS");
  await sendUdp(Buffer.from("not a gnss packet"));
  await sendUdp(Buffer.alloc(20));
  const wrongMagic = Buffer.alloc(84);
  wrongMagic.write("XXXX");
  await sendUdp(wrongMagic);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const unchanged = (await board()).signals.find((signal) => signal.title === "GNSS");
  assert.equal(unchanged.updatedAt, stamped.updatedAt);

  await sendUdp(encodeGnssPacket({
    ver: 1,
    qualityCode: 5,
    satellites: 11,
    flags: 1,
    station: 42,
    lat: 28.261,
    lon: -82.281,
    alt: 20,
    sep: -26.2,
    hdop: 0.7,
    diffAge: 1.5,
    utcSod: 54321.5,
    cog: 10,
    speedKmh: 2,
  }));
  await sendUdp(encodeGnssPacket({
    ver: 2,
    qualityCode: 5,
    satellites: 11,
    flags: 4,
    station: 77,
    reserved: 9,
    lat: 28.262,
    lon: -82.282,
    alt: 21,
    sep: -26.5,
    hdop: 0.66,
    diffAge: 2.25,
    utcSod: 54321.5,
    cog: Number.NaN,
    speedKmh: 0.1,
  }));
  const udpHeld = await waitCog((reading) => reading.cogHeld && Math.abs(reading.lat - 28.262) < 1e-8);
  const udpHeldMarker = markerPresentation(udpHeld.reading);
  assert.equal(udpHeldMarker.shape, "arrow");
  assert.equal(udpHeldMarker.rotation, 10);
  assert.equal(udpHeldMarker.held, true);
  assert.match(udpHeld.reading.host, /^127\.0\.0\.1:\d+$/);
  const udpView = cogReadout(udpHeld.reading);
  assert.equal(udpView.sep, "-26.5 m");
  assert.equal(udpView.diffAge, "2.25 s");
  assert.equal(udpView.utc, "15:05:21.5 UTC");
  assert.equal(udpView.ver, "2");
  assert.equal(udpView.flags, "4");
  assert.equal(udpView.station, "77");
  assert.equal(udpView.reserved, "9");
  assert.equal(udpView.cog, "10° held");

  await sendUdp(encodeGnssPacket({
    ver: 1,
    qualityCode: 4,
    satellites: 18,
    flags: 1,
    station: 77,
    lat: 28.263,
    lon: -82.28,
    alt: 22,
    sep: -26.5,
    hdop: 0.4,
    diffAge: 1,
    utcSod: 54330,
    cog: 200,
    speedKmh: 7.5,
  }));
  const turned = await waitCog((reading) => !reading.cogHeld && Math.abs(reading.cog - 200) < 1e-8);
  const turnedMarker = markerPresentation(turned.reading);
  assert.equal(turnedMarker.shape, "arrow");
  assert.equal(turnedMarker.rotation, 200);
  assert.equal(cogReadout(turned.reading).quality, "RTK fixed (4)");
  assert.notEqual(turnedMarker.lat, udpHeldMarker.lat);
  assert.notEqual(turnedMarker.lon, udpHeldMarker.lon);
  assert.notEqual(turnedMarker.rotation, udpHeldMarker.rotation);

  await sendUdp("100.109.182.59:8085 lat=28.27000000 lon=-82.27000000 alt=23 q=5 sv=10 hdop=0.8 cogt=80 sog_kmh=3\n");
  const textUdp = await waitCog((reading) => Math.abs(reading.cog - 80) < 1e-8 && Math.abs(reading.lat - 28.27) < 1e-8);
  assert.equal(textUdp.reading.sep, null);
  assert.equal(markerPresentation(textUdp.reading).rotation, 80);

  const json = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-token-value",
    },
    body: JSON.stringify({
      source: "rtk",
      title: "Fix fixed",
      body: "posted beside the GNSS stream",
      payload: { lat: 28.2, lon: -82.4, quality: "fixed", satellites: 12, ntrip: "streaming" },
    }),
  });
  assert.equal(json.status, 201);
  const posted = await json.json();
  assert.equal(posted.signal.sourceId, "rtk");
  assert.equal(posted.signal.payload.ntrip, "streaming");

  const scriptText = await readFile(path.join(root, "scripts/send-gnss-sample.mjs"), "utf8");
  assert.match(scriptText, /encodeGnssPacket/);
  assert.equal(SAMPLE_FIXES[0].cog, 30);
  assert.equal(Number.isNaN(SAMPLE_FIXES[1].cog), true);
  assert.equal(SAMPLE_FIXES[2].cog, 150);
  const sample = spawn(process.execPath, ["scripts/send-gnss-sample.mjs", `127.0.0.1:${running.gnssUdp.port}`], {
    cwd: root,
    env: { ...process.env, GNSS_SAMPLE_INTERVAL_MS: "0" },
  });
  const sampleCode = await new Promise((resolve, reject) => {
    sample.once("error", reject);
    sample.once("close", resolve);
  });
  assert.equal(sampleCode, 0);
  const sampled = await waitCog((reading) => !reading.cogHeld && Math.abs(reading.cog - 150) < 1e-8);
  const sampledMarker = markerPresentation(sampled.reading);
  assert.equal(sampledMarker.shape, "arrow");
  assert.equal(sampledMarker.rotation, 150);
  near(sampledMarker.lat, SAMPLE_FIXES[2].lat);
  near(sampledMarker.lon, SAMPLE_FIXES[2].lon);
  near(sampled.reading.sep, SAMPLE_FIXES[2].sep);
  assert.equal(sampled.reading.station, SAMPLE_FIXES[2].station);
  assert.equal(sampled.reading.ver, SAMPLE_FIXES[2].ver);
  assert.equal(sampled.reading.flags, SAMPLE_FIXES[2].flags);
  near(sampled.reading.diffAge, SAMPLE_FIXES[2].diffAge);
  near(sampled.reading.utcSod, SAMPLE_FIXES[2].utcSod);
  assert.equal(cogReadout(sampled.reading).utc, utcText(SAMPLE_FIXES[2].utcSod));
  assert.equal(cogReadout(sampled.reading).speed, "8.2 km/h");
  assert.equal(latestRtkFix(sampled.snapshot.signals).quality, "RTK float");
  assert.equal(sampled.snapshot.signals.some((signal) => signal.title === "Fix fixed"), true);
  assert.equal(sampled.snapshot.signals.some((signal) => signal.title === "GNSS"), true);

  let bridgeError = "";
  const bridge = spawn(process.execPath, ["scripts/gnss-bridge.mjs", "--stdin"], {
    cwd: root,
    env: {
      ...process.env,
      INGEST_URL: `${base}/api/ingest`,
      INGEST_TOKEN: "test-token-value",
    },
  });
  bridge.stderr.on("data", (chunk) => {
    bridgeError += chunk;
  });
  bridge.stdin.write("100.109.182.59:8085 lat=28.10000000 lon=-82.10000000 alt=5 q=1 sv=9 hdop=0.8 cogt=270 sog_kmh=3\n");
  bridge.stdin.end();
  const bridgeCode = await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.once("close", resolve);
  });
  assert.equal(bridgeCode, 0, bridgeError);
  const bridged = await waitCog((reading) => Math.abs(reading.cog - 270) < 1e-8 && Math.abs(reading.lat - 28.1) < 1e-8);
  const bridgedMarker = markerPresentation(bridged.reading);
  assert.equal(bridgedMarker.shape, "arrow");
  assert.equal(bridgedMarker.rotation, 270);
  assert.notEqual(bridgedMarker.lat, sampledMarker.lat);
  assert.notEqual(bridgedMarker.rotation, sampledMarker.rotation);
  assert.equal(cogReadout(bridged.reading).quality, "GPS (1)");
});
