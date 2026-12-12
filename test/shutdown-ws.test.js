import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { WebSocket } from "ws";

const dir = await mkdtemp(path.join(tmpdir(), "signal-shutdown-ws-"));
process.env.BOARD_DATA_DIR = dir;
process.env.DATABASE_URL = "";
process.env.POLL = "0";
process.env.INGEST_TOKEN = "shutdown-ws";
delete process.env.COG_UDP_PORT;
delete process.env.COG_UDP_HOST;
delete process.env.BNO_UDP_PORT;
delete process.env.BNO_UDP_HOST;

const { startServer } = await import("../src/server.js");

test("shutdown finishes while a motors websocket stays open", async () => {
  const running = await startServer({ port: 0, host: "127.0.0.1", mqttUrl: "" });
  const socket = new WebSocket(`ws://127.0.0.1:${running.port}/ws`);
  try {
    await new Promise((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const started = Date.now();
    const closed = new Promise((resolve) => socket.once("close", resolve));
    await running.stop();
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 5000, `stop took ${elapsed}ms`);
    await Promise.race([
      closed,
      new Promise((_, reject) => {
        setTimeout(() => reject(new Error(`socket stayed open (${socket.readyState})`)), 1000);
      }),
    ]);
  } finally {
    socket.terminate();
    await rm(dir, { recursive: true, force: true });
  }
});
