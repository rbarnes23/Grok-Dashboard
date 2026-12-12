import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { pollOnce } from "../src/pollers.js";
import { browserViews } from "../src/views.js";
import { latestRtkFix } from "../public/map.js";

const dir = await mkdtemp(path.join(tmpdir(), "signal-board-"));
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
const { createMcpServer } = await import("../src/mcp.js");
const running = await startServer({ port: 0, host: "127.0.0.1" });
const base = `http://127.0.0.1:${running.port}`;

test.after(async () => {
  await running.stop();
  await rm(dir, { recursive: true, force: true });
});

async function board() {
  const response = await fetch(`${base}/api/board`);
  assert.equal(response.status, 200);
  return response.json();
}

test("health and the first board are sample readings for the known bots", async () => {
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const snapshot = await board();
  assert.equal(running.bnoUdp, null);
  assert.equal(snapshot.mode, "sample");
  assert.equal(snapshot.ingestEnabled, true);
  const names = snapshot.sources.map((source) => source.name).sort();
  assert.deepEqual(names, ["Alexa", "BMP280", "BNO055", "Grok agents", "RTK GNSS", "VisionBot", "Weather"]);
  assert.equal(snapshot.signals.some((signal) => signal.sourceId === "visionbot" && signal.sample), true);
  assert.equal(snapshot.signals.some((signal) => signal.sourceId === "weather"), false);
  assert.deepEqual(snapshot.views.map((view) => view.label), ["100.109.182.59:8080", "100.109.182.59:8081"]);
  assert.deepEqual(snapshot.views.map((view) => view.url), [
    "http://100.109.182.59:8080/",
    "http://100.109.182.59:8081/",
  ]);
});

test("the map uses the newest real RTK fix", () => {
  const fix = latestRtkFix([
    { sample: true, sourceId: "rtk", payload: { lat: 1, lon: 2 } },
    { sample: false, sourceId: "weather", payload: { lat: 10, lon: 10 } },
    { sample: false, sourceId: "rtk", payload: { lat: "north", lon: -82.4 } },
    {
      sample: false,
      sourceId: "rtk",
      payload: { lat: 28.2, lon: -82.4, quality: "fixed", satellites: 12 },
      updatedAt: "2026-11-30T13:20:00.000Z",
    },
  ]);
  assert.equal(fix.lat, 28.2);
  assert.equal(fix.lon, -82.4);
  assert.equal(fix.quality, "fixed");
  assert.equal(latestRtkFix([]), null);
});

test("the Euler page turns with roll, pitch, and yaw", async () => {
  const page = await fetch(`${base}/euler`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /euler-craft/);
  assert.match(html, /Heading/);
  assert.match(html, /Quaternion/);
  assert.match(html, /Roll/);
  const { latestEuler } = await import("../public/euler.js");
  const reading = latestEuler([
    { sample: true, sourceId: "euler", payload: { roll: 1, pitch: 2, yaw: 3 } },
    { sample: false, sourceId: "bmp280", payload: { roll: 9, pitch: 9, yaw: 9 } },
    {
      sample: false,
      sourceId: "euler",
      payload: { roll: 12.5, pitch: -4, yaw: 40 },
      updatedAt: "2026-12-02T16:00:00.000Z",
    },
  ]);
  assert.equal(reading.roll, 12.5);
  assert.equal(reading.pitch, -4);
  assert.equal(reading.yaw, 40);
  assert.equal(latestEuler([{ sample: false, sourceId: "euler", payload: { roll: 1, pitch: 2 } }]), null);
  assert.equal(
    latestEuler([{ sample: false, sourceId: "euler", payload: { roll: null, pitch: 1, yaw: 2, quatW: null } }]),
    null,
  );
  const zeroIsReal = latestEuler([{
    sample: false,
    sourceId: "euler",
    payload: { roll: 0, pitch: 2, yaw: 3, quatW: null, quatX: 0 },
  }]);
  assert.equal(zeroIsReal.roll, 0);
  assert.equal(zeroIsReal.quatW, null);
  assert.equal(zeroIsReal.quatX, 0);
  assert.equal(latestEuler([
    { sample: false, sourceId: "euler", title: "Note", payload: { roll: 9, pitch: 9, yaw: 9 } },
    { sample: false, sourceId: "euler", title: "Attitude", payload: { roll: 1, pitch: 2, yaw: 3 } },
  ]).yaw, 3);
  assert.equal(latestEuler([
    { sample: false, sourceId: "euler", title: "Attitude", payload: { roll: null, pitch: null, yaw: null } },
    { sample: false, sourceId: "euler", title: "Note", payload: { roll: 9, pitch: 9, yaw: 9 } },
  ]), null);
});

