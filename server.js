const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const mqtt = require('mqtt');
const dgram = require('dgram');
const path = require('path');
const cors = require('cors');
const fs = require('fs');
const geomagnetism = require('geomagnetism');
const {
  DEFAULT_PI_CAM_UPSTREAM,
  DEFAULT_C920_UPSTREAM,
  proxyHttp,
  proxyUpgrade,
} = require('./camera-proxy');
const { PiCameraRelay } = require('./pi-relay');

const app = express();
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

// Waypoints folder
const WAYPOINTS_DIR = path.join(__dirname, 'waypoints');
if (!fs.existsSync(WAYPOINTS_DIR)) {
  fs.mkdirSync(WAYPOINTS_DIR, { recursive: true });
}

// List waypoint files (.waypoints, .gpx, .kml)
app.get('/api/waypoints', (req, res) => {
  try {
    const files = fs.readdirSync(WAYPOINTS_DIR)
      .filter(f => {
        const lower = f.toLowerCase();
        return lower.endsWith('.waypoints') || lower.endsWith('.gpx') || lower.endsWith('.kml');
      })
      .sort();
    res.json(files);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Serve a specific waypoints file (parsed)
app.get('/api/waypoints/:filename', (req, res) => {
  const filename = path.basename(req.params.filename);
  const lower = filename.toLowerCase();
  if (!lower.endsWith('.waypoints') && !lower.endsWith('.gpx') && !lower.endsWith('.kml')) {
    return res.status(400).json({ error: 'Invalid file type' });
  }
  const full = path.join(WAYPOINTS_DIR, filename);
  if (!fs.existsSync(full)) {
    return res.status(404).json({ error: 'Not found' });
  }
  try {
    const text = fs.readFileSync(full, 'utf8');
    const points = [];
    let format = 'unknown';

    if (lower.endsWith('.gpx')) {
      format = 'gpx';
      // Simple GPX parser for <wpt> and <rtept> / <trkpt>
      const wptRegex = /<(wpt|rtept|trkpt)\s+[^>]*lat=["']([^"']+)["'][^>]*lon=["']([^"']+)["'][^>]*>([\s\S]*?)<\/\1>/gi;
      let match;
      while ((match = wptRegex.exec(text)) !== null) {
        const lat = parseFloat(match[2]);
        const lon = parseFloat(match[3]);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const inner = match[4] || '';
        const nameMatch = inner.match(/<name>([^<]*)<\/name>/i);
        const label = nameMatch ? nameMatch[1].trim() : '';
        points.push({
          num: points.length + 1,
          lat,
          lon,
          label
        });
      }
    } else if (lower.endsWith('.kml')) {
      format = 'kml';
      // Simple KML parser for <Placemark> with <Point><coordinates>
      const placemarkRegex = /<Placemark[^>]*>([\s\S]*?)<\/Placemark>/gi;
      let pm;
      while ((pm = placemarkRegex.exec(text)) !== null) {
        const block = pm[1];
        const nameMatch = block.match(/<name>([^<]*)<\/name>/i);
        const coordMatch = block.match(/<coordinates>([^<]*)<\/coordinates>/i);
        if (!coordMatch) continue;
        const coords = coordMatch[1].trim().split(/\s+/)[0]; // first point
        const parts = coords.split(',');
        if (parts.length >= 2) {
          const lon = parseFloat(parts[0]);
          const lat = parseFloat(parts[1]);
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            points.push({
              num: points.length + 1,
              lat,
              lon,
              label: nameMatch ? nameMatch[1].trim() : ''
            });
          }
        }
      }
    } else {
      // .waypoints — QGC or simple
      const lines = text.split(/\r?\n/);
      let isQgc = false;
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (trimmed.startsWith('QGC WPL')) {
          isQgc = true;
          continue;
        }
        if (isQgc) {
          const parts = trimmed.split(/\t+/);
          if (parts.length >= 11) {
            const lat = parseFloat(parts[8]);
            const lon = parseFloat(parts[9]);
            const alt = parseFloat(parts[10]);
            const cmd = parseInt(parts[3], 10);
            if (Number.isFinite(lat) && Number.isFinite(lon) && Math.abs(lat) > 0.0001 && Math.abs(lon) > 0.0001) {
              points.push({
                num: points.length + 1,
                lat,
                lon,
                alt: Number.isFinite(alt) ? alt : null,
                label: cmd === 16 ? '' : `cmd${cmd}`
              });
            }
          }
        } else {
          const parts = trimmed.split(',').map(s => s.trim());
          if (parts.length >= 2) {
            const lat = parseFloat(parts[0]);
            const lon = parseFloat(parts[1]);
            if (Number.isFinite(lat) && Number.isFinite(lon)) {
              points.push({
                num: points.length + 1,
                lat,
                lon,
                label: parts[2] || ''
              });
            }
          }
        }
      }
      format = isQgc ? 'qgc' : 'simple';
    }

    res.json({ filename, points, format });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const PI_CAM_UPSTREAM = process.env.PI_CAM_UPSTREAM || DEFAULT_PI_CAM_UPSTREAM;
const C920_UPSTREAM = process.env.C920_UPSTREAM || DEFAULT_C920_UPSTREAM;
const piRelay = new PiCameraRelay(PI_CAM_UPSTREAM);

app.use('/cam/c920', (req, res) => {
  proxyHttp(req, res, { publicPrefix: '/cam/c920', upstreamBase: C920_UPSTREAM });
});
app.use('/cam/picam', (req, res) => {
  const pathOnly = (req.originalUrl || req.url || '').split('?')[0];
  if (pathOnly === '/cam/picam/live') {
    res.status(426).type('text/plain').send('Use WebSocket');
    return;
  }
  proxyHttp(req, res, { publicPrefix: '/cam/picam', upstreamBase: PI_CAM_UPSTREAM });
});

const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  let pathname = '/';
  try {
    pathname = new URL(req.url, 'http://127.0.0.1').pathname;
  } catch {
    socket.destroy();
    return;
  }
  if (pathname === '/cam/picam/live') {
    piRelay.handleUpgrade(req, socket, head);
    return;
  }
  if (pathname === '/') {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
    return;
  }
  if (pathname === '/cam/c920' || pathname.startsWith('/cam/c920/')) {
    proxyUpgrade(req, socket, head, '/cam/c920', C920_UPSTREAM);
    return;
  }
  if (pathname === '/cam/picam' || pathname.startsWith('/cam/picam/')) {
    proxyUpgrade(req, socket, head, '/cam/picam', PI_CAM_UPSTREAM);
    return;
  }
  socket.destroy();
});

// Configuration
const MQTT_HOST = '209.133.208.58';
const MQTT_PORT = 1883;

// UDP listen ports (the RPi sends TO these local ports)
// Only one process can bind to each port. Stop any Python listeners first.
const GNSS_LISTEN_PORT = parseInt(process.env.GNSS_PORT || '8086', 10);
const BNO_LISTEN_PORT = parseInt(process.env.BNO_PORT || '8087', 10);
const HTTP_PORT = parseInt(process.env.PORT || '3000', 10);

// MQTT client
const mqttClient = mqtt.connect(`mqtt://${MQTT_HOST}:${MQTT_PORT}`, {
  clientId: 'dashboard-' + Math.random().toString(16).slice(2, 8),
  reconnectPeriod: 5000,
});

let motorStatus = { 1: null, 2: null, 3: null };

mqttClient.on('connect', () => {
  console.log('MQTT connected');
  mqttClient.subscribe(['/ROBOT/MS/1', '/ROBOT/MS/2', '/ROBOT/MS/3', '/ROBOT/S/1', '/ROBOT/S/2', '/ROBOT/S/3'], (err) => {
    if (err) console.error('MQTT subscribe error', err);
  });
});

mqttClient.on('message', (topic, message) => {
  const msg = message.toString();
  console.log(`MQTT ${topic}: ${msg}`);
  broadcast({ type: 'mqtt', topic, payload: msg });
  const match = topic.match(/\/ROBOT\/MS\/(\d)/);
  if (match) {
    const id = parseInt(match[1]);
    motorStatus[id] = parseFloat(msg);
  }
});

mqttClient.on('error', (err) => console.error('MQTT error', err));

// ---------- Binary packet decoders ----------

function isFiniteNum(n) {
  return Number.isFinite(n);
}

// GNSS / RTK packet: magic "GNSS", format <4sBBBBHHddddddddd (84 bytes)
function decodeGnss(buf) {
  if (buf.length < 84) return null;
  if (buf.slice(0, 4).toString('ascii') !== 'GNSS') return null;

  let offset = 4;
  const ver = buf.readUInt8(offset); offset += 1;
  const quality = buf.readUInt8(offset); offset += 1;
  const num_sv = buf.readUInt8(offset); offset += 1;
  const flags = buf.readUInt8(offset); offset += 1;
  const station = buf.readUInt16LE(offset); offset += 2;
  const reserved = buf.readUInt16LE(offset); offset += 2;

  const lat = buf.readDoubleLE(offset); offset += 8;
  const lon = buf.readDoubleLE(offset); offset += 8;
  const alt = buf.readDoubleLE(offset); offset += 8;
  const sep = buf.readDoubleLE(offset); offset += 8;
  const hdop = buf.readDoubleLE(offset); offset += 8;
  const diff_age = buf.readDoubleLE(offset); offset += 8;
  const utc_sod = buf.readDoubleLE(offset); offset += 8;
  const cogt = buf.readDoubleLE(offset); offset += 8;
  const sog_kmh = buf.readDoubleLE(offset); offset += 8;

  return {
    version: ver,
    quality,
    num_sv,
    flags,
    station,
    lat: isFiniteNum(lat) ? lat : null,
    lon: isFiniteNum(lon) ? lon : null,
    alt: isFiniteNum(alt) ? alt : null,
    sep: isFiniteNum(sep) ? sep : null,
    hdop: isFiniteNum(hdop) ? hdop : null,
    diff_age: isFiniteNum(diff_age) ? diff_age : null,
    utc_sod: isFiniteNum(utc_sod) ? utc_sod : null,
    cogt: isFiniteNum(cogt) ? cogt : null,
    sog_kmh: isFiniteNum(sog_kmh) ? sog_kmh : null,
  };
}

// BNO055 packet: magic "BNO0", format <4sBBBBBBHddddddddd
function decodeBno(buf) {
  if (buf.length < 4 + 1 + 1 + 1 + 1 + 1 + 1 + 2 + 8 * 9) return null;
  if (buf.slice(0, 4).toString('ascii') !== 'BNO0') return null;

  let offset = 4;
  const version = buf.readUInt8(offset); offset += 1;
  const cal_sys = buf.readUInt8(offset); offset += 1;
  const cal_gyro = buf.readUInt8(offset); offset += 1;
  const cal_accel = buf.readUInt8(offset); offset += 1;
  const cal_mag = buf.readUInt8(offset); offset += 1;
  const flags = buf.readUInt8(offset); offset += 1;
  const reserved = buf.readUInt16LE(offset); offset += 2;

  const heading = buf.readDoubleLE(offset); offset += 8;
  const qw = buf.readDoubleLE(offset); offset += 8;
  const qx = buf.readDoubleLE(offset); offset += 8;
  const qy = buf.readDoubleLE(offset); offset += 8;
  const qz = buf.readDoubleLE(offset); offset += 8;
  const roll = buf.readDoubleLE(offset); offset += 8;
  const pitch = buf.readDoubleLE(offset); offset += 8;
  const timestamp = buf.readDoubleLE(offset); offset += 8;
  // trailing double ignored

  return {
    version,
    cal_sys,
    cal_gyro,
    cal_accel,
    cal_mag,
    heading: isFiniteNum(heading) ? heading : null,
    quat_w: isFiniteNum(qw) ? qw : null,
    quat_x: isFiniteNum(qx) ? qx : null,
    quat_y: isFiniteNum(qy) ? qy : null,
    quat_z: isFiniteNum(qz) ? qz : null,
    roll: isFiniteNum(roll) ? roll : null,
    pitch: isFiniteNum(pitch) ? pitch : null,
    timestamp: isFiniteNum(timestamp) ? timestamp : null,
  };
}

function fmtNum(v, digits = 2) {
  if (v === null || v === undefined) return 'nan';
  return Number(v).toFixed(digits);
}

// ---------- UDP listeners ----------

function createGnssListener() {
  const socket = dgram.createSocket('udp4');

  socket.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`GNSS port ${GNSS_LISTEN_PORT} already in use. Stop the other listener (e.g. mygpstest.py) and retry.`);
    } else {
      console.error('GNSS UDP error:', err.message);
    }
    socket.close();
    setTimeout(createGnssListener, 5000);
  });

  socket.on('message', (msg, rinfo) => {
    const d = decodeGnss(msg);
    if (!d) {
      console.log(`GNSS unexpected packet from ${rinfo.address}:${rinfo.port} (${msg.length} bytes)`);
      return;
    }
    const text = `${rinfo.address}:${rinfo.port} lat=${fmtNum(d.lat, 8)} lon=${fmtNum(d.lon, 8)} alt=${fmtNum(d.alt, 3)} q=${d.quality} sv=${d.num_sv} hdop=${fmtNum(d.hdop, 2)} cogt=${fmtNum(d.cogt, 2)} sog_kmh=${fmtNum(d.sog_kmh, 2)}`;
    console.log(text);

    // Magnetic declination (east positive) using World Magnetic Model
    let declination = null;
    if (d.lat != null && d.lon != null) {
      try {
        const model = geomagnetism.model();
        const info = model.point([d.lat, d.lon]);
        declination = info.decl; // degrees, east positive
      } catch (e) {
        console.error('Declination calc failed', e.message);
      }
    }

    broadcast({ type: 'rtk', data: text, parsed: d, declination });
  });

  socket.on('listening', () => {
    const a = socket.address();
    console.log(`GNSS/RTK UDP listening on ${a.address}:${a.port}`);
  });

  socket.bind(GNSS_LISTEN_PORT);
  return socket;
}

