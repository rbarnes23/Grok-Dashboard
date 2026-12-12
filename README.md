# Signal board

One place to read VisionBot, the RTK receiver, Alexa, other Grok bots, and outside signals such as weather.

The page is a log. Each bot owns a source. A reading’s title is its slot: posting the same title again refreshes that row, and a new title keeps a separate row. Until something real arrives, the known bots show a sample row so the board has a shape.

## Run

```bash
npm install
INGEST_TOKEN=choose-a-long-token npm start
```

Open http://127.0.0.1:4173

`PORT` changes the port. The board listens on `0.0.0.0`. SIGTERM and SIGINT close the HTTP server, the Motors websocket, the GNSS socket, and the database. An open Motors tab does not hold the stop. Polls, sockets, and HTTP each give up after 5 seconds. The database close still runs after that: it waits for in-flight work, then closes, so the process does not exit with the database open. The whole stop finishes well inside systemd's 90 second limit.

## Post a reading

```bash
curl -s -X POST http://127.0.0.1:4173/api/ingest \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "source": "rtk",
    "title": "Fix fixed",
    "body": "12 satellites, NTRIP streaming",
    "level": "info",
    "payload": { "lat": 0, "lon": 0, "satellites": 12, "quality": "fixed", "ntrip": "streaming" }
  }'
```

`source` is an id such as `rtk`, `alexa`, `agents`, or a new one like `yard-bot`. A new id is added on its own. `level` is `info`, `warn`, or `alert`. `kind` for a new source is `camera`, `gnss`, `voice`, `agent`, `external`, `bot`, or `webhook`.

Ingest stays off until `INGEST_TOKEN` is set. The token is never written into the page.

## BMP280

The middle of the board has a BMP280 page inside its own frame. It shows temperature, pressure, and altitude from the newest reading posted to the `bmp280` source. Sample rows are not shown.

```bash
curl -s -X POST http://127.0.0.1:4173/api/ingest \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"source":"bmp280","title":"Cabin air","payload":{"temperatureC":24.8,"pressureHpa":1016.4,"altitudeM":18}}'
```

`temperatureF`, `pressure` in pascals, and `altitudeFt` are accepted too. The same page is at `/bmp280`.

## Motors

The board has a Motors frame across the top of the log. Three sliders move motors 1, 2, and 3 from -180° to 180°, centered at 0°. Each name sits to the right of its slider. Releasing a slider publishes that angle. The magnetic encoder reading is shifted by 180° and folded onto -180° to 180°, and only that slider moves to the result.

- Motor 1 sends `/ROBOT/S/1` and reads `/ROBOT/MS/1`
- Motor 2 sends `/ROBOT/S/2` and reads `/ROBOT/MS/2`
- Motor 3 sends `/ROBOT/S/3` and reads `/ROBOT/MS/3`

`MQTT_HOST` defaults to `209.133.208.58` and `MQTT_PORT` to `1883`. `MOTOR_COUNT` adds the same pair of topics for another motor. The same page is at `/motors`.

## BNO055

The log column has an attitude page. A small craft turns with the BNO055 heading, roll, and pitch. Positive roll lowers the right side, positive pitch raises the nose, and a positive heading turns the nose to the right. The same page is at `/euler`.

The sensor sends binary UDP datagrams. The socket stays closed until `BNO_UDP_PORT` is set, the same way course-over-ground waits for `COG_UDP_PORT`. Port `8086` matches the Python listener. `BNO_UDP_HOST` defaults to `0.0.0.0` once the port is set; set it to one address to listen only there. Motors still use the MQTT broker. This socket does not.

Only one program can bind the chosen port. Stop the Python listener before starting the board on `8086`. The second bind fails.

Each datagram is one little-endian record, the same layout as `struct "<4sBBBBBBHddddddddd"` (84 bytes):

| Offset | Field | Type |
| --- | --- | --- |
| 0 | magic | 4 bytes, `BNO0` |
| 4 | version | u8, `1` |
| 5 | cal_sys, cal_gyro, cal_accel, cal_mag | four u8 values |
| 9 | flags | u8 |
| 10 | reserved | u16 |
| 12 | heading, quat_w, quat_x, quat_y, quat_z, roll, pitch, timestamp, unused | nine float64 values |