test("the BMP280 page reads temperature, pressure, and altitude", async () => {
  const page = await fetch(`${base}/bmp280`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /BMP280/);
  const { latestBmp280 } = await import("../public/bmp280.js");
  const reading = latestBmp280([
    { sample: true, sourceId: "bmp280", payload: { temperatureC: 1, pressureHpa: 1000 } },
    { sample: false, sourceId: "rtk", payload: { temperatureC: 10 } },
    {
      sample: false,
      sourceId: "bmp280",
      payload: { temperatureC: 24.8, pressure: 101640, altitudeM: 18 },
      updatedAt: "2026-11-30T13:30:00.000Z",
    },
  ]);
  assert.equal(reading.tempC, 24.8);
  assert.ok(Math.abs(reading.tempF - 76.64) < 0.01);
  assert.ok(Math.abs(reading.pressureHpa - 1016.4) < 0.01);
  assert.equal(reading.altitudeM, 18);
  assert.equal(latestBmp280([{ sample: false, sourceId: "bmp280", payload: {} }]), null);
});

test("view urls stay on http or https", () => {
  const views = browserViews({
    VIEW_1_URL: "javascript:alert(1)",
    VIEW_2_URL: "http://100.109.182.59:8081/cam",
  });
  assert.equal(views[0].url, "http://100.109.182.59:8080/");
  assert.equal(views[1].url, "http://100.109.182.59:8081/cam");
  assert.equal(views[1].label, "100.109.182.59:8081");

  const named = browserViews({
    VIEW_1_URL: "http://100.109.182.59:8080/",
    VIEW_1_LABEL: "C920",
    VIEW_2_URL: "http://100.109.182.59:8889/picam/",
    VIEW_2_LABEL: "  Pi cam  ",
  });
  assert.equal(named[0].label, "C920");
  assert.equal(named[0].url, "http://100.109.182.59:8080/");
  assert.equal(named[1].label, "Pi cam");
  assert.equal(named[1].url, "http://100.109.182.59:8889/picam/");

  const blank = browserViews({
    VIEW_1_URL: "http://100.109.182.59:8080/",
    VIEW_1_LABEL: "   ",
    VIEW_2_URL: "http://100.109.182.59:8889/picam/",
  });
  assert.equal(blank[0].label, "100.109.182.59:8080");
  assert.equal(blank[1].label, "100.109.182.59:8889");
});

test("the page is the signal board", async () => {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Signal board/);
  assert.match(html, /\/app\.js/);
  assert.equal(html.includes("map-panel"), false);
  assert.equal(html.includes("google.com/maps"), false);
  assert.match(html, /href="\/cog"/);
  assert.match(html, /src="\/motors"/);
  assert.match(html, />Motors</);
  const motors = await fetch(`${base}/motors`);
  assert.equal(motors.status, 200);
  const motorsHtml = await motors.text();
  assert.match(motorsHtml, /class="position"/);
  assert.match(motorsHtml, /min="-180"/);
  assert.match(motorsHtml, /max="180"/);
  const css = await fetch(`${base}/styles.css`);
  const js = await fetch(`${base}/app.js`);
  assert.equal(css.status, 200);
  assert.equal(js.status, 200);
});

test("paths outside the public folder are not served", async () => {
  const response = await fetch(`${base}/%2e%2e/%2e%2e/package.json`);
  assert.equal(response.status, 404);
  const body = await response.text();
  assert.equal(body.includes("modelcontextprotocol"), false);
});

test("ingest rejects a missing token, a bad token, and a bad body", async () => {
  const saved = process.env.INGEST_TOKEN;
  delete process.env.INGEST_TOKEN;
  const off = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(off.status, 503);
  process.env.INGEST_TOKEN = saved;

  const denied = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer wrong-token",
    },
    body: JSON.stringify({ source: "rtk", title: "nope" }),
  });
  assert.equal(denied.status, 401);

  const bad = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${saved}`,
    },
    body: "{",
  });
  assert.equal(bad.status, 400);
});

test("a bot post replaces that source's samples and a repeat refreshes the same row", async () => {
  const first = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-token-value",
    },
    body: JSON.stringify({
      source: "rtk",
      title: "Fix fixed",
      body: "12 satellites, NTRIP streaming",
      level: "info",
      payload: { lat: 28.2, lon: -82.4, satellites: 12, quality: "fixed", ntrip: "streaming" },
    }),
  });
  assert.equal(first.status, 201);
  const created = await first.json();

  const again = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-token-value",
    },
    body: JSON.stringify({
      source: "rtk",
      title: "Fix fixed",
      body: "14 satellites, NTRIP streaming",
      payload: { lat: 28.21, lon: -82.41, satellites: 14, quality: "fixed", ntrip: "streaming" },
    }),
  });
  assert.equal(again.status, 200);
  const updated = await again.json();
  assert.equal(updated.signal.id, created.signal.id);
  assert.equal(updated.signal.payload.satellites, 14);

  const snapshot = await board();
  const rtk = snapshot.signals.filter((signal) => signal.sourceId === "rtk");
  assert.equal(rtk.length, 1);
  assert.equal(rtk[0].sample, false);
  assert.equal(snapshot.signals.some((signal) => signal.sourceId === "alexa" && signal.sample), true);
  assert.equal(snapshot.mode, "mixed");
  assert.equal(snapshot.sources.find((source) => source.id === "rtk").status, "online");

  const { sql } = await import("../src/db.js");
  await sql("update sources set last_seen = now() - interval '10 minutes' where id = $1", ["rtk"]);
  const aged = await board();
  assert.equal(aged.sources.find((source) => source.id === "rtk").status, "reported");
  await sql("update sources set last_seen = now() where id = $1", ["rtk"]);
});

test("a new bot appears without a code change", async () => {
  const response = await fetch(`${base}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer test-token-value",
    },
    body: JSON.stringify({
      source: "yard-bot",
      name: "Yard bot",
      kind: "bot",
      title: "Blade stopped",
      body: "Current fell under the idle threshold.",
      level: "warn",
      payload: { amps: 0.4 },
    }),
  });
  assert.equal(response.status, 201);
  const snapshot = await board();
  const source = snapshot.sources.find((row) => row.id === "yard-bot");
  assert.equal(source.name, "Yard bot");
  assert.equal(source.kind, "bot");
  assert.equal(source.status, "online");
});