function createBnoListener() {
  const socket = dgram.createSocket('udp4');

  socket.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`BNO port ${BNO_LISTEN_PORT} already in use. Stop the other listener (e.g. bno055_listen.py) and retry.`);
    } else {
      console.error('BNO UDP error:', err.message);
    }
    socket.close();
    setTimeout(createBnoListener, 5000);
  });

  socket.on('message', (msg, rinfo) => {
    const d = decodeBno(msg);
    if (!d) {
      console.log(`BNO unexpected packet from ${rinfo.address}:${rinfo.port} (${msg.length} bytes)`);
      return;
    }
    const cal = `${d.cal_sys}${d.cal_gyro}${d.cal_accel}${d.cal_mag}`;
    const qStr = `(${fmtNum(d.quat_w, 3)}, ${fmtNum(d.quat_x, 3)}, ${fmtNum(d.quat_y, 3)}, ${fmtNum(d.quat_z, 3)})`;
    const text = `${rinfo.address}:${rinfo.port}  H=${fmtNum(d.heading, 2)}°  Q=${qStr}  R=${fmtNum(d.roll, 1)}  P=${fmtNum(d.pitch, 1)}  cal=${cal}`;
    console.log(text);
    broadcast({ type: 'bno', data: text, parsed: d });
  });

  socket.on('listening', () => {
    const a = socket.address();
    console.log(`BNO055 UDP listening on ${a.address}:${a.port}`);
  });

  socket.bind(BNO_LISTEN_PORT);
  return socket;
}

createGnssListener();
createBnoListener();

// ---------- WebSocket for frontend ----------

function broadcast(msg) {
  const data = JSON.stringify(msg);
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

wss.on('connection', (ws) => {
  console.log('Frontend connected');
  ws.send(JSON.stringify({ type: 'init', motors: motorStatus }));

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw);
      if (msg.type === 'motor' && msg.id && msg.value !== undefined) {
        const topic = `/ROBOT/S/${msg.id}`;
        const payload = String(msg.value);
        mqttClient.publish(topic, payload);
        console.log(`Published ${topic} = ${payload}`);
      }
    } catch (e) {
      console.error('Bad WS message', e);
    }
  });
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`HTTP port ${HTTP_PORT} already in use. Stop the other process or set PORT=3001 npm start`);
    process.exit(1);
  }
  throw err;
});

server.listen(HTTP_PORT, () => {
  console.log(`Dashboard server running at http://localhost:${HTTP_PORT}`);
  console.log(`Pi camera upstream ${PI_CAM_UPSTREAM} relayed at /cam/picam/live`);
  console.log(`C920 upstream ${C920_UPSTREAM} proxied at /cam/c920/`);
});
