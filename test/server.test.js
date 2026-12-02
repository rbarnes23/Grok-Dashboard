import assert from "node:assert/strict";
import { createServer } from "node:net";
import test from "node:test";
import aedes from "aedes";
import mqtt from "mqtt";
import { WebSocket } from "ws";
import { startServer } from "../server/index.js";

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
    watcher.once("connect", () => watcher.subscribe("/ROBOT/S/1", resolve));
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

  await until((message) => message.type === "status" && message.mqtt === true);
  const page = await fetch(`http://127.0.0.1:${app.port}/`);
  const html = await page.text();
  assert.match(html, /id="position"/);
  assert.match(html, /min="-180"/);
  assert.match(html, /max="180"/);

  socket.send(JSON.stringify({ type: "set", position: 180 }));
  await until((message) => message.type === "accepted" && message.payload === "180");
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
  const encoder = await until((message) => message.type === "encoder");
  assert.deepEqual(encoder, { type: "encoder", raw: 177.7, position: 177.7 });

  socket.send(JSON.stringify({ type: "set", position: 250 }));
  const rejected = await until((message) => message.type === "rejected");
  assert.match(rejected.error, /-180 to 180/);
  assert.deepEqual(seen, ["/ROBOT/S/1 180"]);

  watcher.publish("/ROBOT/MS/1", "256.6");
  const wrapped = await until((message) => message.type === "encoder" && message.raw === 256.6);
  assert.equal(wrapped.position, -103.4);

  socket.close();
  watcher.end(true);
  await app.close();
  await new Promise((resolve) => tcp.close(resolve));
  broker.close();
});
