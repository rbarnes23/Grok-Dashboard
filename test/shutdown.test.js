import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
