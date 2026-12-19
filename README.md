# Robot Dashboard

Live dashboard for:

- RTK / GNSS position via binary UDP packets (magic `GNSS`)
- BNO055 orientation via binary UDP packets (magic `BNO0`)
- 3 motor controls (sliders −180° to +180°) via MQTT publish to `/ROBOT/S/1`, `/ROBOT/S/2`, `/ROBOT/S/3`
- Encoder feedback from MQTT topics `/ROBOT/MS/1` etc.

## Packet formats (decoded in server.js)

- **GNSS**: `<4sBBBBHHddddddddd` — lat, lon, alt, quality, satellites, HDOP, COG, speed, etc.
- **BNO055**: `<4sBBBBBBHddddddddd` — heading, quaternion, roll, pitch, calibration bytes.

These match the Python listeners you provided (`mygpstest.py` and `bno055_listen.py`).

## Ports

The dashboard **binds** to local UDP ports (the RPi sends to these):

- GNSS/RTK: **8086** (from `mygpstest.py`)
- BNO055: **8085** (from `bno055_listen.py`)

Change `GNSS_LISTEN_PORT` and `BNO_LISTEN_PORT` at the top of `server.js` if your RPi is configured differently.

## MQTT Broker

Assumes Mosquitto (or compatible) at `209.133.208.58:1883`.

## Setup

```bash
npm install
npm start
```

Open http://localhost:3000. On the operator host, start with `PORT=3010 npm start` and open http://209.133.208.58:3010.

## Cameras

The page does not embed the camera addresses. The dashboard server opens them and serves both pictures to the browser.

- Pi camera WebRTC (`PI_CAM_UPSTREAM`): `http://100.109.182.59:8889/picam`. The server opens that reader from the dashboard host, follows the camera redirect to `/picam/`, and plays H264 at `/cam/picam/live`.
- Logitech C920 WebRTC (`C920_UPSTREAM`): `http://100.109.182.59:8889/c920`. The server opens that reader from the dashboard host, follows the camera redirect to `/c920/`, and plays H264 at `/cam/c920/live`.

Both panes start when the page opens. The machine running the dashboard (for the operator page, `PORT=3010`) must be able to open both URLs. A browser that can only reach the dashboard host does not need a route to the Pi. Unset an old `C920_UPSTREAM` of `http://100.109.182.59:8765/` and an old `PI_CAM_UPSTREAM` that still lists a LAN reader, or those values replace the defaults.

## Notes

- Binary packets are decoded and both a human-readable string and a parsed object are sent to the frontend.
- Slider changes are debounced and published to `/ROBOT/S/N`.
- Encoder values appear under each slider as they arrive on `/ROBOT/MS/N`.
- If the MQTT broker requires authentication, add `username` / `password` to the `mqtt.connect` options in `server.js`.
