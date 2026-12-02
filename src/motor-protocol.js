// Slider commands are degrees in [-180, 180]. The broker example publishes
// a plain decimal string, e.g. mosquitto_pub ... -m "180".

export function formatCommand(position) {
  if (typeof position !== "number" || !Number.isFinite(position)) return null;
  const rounded = Math.round(position * 10) / 10;
  if (rounded < -180 || rounded > 180) return null;
  const payload = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  return { position: rounded, payload };
}

// Encoder readings can fall outside the slider. Fold them onto (-180, 180]
// and keep an exact -180, which is a real end of the slider.
export function wrap180(degrees) {
  if (typeof degrees !== "number" || !Number.isFinite(degrees)) return null;
  let wrapped = degrees % 360;
  if (wrapped > 180) wrapped -= 360;
  if (wrapped < -180) wrapped += 360;
  return Math.round(wrapped * 10) / 10;
}

// Motor n commands /ROBOT/S/n and reports its encoder on /ROBOT/MS/n.
export function motorList(count = 3) {
  if (!Number.isInteger(count) || count < 1 || count > 8) return null;
  return Array.from({ length: count }, (_, index) => {
    const id = index + 1;
    return {
      id,
      commandTopic: `/ROBOT/S/${id}`,
      feedbackTopic: `/ROBOT/MS/${id}`,
    };
  });
}

export function parseEncoder(payload) {
  const text = Buffer.isBuffer(payload) ? payload.toString("utf8") : String(payload ?? "");
  const trimmed = text.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) return null;
  const raw = Number(trimmed);
  if (!Number.isFinite(raw)) return null;
  // The magnetic encoder reports 180° behind the slider.
  const position = wrap180(raw + 180);
  if (position === null) return null;
  return { raw, position };
}
