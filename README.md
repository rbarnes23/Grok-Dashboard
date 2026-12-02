# Grok Dashboard

A slider that moves motor 1 to a position between -180° and 180°, with the center at 0°.

Releasing the slider publishes that angle to the motor broker:

```bash
mosquitto_pub -h 209.133.208.58 -p 1883 -t "/ROBOT/S/1" -m "180"
```

When the move finishes, the motor publishes the encoder reading on `/ROBOT/MS/1`. The slider then moves to that reading. Values outside -180° to 180° are wrapped back onto the dial (256.6° becomes -103.4°). A whole-degree slider cannot sit between degrees, so a reading like 177.7° sets the slider to 178° and the text keeps the exact encoder value.

## Run

```bash
npm install
npm start
```

Open http://127.0.0.1:3000

| Variable | Default |
| --- | --- |
| `HOST` | `127.0.0.1` |
| `PORT` | `3000` |
| `MQTT_HOST` | `209.133.208.58` |
| `MQTT_PORT` | `1883` |
| `MQTT_COMMAND_TOPIC` | `/ROBOT/S/1` |
| `MQTT_FEEDBACK_TOPIC` | `/ROBOT/MS/1` |
| `MQTT_USERNAME` | unset |
| `MQTT_PASSWORD` | unset |

Set `HOST=0.0.0.0` to open the page from another device. Anyone who can open it can move the motor.

```bash
npm test
```
