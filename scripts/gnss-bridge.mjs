import dgram from "node:dgram";
import net from "node:net";
import readline from "node:readline";

const ingestUrl = process.env.INGEST_URL || "http://127.0.0.1:4173/api/ingest";
const token = process.env.INGEST_TOKEN || "";

function usage() {
  console.error(`Forward GNSS lines to the signal board.

  node scripts/gnss-bridge.mjs --stdin
  node scripts/gnss-bridge.mjs --tcp host:port
  node scripts/gnss-bridge.mjs --udp [host:]port

The board listens itself when COG_UDP_PORT is set. Use this bridge to forward
stdin, a TCP text stream, or binary UDP received on another machine.
Only one program can bind a given UDP port. Do not run this beside the board
or the Python receiver on port 8085.

INGEST_URL        default ${ingestUrl}
INGEST_TOKEN      required
GNSS_TCP_REQUEST  optional text written after a TCP connect`);
}

function endpoint(value, fallbackHost) {
  const text = String(value || "").trim();
  if (!text) return null;
  const colon = text.lastIndexOf(":");
  if (colon === -1) {
    const port = Number(text);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host: fallbackHost, port };
  }
  const host = text.slice(0, colon) || fallbackHost;
  const port = Number(text.slice(colon + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

let postChain = Promise.resolve();

function enqueue(job) {
  const run = postChain.then(job);
  postChain = run.then(() => undefined, () => undefined);
  return run;
}

async function sendIngest(body, headers) {
  const response = await fetch(ingestUrl, { method: "POST", headers, body });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`ingest HTTP ${response.status}: ${detail.slice(0, 180)}`);
  }
}

function post(text) {
  return enqueue(async () => {
    const body = String(text ?? "");
    if (!body.trim()) return;
    await sendIngest(body, {
      authorization: `Bearer ${token}`,
      "content-type": "text/plain; charset=utf-8",
    });
  });
}

function postBinary(buffer, from) {
  return enqueue(() => sendIngest(buffer, {
    authorization: `Bearer ${token}`,
    "content-type": "application/octet-stream",
    "x-gnss-from": from,
  }));
}

async function readStdin() {
  const lines = readline.createInterface({ input: process.stdin });
  for await (const line of lines) {
    await post(line);
  }
}

function listenTcp(host, port) {
  let delayMs = 1000;
  let buffer = "";
  const hello = process.env.GNSS_TCP_REQUEST || "";
  const connect = () => {
    const socket = net.connect({ host, port });
    socket.setEncoding("utf8");
    socket.on("connect", () => {
      buffer = "";
      delayMs = 1000;
      console.error(`gnss tcp connected ${host}:${port}`);
      if (hello) socket.write(hello.endsWith("\n") ? hello : `${hello}\n`);
    });
    socket.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.length > 65_536) buffer = buffer.slice(-65_536);
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        post(line).catch((error) => console.error(error instanceof Error ? error.message : error));
        nl = buffer.indexOf("\n");
      }
    });
    socket.on("error", (error) => {
      console.error(`gnss tcp ${error.message}`);
    });
    socket.on("close", () => {
      buffer = "";
      console.error(`gnss tcp closed, retrying in ${delayMs}ms`);
      setTimeout(connect, delayMs);
      delayMs = Math.min(delayMs * 2, 15_000);
    });
  };
  connect();
}

function listenUdp(host, port) {
  const socket = dgram.createSocket("udp4");
  socket.on("message", (msg, rinfo) => {
    const from = `${rinfo.address}:${rinfo.port}`;
    postBinary(msg, from).catch((error) => console.error(error instanceof Error ? error.message : error));
  });
  socket.on("error", (error) => {
    console.error(`gnss udp ${error.message}`);
    process.exit(1);
  });
  socket.bind(port, host, () => {
    const address = socket.address();
    console.error(`gnss bridge listening on udp://${address.address}:${address.port}`);
  });
}

const args = process.argv.slice(2);
let mode = "";
let target = "";
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === "--help" || arg === "-h") {
    usage();
    process.exit(0);
  } else if (arg === "--stdin") {
    mode = "stdin";
  } else if (arg === "--tcp") {
    mode = "tcp";
    target = args[i + 1] || "";
    i += 1;
  } else if (arg === "--udp") {
    mode = "udp";
    target = args[i + 1] || "";
    i += 1;
  } else {
    console.error(`Unknown argument ${arg}`);
    usage();
    process.exit(1);
  }
}
if (!mode && process.env.GNSS_TCP) {
  mode = "tcp";
  target = process.env.GNSS_TCP;
} else if (!mode && process.env.GNSS_UDP) {
  mode = "udp";
  target = process.env.GNSS_UDP;
} else if (!mode && process.env.GNSS_STDIN === "1") {
  mode = "stdin";
}
if (!mode) {
  usage();
  process.exit(1);
}
if (!token) {
  console.error("INGEST_TOKEN is required");
  process.exit(1);
}

if (mode === "stdin") {
  await readStdin();
} else if (mode === "tcp") {
  const where = endpoint(target, "");
  if (!where || !where.host) {
    console.error("--tcp needs host:port");
    process.exit(1);
  }
  listenTcp(where.host, where.port);
} else {
  const where = endpoint(target, "0.0.0.0");
  if (!where) {
    console.error("--udp needs a port or host:port");
    process.exit(1);
  }
  listenUdp(where.host, where.port);
}