A short datagram, a wrong magic, or a version other than `1` is logged and ignored. Bytes after the first 84 are ignored. A NaN heading, roll, or pitch keeps the last finite value and the page marks that axis held. The quaternion and calibration are the values from the packet. The source address is stored with the reading.

```bash
BNO_UDP_PORT=8086 INGEST_TOKEN=choose-a-long-token npm start
```

Send one sample packet (heading 40°, roll 12.5°, pitch -4°):

```bash
node scripts/send-bno-sample.mjs 127.0.0.1:8086
```

A JSON post still updates the same attitude row:

```bash
curl -s -X POST http://127.0.0.1:4173/api/ingest \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"source":"euler","title":"Attitude","payload":{"roll":12.5,"pitch":-4,"yaw":40}}'
```

## Live views

The right side is two browser frames. Your browser loads those pages directly, so they appear when this machine is on the tailnet. `VIEW_1_URL` and `VIEW_2_URL` replace the built-in addresses `http://100.109.182.59:8080/` and `http://100.109.182.59:8081/`. Only `http` and `https` URLs are accepted.

`VIEW_1_LABEL` and `VIEW_2_LABEL` name the tiles. A blank label falls back to `hostname:port`.

```bash
VIEW_1_URL=http://100.109.182.59:8080/
VIEW_1_LABEL=C920
VIEW_2_URL=http://100.109.182.59:8889/picam/
VIEW_2_LABEL=Pi cam
```

## VisionBot cameras

On a machine that can reach the Pi (the same tailnet as pi-cameras):

```bash
PI_CAMERAS_BASE_URL=http://100.x.x.x:8765 \
PI_CAMERAS_TOKEN=the-token-from-the-pi \
INGEST_TOKEN=choose-a-long-token \
npm start
```

The board polls `GET /api/cameras` every 15 seconds and files one row per camera: preset, size, frame rate, and frame age. It does not pull JPEGs. Set `POLL_MS` to change the interval. A redirect from the camera host is refused.

## RTK

The board no longer embeds a Google Map. Latitude, longitude, quality, and satellites still show in the log and the reading. The course map is `/cog`.

Post the fix the RTK bot reports:

```bash
curl -s -X POST http://127.0.0.1:4173/api/ingest \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"source":"rtk","title":"Fix fixed","payload":{"lat":0,"lon":0,"quality":"fixed","satellites":12,"ntrip":"streaming"}}'
```

`publish_signal` with `source` set to `rtk` does the same thing. A `lat` and `lon` on `RTK_STATUS_URL` does too. Sample rows are not plotted on `/cog`.

## Course over ground

`/cog` is a map of the latest RTK fix with an arrow aimed along true course over ground. The same page is linked from the board and framed on it. It reuses the `rtk` source.

The Pi at `100.109.182.59` sends binary UDP datagrams to this machine’s Tailscale address `100.99.241.64`, port `8085`. Each datagram is one little-endian record, the same layout as `struct "<4sBBBBHHddddddddd"` (84 bytes):

| Offset | Field | Type |
| --- | --- | --- |
| 0 | magic | 4 bytes, `GNSS` |
| 4 | ver | u8 |
| 5 | quality | u8, NMEA fix (`5` is RTK float, `4` is RTK fixed) |
| 6 | num_sv | u8 |
| 7 | flags | u8 |
| 8 | station | u16 |
| 10 | reserved | u16 |
| 12 | lat, lon, alt, sep, hdop, diff_age, utc_sod, cogt, sog_kmh | nine float64 values |

`cogt` is true course over ground in degrees and may be NaN when the receiver is still. The board keeps the last real heading, says so in the readout, and leaves the arrow where it was. With no earlier heading, the marker is a dot. The UDP source address, such as `100.109.182.59:8085`, is stored with the fix. A short datagram or a wrong magic is logged and ignored. Bytes after the first 84 are ignored. The page shows lat, lon, alt, sep, fix quality, satellites, HDOP, diff age, COG, speed, UTC time of day, ver, flags, station, and reserved.

Only one program can bind UDP 8085. Stop the Python test receiver before starting the board with `COG_UDP_PORT`, or leave `COG_UDP_PORT` unset while that receiver is running. The second bind fails.

`COG_UDP_HOST` defaults to `0.0.0.0`, which receives the Pi’s packets on every interface, including the Tailscale address:

