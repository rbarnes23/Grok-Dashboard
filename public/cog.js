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
  // Round to a tenth of a second, then carry, so 59.96s is the next minute and not :60.
  const millis = ((Math.round(sod * 10) % 864000) + 864000) % 864000;
  const tenths = millis % 10;
  let whole = Math.floor(millis / 10);
  const seconds = whole % 60;
  whole = Math.floor(whole / 60);
  const minutes = whole % 60;
  const hours = Math.floor(whole / 60);
  const secondText = tenths
    ? `${String(seconds).padStart(2, "0")}.${tenths}`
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

function courseField(payload) {
  const reported = Boolean(payload)
    && (Object.prototype.hasOwnProperty.call(payload, "cog")
      || Object.prototype.hasOwnProperty.call(payload, "cogt"));
  return {
    reported,
    cog: normalizeCog(payload?.cog ?? payload?.cogt),
  };
}

export function latestCog(signals) {
  const rows = signals || [];
  let position = null;
  let positionIndex = -1;
  for (let index = 0; index < rows.length; index += 1) {
    const signal = rows[index];
    if (!signal || signal.sample || signal.sourceId !== "rtk") continue;
    const lat = coord(signal.payload?.lat, -90, 90);
    const lon = coord(signal.payload?.lon, -180, 180);
    if (lat == null || lon == null) continue;
    position = signal;
    positionIndex = index;
    break;
  }
  if (!position) return null;
  const own = courseField(position.payload);
  let cog = own.cog;
  let cogHeld = Boolean(position.payload?.cogHeld) && cog != null;
  if (cog == null) {
    for (let index = positionIndex + 1; index < rows.length; index += 1) {
      const signal = rows[index];
      if (!signal || signal.sample || signal.sourceId !== "rtk") continue;
      const older = courseField(signal.payload);
      if (older.cog == null) continue;
      cog = older.cog;
      cogHeld = true;
      break;
    }
  }
  const satellites = finite(position.payload?.satellites ?? position.payload?.sv);
  const qualityCode = finite(position.payload?.qualityCode ?? position.payload?.q);
  return {
    lat: coord(position.payload?.lat, -90, 90),
    lon: coord(position.payload?.lon, -180, 180),
    alt: finite(position.payload?.alt ?? position.payload?.altitude),
    quality: position.payload?.quality ?? null,
    qualityCode: qualityCode == null ? null : qualityCode,
    satellites: satellites == null ? null : satellites,
    hdop: finite(position.payload?.hdop),
    cog,
    cogHeld,
    cogReported: own.reported,
    speedKmh: finite(position.payload?.speedKmh ?? position.payload?.sog_kmh),
    sep: finite(position.payload?.sep),
    diffAge: finite(position.payload?.diffAge ?? position.payload?.diff_age),
    utcSod: finite(position.payload?.utcSod ?? position.payload?.utc_sod),
    ver: finite(position.payload?.ver),
    flags: finite(position.payload?.flags),
    station: finite(position.payload?.station),
    reserved: finite(position.payload?.reserved),
    host: position.payload?.host || "",
    updatedAt: position.updatedAt || null,
  };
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
    note = reading.cogReported ? "cogt was nan, and there is no heading yet." : "";
  } else if (reading.cogHeld && reading.cogReported) {
    cog = `${trimNumber(reading.cog, 1)}° held`;
    note = "cogt was nan, so this is the last heading.";
  } else if (reading.cogHeld) {
    cog = `${trimNumber(reading.cog, 1)}° held`;
    note = "Last heading.";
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
