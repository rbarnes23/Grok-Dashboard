import assert from "node:assert/strict";
import test from "node:test";
import { formatCommand, parseEncoder, wrap180 } from "../server/protocol.js";

test("formats whole-degree commands as plain integers", () => {
  assert.deepEqual(formatCommand(180), { position: 180, payload: "180" });
  assert.deepEqual(formatCommand(-180), { position: -180, payload: "-180" });
  assert.deepEqual(formatCommand(0), { position: 0, payload: "0" });
});

test("rounds tenths and rejects anything outside the slider", () => {
  assert.deepEqual(formatCommand(45.04), { position: 45, payload: "45" });
  assert.deepEqual(formatCommand(-3.64), { position: -3.6, payload: "-3.6" });
  assert.equal(formatCommand(180.2), null);
  assert.equal(formatCommand(-180.2), null);
  assert.equal(formatCommand(Number.NaN), null);
  assert.equal(formatCommand("90"), null);
});

test("wraps encoder readings onto the slider without moving the ends", () => {
  assert.equal(wrap180(0), 0);
  assert.equal(wrap180(180), 180);
  assert.equal(wrap180(-180), -180);
  assert.equal(wrap180(256.6), -103.4);
  assert.equal(wrap180(-200), 160);
  assert.equal(wrap180(360), 0);
  assert.equal(wrap180(177.7), 177.7);
});

test("parses encoder payloads and ignores anything that is not a number", () => {
  assert.deepEqual(parseEncoder("177.7"), { raw: 177.7, position: 177.7 });
  assert.deepEqual(parseEncoder(" 256.6\n"), { raw: 256.6, position: -103.4 });
  assert.equal(parseEncoder("done"), null);
  assert.equal(parseEncoder(""), null);
  assert.equal(parseEncoder("   "), null);
  assert.equal(parseEncoder("90deg"), null);
});