```bash
COG_UDP_PORT=8085 INGEST_TOKEN=choose-a-long-token npm start
```

To listen only on the Tailscale address:

```bash
COG_UDP_HOST=100.99.241.64 COG_UDP_PORT=8085 INGEST_TOKEN=choose-a-long-token npm start
```

Startup fails if that address is not assigned to the machine. The page is http://127.0.0.1:4173/cog

The course map uses OpenStreetMap tiles. The layer control can switch to Esri satellite imagery. Google Maps loads only when `GOOGLE_MAPS_API_KEY` is set and `COG_MAP_PROVIDER=google`. A key on its own leaves the page on OpenStreetMap.

```bash
GOOGLE_MAPS_API_KEY=your-browser-key COG_MAP_PROVIDER=google COG_UDP_PORT=8085 INGEST_TOKEN=choose-a-long-token npm start
```

Send three sample binary datagrams (a real heading, a NaN `cogt`, then another heading):

```bash
node scripts/send-gnss-sample.mjs 127.0.0.1:8085
```

`GNSS_SAMPLE_INTERVAL_MS` is the pause between those datagrams. It defaults to 1600.

Text lines are a secondary input. A Python receiver prints them like this, and the board accepts the same text on `POST /api/ingest` with `Content-Type: text/plain`, or as a UDP datagram that is not a `GNSS` packet:

```text
100.109.182.59:8085 lat=28.25951433 lon=-82.28451367 alt=36.800 q=5 sv=12 hdop=0.59 cogt=nan sog_kmh=0.03
```

```bash
curl -s -X POST http://127.0.0.1:4173/api/ingest \
  -H "Authorization: Bearer $INGEST_TOKEN" \
  -H "Content-Type: text/plain" \
  --data-binary '100.109.182.59:8085 lat=28.25951433 lon=-82.28451367 alt=36.800 q=5 sv=12 hdop=0.59 cogt=nan sog_kmh=0.03'
```

An optional bridge forwards stdin, a TCP text stream, or binary UDP when the board should not bind the port itself. Do not run it on 8085 while the board or the Python receiver is listening.

```bash
INGEST_TOKEN=choose-a-long-token node scripts/gnss-bridge.mjs --udp 0.0.0.0:8085
INGEST_TOKEN=choose-a-long-token node scripts/gnss-bridge.mjs --stdin
INGEST_TOKEN=choose-a-long-token node scripts/gnss-bridge.mjs --tcp 100.109.182.59:8085
```

`INGEST_URL` defaults to `http://127.0.0.1:4173/api/ingest`. `GNSS_UDP`, `GNSS_TCP`, and `GNSS_STDIN=1` select the same modes without flags. `GNSS_TCP_REQUEST` is written once after a TCP connect. The UDP bridge posts each datagram as `application/octet-stream` and sends the source address in `x-gnss-from`.

## RTK

Post fixes to `/api/ingest` with `source` set to `rtk`. Latitude, longitude, quality, satellites, and NTRIP status render in the reading pane and on the map.

If the receiver already has an HTTP status URL, set `RTK_STATUS_URL`. `RTK_STATUS_TOKEN` is sent as a bearer token when it is set. The poller reads `lat` / `latitude`, `lon` / `longitude`, `satellites`, `quality` / `fix`, and `ntrip`.

## Weather

```bash
WEATHER_LAT=28.2 WEATHER_LON=-82.4 npm start
```

Conditions come from Open-Meteo. No key. Leave the variables unset and this source stays quiet.

## MCP

Cursor can read the board and publish to it:

```json
{
  "mcpServers": {
    "signal-board": {
      "command": "node",
      "args": ["/absolute/path/to/Grok-Dashboard/src/mcp.js"],
      "env": {
        "INGEST_TOKEN": "choose-a-long-token",
        "PORT": "4173"
      }
    }
  }
}
```

If the board is already running, the MCP process attaches to it. Otherwise it starts the board and keeps stdio for the tools.

Tools:

- `list_sources` — each bot and whether it is live, stale, down, or still a sample
- `recent_signals` — live readings, optionally one source
- `publish_signal` — file a reading

## What is stored

Readings live in Postgres when `DATABASE_URL` is set, and in a local PGlite database under `data/` otherwise. Sample rows are replaced per source as soon as that source sends something real. Each source keeps its newest 100 live rows.
