function numberFrom(payload, keys) {
  for (const key of keys) {
    const value = Number(payload?.[key]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export function eulerReading(signal) {
  if (!signal || signal.sample || signal.sourceId !== "euler") return null;
  const payload = signal.payload || {};
  const roll = numberFrom(payload, ["roll"]);
  const pitch = numberFrom(payload, ["pitch"]);
  const yaw = numberFrom(payload, ["yaw"]);
  if (roll == null || pitch == null || yaw == null) return null;
  return {
    roll,
    pitch,
    yaw,
    updatedAt: signal.updatedAt || null,
  };
}

export function latestEuler(signals) {
  for (const signal of signals || []) {
    const reading = eulerReading(signal);
    if (reading) return reading;
  }
  return null;
}
