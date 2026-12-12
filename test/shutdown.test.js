import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const savedPoll = process.env.POLL;
const savedData = process.env.BOARD_DATA_DIR;
const savedDatabase = process.env.DATABASE_URL;
delete process.env.POLL;
process.env.DATABASE_URL = "";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = await mkdtemp(path.join(tmpdir(), "signal-shutdown-db-"));
process.env.BOARD_DATA_DIR = dir;

test.after(async () => {
  if (savedPoll === undefined) delete process.env.POLL;
  else process.env.POLL = savedPoll;
  if (savedData === undefined) delete process.env.BOARD_DATA_DIR;
  else process.env.BOARD_DATA_DIR = savedData;
  if (savedDatabase === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabase;
  await rm(dir, { recursive: true, force: true });
});

test("shutdown waits for an in-flight poll and then closes the database", async () => {
  const { startPollers } = await import("../src/pollers.js");
  const { sql, closeDb, withDb } = await import("../src/db.js");
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let entered = false;
  const pollers = startPollers({
    poll: async () => {
      entered = true;
      await gate;
    },
  });
  const started = Date.now();
  while (!entered && Date.now() - started < 2000) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(entered, true);
  let finished = false;
  const stopping = pollers.stop(2000).then(() => {
    finished = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(finished, false);
  release();
  await stopping;
  assert.equal(finished, true);

  const rows = await sql("select 1 as n");
  assert.equal(Number(rows[0].n), 1);
  let releaseGap;
  const gap = new Promise((resolve) => {
    releaseGap = resolve;
  });
  let closed = false;
  const writing = withDb(async () => {
    await sql("select 1 as n");
    await gap;
    await sql("select 1 as n");
  });
  const closing = closeDb().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(closed, false);
  releaseGap();
  await assert.rejects(writing, /closing/);
  await closing;
  await assert.rejects(() => sql("select 1"), /closing/);
});

test("a response stays open until it finishes", async () => {
  const { trackResponse, requestsSettled } = await import("../src/server.js");
  const res = new EventEmitter();
  trackResponse(res);
  let settled = false;
  const waiting = requestsSettled(2000).then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(settled, false);
  res.emit("finish");
  await waiting;
  assert.equal(settled, true);
});

test("SIGTERM closes the server and the database", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "signal-shutdown-"));
  const env = {
    ...process.env,
    BOARD_DATA_DIR: dir,
    PORT: "0",
    HOST: "127.0.0.1",
    POLL: "0",
    DATABASE_URL: "",
    INGEST_TOKEN: "shutdown-test",
    MQTT_HOST: "127.0.0.1",
    MQTT_PORT: "9",
  };
  delete env.COG_UDP_PORT;
  delete env.COG_UDP_HOST;
  env.BNO_UDP_PORT = "";
  delete env.BNO_UDP_HOST;
  const child = spawn(process.execPath, ["src/server.js"], {
    cwd: root,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => {
    output += chunk;
  });
  child.stderr.on("data", (chunk) => {
    output += chunk;
  });
  try {
    const started = Date.now();
    while (!output.includes("listening on") && Date.now() - started < 8000) {
      if (child.exitCode != null) break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.match(output, /listening on/);
    child.kill("SIGTERM");
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(`still running after SIGTERM\n${output}`));
      }, 8000);
      child.once("exit", (status) => {
        clearTimeout(timer);
        resolve(status);
      });
    });
    assert.equal(code, 0, output);
    assert.match(output, /stopping \(SIGTERM\)/);
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    await rm(dir, { recursive: true, force: true });
  }
});
