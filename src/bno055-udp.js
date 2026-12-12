import dgram from "node:dgram";
import { ingestBnoDatagram, parseBnoPacket } from "./bno055.js";

export function bnoUdpSettings({ bnoUdp, env = process.env } = {}) {
  if (bnoUdp === false) return null;
  if (bnoUdp && typeof bnoUdp === "object") {
    const port = Number(bnoUdp.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error("BNO UDP port must be from 0 to 65535");
    }
    const host = String(bnoUdp.host || "").trim() || "0.0.0.0";
    return { port, host };
  }
  const raw = String(env.BNO_UDP_PORT ?? "").trim();
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("BNO_UDP_PORT must be a UDP port from 1 to 65535");
  }
  const host = String(env.BNO_UDP_HOST ?? "").trim() || "0.0.0.0";
  return { port, host };
}

export function startBnoUdp({ port, host, onDatagram = ingestBnoDatagram } = {}) {
  const socket = dgram.createSocket({ type: "udp4" });
  let chain = Promise.resolve();
  let latest = null;
  let scheduled = false;

  function pump() {
    if (scheduled) return;
    scheduled = true;
    chain = chain
      .then(async () => {
        scheduled = false;
        const packet = latest;
        latest = null;
        if (!packet) return;
        try {
          await onDatagram(packet.msg, packet.from);
        } catch (error) {
          console.error("bno udp", error instanceof Error ? error.message : error);
        }
        if (latest) pump();
      })
      .catch((error) => {
        scheduled = false;
        console.error("bno udp", error instanceof Error ? error.message : error);
      });
  }

  socket.on("message", (msg, rinfo) => {
    if (!msg || msg.length > 65_536) return;
    const copy = Buffer.from(msg);
    const from = `${rinfo?.address || ""}:${rinfo?.port ?? ""}`;
    if (!parseBnoPacket(copy, from)) {
      console.error(`bno udp ${from || "unknown"} unexpected ${copy.subarray(0, 32).toString("hex")}`);
      return;
    }
    latest = { msg: copy, from };
    pump();
  });

  const ready = new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      socket.removeAllListeners("error");
      socket.on("error", (error) => {
        console.error("bno udp", error instanceof Error ? error.message : error);
      });
      resolve(socket.address());
    });
  });

  return {
    ready,
    async stop() {
      await new Promise((resolve) => {
        try {
          socket.close(() => resolve());
        } catch {
          resolve();
        }
      });
      await chain.catch(() => {});
    },
  };
}
