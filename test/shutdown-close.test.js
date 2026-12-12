import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const dir = await mkdtemp(path.join(tmpdir(), "signal-shutdown-close-"));
process.env.BOARD_DATA_DIR = dir;
process.env.DATABASE_URL = "";
process.env.POLL = "1";
process.env.INGEST_TOKEN = "shutdown-close";
delete process.env.COG_UDP_PORT;
delete process.env.COG_UDP_HOST;
delete process.env.BNO_UDP_PORT;
delete process.env.BNO_UDP_HOST;

const { startServer } = await import("../src/server.js");
const { sql } = await import("../src/db.js");

test("shutdown still closes the database when a poll outlasts the step timeout", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered = false;
  const running = await startServer({
    port: 0,
    host: "127.0.0.1",
    mqttUrl: "",
    gnssUdp: false,
    poll: async () => {
      entered = true;
      await gate;
    },
  });
  try {
    const started = Date.now();
    while (!entered && Date.now() - started < 2000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(entered, true);
    let finished = false;
    const stopping = running.stop().then(() => {
      finished = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 5500));
    assert.equal(finished, false);
    release();
    await stopping;
    await assert.rejects(() => sql("select 1"), /closing/);
  } finally {
    release();
    await rm(dir, { recursive: true, force: true });
  }
});
