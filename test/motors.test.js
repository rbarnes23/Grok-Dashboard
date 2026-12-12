import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import aedes from "aedes";
import mqtt from "mqtt";
import { WebSocket } from "ws";

const dir = await mkdtemp(path.join(tmpdir(), "signal-motors-"));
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

async function listen(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return server.address().port;
}

test("slider commands are published and the encoder moves the reported position", async () => {
  const broker = aedes();
  const tcp = createServer(broker.handle);
  const mqttPort = await listen(tcp);
  const app = await startServer({
    host: "127.0.0.1",
    port: 0,
    mqttUrl: `mqtt://127.0.0.1:${mqttPort}`,
    reconnectPeriod: 200,
  });

  const seen = [];
  const watcher = mqtt.connect(`mqtt://127.0.0.1:${mqttPort}`, { reconnectPeriod: 0 });
  await new Promise((resolve, reject) => {
    watcher.once("error", reject);
    watcher.once("connect", () => watcher.subscribe(["/ROBOT/S/1", "/ROBOT/S/2", "/ROBOT/S/3"], resolve));
  });
  watcher.on("message", (topic, payload) => seen.push(`${topic} ${payload.toString()}`));

  const messages = [];
  const socket = new WebSocket(`ws://127.0.0.1:${app.port}/ws`);
  socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
  await new Promise((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });

  const until = async (predicate) => {
    const start = Date.now();
    while (Date.now() - start < 4000) {
      const found = messages.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out. Saw ${JSON.stringify(messages)}`);
  };

  const status = await until((message) => message.type === "status" && message.mqtt === true);
  assert.deepEqual(
    status.motors.map((motor) => motor.commandTopic),
    ["/ROBOT/S/1", "/ROBOT/S/2", "/ROBOT/S/3"],
  );
  const page = await fetch(`http://127.0.0.1:${app.port}/motors`);
  const html = await page.text();
  assert.match(html, /class="position"/);
  assert.match(html, /min="-180"/);
  assert.match(html, /max="180"/);

  socket.send(JSON.stringify({ type: "set", motor: 1, position: 180 }));
  await until((message) => message.type === "accepted" && message.motor === 1 && message.payload === "180");
  const published = async () => {
    const start = Date.now();
    while (Date.now() - start < 4000) {
      if (seen.includes("/ROBOT/S/1 180")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Command was not published. Saw ${JSON.stringify(seen)}`);
  };
  await published();

  watcher.publish("/ROBOT/MS/1", "177.7");
  const encoder = await until((message) => message.type === "encoder" && message.motor === 1);
  assert.deepEqual(encoder, { type: "encoder", motor: 1, raw: 177.7, position: -2.3 });

  socket.send(JSON.stringify({ type: "set", motor: 1, position: 250 }));
  const rejected = await until((message) => message.type === "rejected" && message.motor === 1);
  assert.match(rejected.error, /-180 to 180/);

  socket.send(JSON.stringify({ type: "set", motor: 2, position: -90 }));
  await until((message) => message.type === "accepted" && message.motor === 2 && message.payload === "-90");
  const sawMotor2 = async () => {
    const start = Date.now();
    while (Date.now() - start < 4000) {
      if (seen.includes("/ROBOT/S/2 -90")) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Motor 2 was not published. Saw ${JSON.stringify(seen)}`);
  };
  await sawMotor2();

  watcher.publish("/ROBOT/MS/2", "256.6");
  const wrapped = await until((message) => message.type === "encoder" && message.motor === 2);
  assert.equal(wrapped.position, 76.6);
  assert.deepEqual(seen, ["/ROBOT/S/1 180", "/ROBOT/S/2 -90"]);

  socket.close();
  watcher.end(true);
  await app.stop();
  await new Promise((resolve) => tcp.close(resolve));
  broker.close();
  await rm(dir, { recursive: true, force: true });
});
