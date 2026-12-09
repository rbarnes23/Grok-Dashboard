import dgram from "node:dgram";
import { ingestGnssDatagram } from "./gnss.js";

export function gnssUdpSettings({ gnssUdp, env = process.env } = {}) {
  if (gnssUdp === false) return null;
  if (gnssUdp && typeof gnssUdp === "object") {
    const port = Number(gnssUdp.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new Error("GNSS UDP port must be from 0 to 65535");
    }
    const host = String(gnssUdp.host || "").trim() || "0.0.0.0";
    return { port, host };
  }
  const raw = String(env.COG_UDP_PORT ?? "").trim();
  if (!raw) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("COG_UDP_PORT must be a UDP port from 1 to 65535");
  }
  const host = String(env.COG_UDP_HOST ?? "").trim() || "0.0.0.0";
  return { port, host };
}

export function startGnssUdp({ port, host, onDatagram = ingestGnssDatagram } = {}) {
  const socket = dgram.createSocket({ type: "udp4" });
  let chain = Promise.resolve();

  socket.on("message", (msg, rinfo) => {
    if (!msg || msg.length > 65_536) return;
    const from = `${rinfo?.address || ""}:${rinfo?.port ?? ""}`;
    chain = chain
      .then(() => onDatagram(msg, from))
      .catch((error) => {
        console.error("gnss udp", error instanceof Error ? error.message : error);
      });
  });

  const ready = new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.bind(port, host, () => {
      socket.removeAllListeners("error");
      socket.on("error", (error) => {
        console.error("gnss udp", error instanceof Error ? error.message : error);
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
