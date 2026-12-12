function numberFrom(payload, keys) {
  for (const key of keys) {
    const raw = payload?.[key];
    if (raw == null || raw === "") continue;
    const value = Number(raw);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

function byteFrom(payload, keys) {
  for (const key of keys) {
    const value = payload?.[key];
    if (value == null || value === "") continue;
    const n = Number(value);
    if (Number.isInteger(n) && n >= 0 && n <= 255) return n;
  }
  return null;
}

export function eulerReading(signal) {
  if (!signal || signal.sample || signal.sourceId !== "euler") return null;
  const payload = signal.payload || {};
  const roll = numberFrom(payload, ["roll"]);
  const pitch = numberFrom(payload, ["pitch"]);
  const yaw = numberFrom(payload, ["yaw", "heading"]);
  const heading = numberFrom(payload, ["heading", "yaw"]);
  if (roll == null || pitch == null || yaw == null) return null;
  return {
    roll,
    pitch,
    yaw,
    heading,
    headingHeld: Boolean(payload.headingHeld),
    rollHeld: Boolean(payload.rollHeld),
    pitchHeld: Boolean(payload.pitchHeld),
    quatW: numberFrom(payload, ["quatW", "quat_w"]),
    quatX: numberFrom(payload, ["quatX", "quat_x"]),
    quatY: numberFrom(payload, ["quatY", "quat_y"]),
    quatZ: numberFrom(payload, ["quatZ", "quat_z"]),
    calSys: byteFrom(payload, ["calSys", "cal_sys"]),
    calGyro: byteFrom(payload, ["calGyro", "cal_gyro"]),
    calAccel: byteFrom(payload, ["calAccel", "cal_accel"]),
    calMag: byteFrom(payload, ["calMag", "cal_mag"]),
    updatedAt: signal.updatedAt || null,
  };
}

export function latestEuler(signals) {
  const rows = signals || [];
  const attitude = rows.find((signal) => signal && !signal.sample && signal.sourceId === "euler" && signal.title === "Attitude");
  if (attitude) return eulerReading(attitude);
  for (const signal of rows) {
    const reading = eulerReading(signal);
    if (reading) return reading;
  }
  return null;
}
