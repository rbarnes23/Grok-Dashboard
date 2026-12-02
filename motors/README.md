# Grok Dashboard

Three sliders move motors 1, 2, and 3 to a position between -180° and 180°, with each center at 0°.

Releasing a slider publishes that angle for its motor:

```bash
mosquitto_pub -h 209.133.208.58 -p 1883 -t "/ROBOT/S/1" -m "180"
mosquitto_pub -h 209.133.208.58 -p 1883 -t "/ROBOT/S/2" -m "90"
mosquitto_pub -h 209.133.208.58 -p 1883 -t "/ROBOT/S/3" -m "-45"
```

When a move finishes, that motor publishes its encoder reading on `/ROBOT/MS/1`, `/ROBOT/MS/2`, or `/ROBOT/MS/3`. Only that slider moves to the reading. Values outside -180° to 180° are wrapped back onto the dial (256.6° becomes -103.4°). A whole-degree slider cannot sit between degrees, so a reading like 177.7° sets the slider to 178° and the text keeps the exact encoder value.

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
| `MOTOR_COUNT` | `3` |
| `MQTT_USERNAME` | unset |
| `MQTT_PASSWORD` | unset |

Motor n sends `/ROBOT/S/n` and reads `/ROBOT/MS/n`. `MOTOR_COUNT=4` adds `/ROBOT/S/4`. Set `HOST=0.0.0.0` to open the page from another device. Anyone who can open it can move the motors.

```bash
npm test
```
