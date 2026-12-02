function numberFrom(payload, keys) {
  for (const key of keys) {
    const value = Number(payload?.[key]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export function bmp280Reading(signal) {
  if (!signal || signal.sample || signal.sourceId !== "bmp280") return null;
  const payload = signal.payload || {};
  let tempC = numberFrom(payload, ["temperatureC", "tempC", "temp_c"]);
  let tempF = numberFrom(payload, ["temperatureF", "tempF", "temp_f"]);
  if (tempC == null && tempF == null) {
    const raw = numberFrom(payload, ["temperature", "temp"]);
    if (raw != null) tempC = raw;
  }
  if (tempC == null && tempF != null) tempC = (tempF - 32) * 5 / 9;
  if (tempF == null && tempC != null) tempF = tempC * 9 / 5 + 32;

  let pressureHpa = numberFrom(payload, ["pressureHpa", "pressure_hpa", "hPa", "hpa"]);
  const pascals = numberFrom(payload, ["pressurePa", "pressure_pa"]);
  if (pressureHpa == null && pascals != null) pressureHpa = pascals / 100;
  if (pressureHpa == null) {
    const raw = numberFrom(payload, ["pressure", "press"]);
    if (raw != null) pressureHpa = raw > 2000 ? raw / 100 : raw;
  }

  let altitudeM = numberFrom(payload, ["altitudeM", "altitude_m", "altM"]);
  let altitudeFt = numberFrom(payload, ["altitudeFt", "altitude_ft"]);
  if (altitudeM == null) {
    const raw = numberFrom(payload, ["altitude", "alt"]);
    if (raw != null) altitudeM = raw;
  }
  if (altitudeM == null && altitudeFt != null) altitudeM = altitudeFt / 3.28084;
  if (altitudeFt == null && altitudeM != null) altitudeFt = altitudeM * 3.28084;

  if (tempC == null && pressureHpa == null && altitudeM == null) return null;
  return {
    tempC,
    tempF,
    pressureHpa,
    altitudeM,
    altitudeFt,
    updatedAt: signal.updatedAt || null,
  };
}

export function latestBmp280(signals) {
  for (const signal of signals || []) {
    const reading = bmp280Reading(signal);
    if (reading) return reading;
  }
  return null;
}