test("VisionBot status replaces the camera samples", async () => {
  let sawToken = false;
  const fetchImpl = async (url, options) => {
    assert.equal(String(url), "http://cameras.internal/api/cameras");
    sawToken = options.headers.authorization === "Bearer camera-token";
    assert.equal(String(url).includes("camera-token"), false);
    return new Response(JSON.stringify({
      cameras: [
        { id: "c920", kind: "c920", streaming: true },
        { id: "pi", kind: "pi", streaming: false },
      ],
      streams: [
        { camera: "c920", preset: "balanced", width: 1280, height: 720, fps_actual: 14.8, age_ms: 40, alive: true, viewers: 1 },
      ],
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  await pollOnce({
    env: { PI_CAMERAS_BASE_URL: "http://cameras.internal", PI_CAMERAS_TOKEN: "camera-token" },
    fetchImpl,
  });
  assert.equal(sawToken, true);
  const snapshot = await board();
  const cameras = snapshot.signals.filter((signal) => signal.sourceId === "visionbot");
  assert.deepEqual(cameras.map((signal) => signal.title).sort(), ["c920 streaming", "pi idle"]);
  assert.equal(cameras.every((signal) => signal.sample === false), true);
  const c920 = cameras.find((signal) => signal.payload.camera === "c920");
  assert.equal(c920.payload.fps, 14.8);
  assert.equal(c920.body.includes("1280×720"), true);
});

test("a camera redirect is not followed", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest" } });
  };
  await pollOnce({
    env: { PI_CAMERAS_BASE_URL: "http://cameras.internal" },
    fetchImpl,
  });
  assert.equal(calls, 1);
  const snapshot = await board();
  const source = snapshot.sources.find((row) => row.id === "visionbot");
  assert.equal(source.status, "offline");
  assert.match(source.lastError, /redirect/i);
});

test("mcp tools list sources and publish a reading", async () => {
  const mcp = createMcpServer();
  const client = new Client({ name: "board-test", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), mcp.connect(serverTransport)]);
  const listed = await client.callTool({ name: "list_sources", arguments: {} });
  const sources = JSON.parse(listed.content[0].text);
  assert.equal(sources.sources.some((source) => source.id === "visionbot"), true);

  const published = await client.callTool({
    name: "publish_signal",
    arguments: {
      source: "agents",
      title: "Route check finished",
      body: "The yard loop closed without a fault.",
      level: "info",
    },
  });
  const body = JSON.parse(published.content[0].text);
  assert.equal(body.ok, true);
  assert.equal(body.signal.title, "Route check finished");

  const recent = await client.callTool({
    name: "recent_signals",
    arguments: { source: "agents", limit: 5 },
  });
  const rows = JSON.parse(recent.content[0].text);
  assert.equal(rows.some((row) => row.title === "Route check finished" && row.sample === false), true);
  await client.close();
});

test("weather uses the configured coordinate and skips a bad one", async () => {
  const fetchImpl = async (url) => {
    assert.match(String(url), /latitude=28\.2/);
    assert.match(String(url), /longitude=-82\.4/);
    return new Response(JSON.stringify({
      current: { temperature_2m: 71.5, weather_code: 2, wind_speed_10m: 8, time: "2026-11-30T08:00" },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  await pollOnce({
    env: { WEATHER_LAT: "28.2", WEATHER_LON: "-82.4" },
    fetchImpl,
  });
  const snapshot = await board();
  const weather = snapshot.signals.find((signal) => signal.sourceId === "weather");
  assert.equal(weather.title, "Cloudy");
  assert.equal(weather.payload.temperatureF, 71.5);

  let called = false;
  await pollOnce({
    env: { WEATHER_LAT: "nope", WEATHER_LON: "-82.4" },
    fetchImpl: async () => {
      called = true;
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(called, false);
  const after = await board();
  assert.equal(after.sources.find((source) => source.id === "weather").status, "offline");
});
