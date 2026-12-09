function coord(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function finite(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^nan$/i.test(value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function utcText(value) {
  const sod = finite(value);
  if (sod == null || sod < 0 || sod >= 86400) return sod == null ? "—" : `${trimNumber(sod, 3)} s`;
  const whole = Math.floor(sod + 1e-9);
  const frac = sod - whole;
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  const seconds = whole % 60;
  const secondText = frac > 0.0005
    ? (seconds + frac).toFixed(1).padStart(4, "0")
    : String(seconds).padStart(2, "0");
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${secondText} UTC`;
}

function meters(value) {
  return value == null ? "—" : `${trimNumber(value, 3)} m`;
}

function whole(value) {
  return value == null ? "—" : String(Math.round(Number(value)));
}

// Keep this in step with normalizeCog in src/gnss.js. 0 is north, null is no heading.
export function normalizeCog(value) {
  if (value == null || value === "") return null;
  if (typeof value === "string" && /^nan$/i.test(value.trim())) return null;
  const n = typeof value === "string" ? Number(value.trim()) : Number(value);
  if (!Number.isFinite(n)) return null;
  return ((n % 360) + 360) % 360;
}

export function trimNumber(value, digits) {
  const n = Number(value);
  if (!Number.isFinite(n)) return "";
  const text = n.toFixed(digits);
  if (!text.includes(".")) return text;
  return text.replace(/0+$/, "").replace(/\.$/, "");
}

function qualityText(reading) {
  const label = reading.quality == null || reading.quality === "" ? "" : String(reading.quality);
  const code = reading.qualityCode;
  if (label && code != null && !label.includes(String(code))) return `${label} (${code})`;
  if (label) return label;
  if (code != null) return String(code);
  return "—";
}

export function latestCog(signals) {
  for (const signal of signals || []) {
    if (!signal || signal.sample || signal.sourceId !== "rtk") continue;
    const lat = coord(signal.payload?.lat, -90, 90);
    const lon = coord(signal.payload?.lon, -180, 180);
    if (lat == null || lon == null) continue;
    const cog = normalizeCog(signal.payload?.cog ?? signal.payload?.cogt);
    const satellites = finite(signal.payload?.satellites ?? signal.payload?.sv);
    const qualityCode = finite(signal.payload?.qualityCode ?? signal.payload?.q);
    return {
      lat,
      lon,
      alt: finite(signal.payload?.alt ?? signal.payload?.altitude),
      quality: signal.payload?.quality ?? null,
      qualityCode: qualityCode == null ? null : qualityCode,
      satellites: satellites == null ? null : satellites,
      hdop: finite(signal.payload?.hdop),
      cog,
      cogHeld: Boolean(signal.payload?.cogHeld) && cog != null,
      speedKmh: finite(signal.payload?.speedKmh ?? signal.payload?.sog_kmh),
      sep: finite(signal.payload?.sep),
      diffAge: finite(signal.payload?.diffAge ?? signal.payload?.diff_age),
      utcSod: finite(signal.payload?.utcSod ?? signal.payload?.utc_sod),
      ver: finite(signal.payload?.ver),
      flags: finite(signal.payload?.flags),
      station: finite(signal.payload?.station),
      reserved: finite(signal.payload?.reserved),
      host: signal.payload?.host || "",
      updatedAt: signal.updatedAt || null,
    };
  }
  return null;
}

export function markerPresentation(reading) {
  if (!reading) return null;
  const rotation = reading.cog == null ? null : normalizeCog(reading.cog);
  return {
    lat: reading.lat,
    lon: reading.lon,
    rotation,
    shape: rotation == null ? "dot" : "arrow",
    held: Boolean(reading.cogHeld) && rotation != null,
  };
}

export function cogReadout(reading) {
  if (!reading) return null;
  let cog = "—";
  let note = "";
  if (reading.cog == null) {
    note = "cogt was nan, and there is no heading yet.";
  } else if (reading.cogHeld) {
    cog = `${trimNumber(reading.cog, 1)}° held`;
    note = "cogt was nan, so this is the last heading.";
  } else {
    cog = `${trimNumber(reading.cog, 1)}°`;
  }
  return {
    lat: reading.lat.toFixed(8),
    lon: reading.lon.toFixed(8),
    alt: meters(reading.alt),
    sep: meters(reading.sep),
    quality: qualityText(reading),
    satellites: reading.satellites == null ? "—" : String(reading.satellites),
    hdop: reading.hdop == null ? "—" : trimNumber(reading.hdop, 2),
    diffAge: reading.diffAge == null ? "—" : `${trimNumber(reading.diffAge, 2)} s`,
    cog,
    speed: reading.speedKmh == null ? "—" : `${trimNumber(reading.speedKmh, 2)} km/h`,
    utc: utcText(reading.utcSod),
    ver: whole(reading.ver),
    flags: whole(reading.flags),
    station: whole(reading.station),
    reserved: whole(reading.reserved),
    note,
    host: reading.host || "",
  };
}
