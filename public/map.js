function coord(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

export function latestRtkFix(signals) {
  for (const signal of signals || []) {
    if (!signal || signal.sample || signal.sourceId !== "rtk") continue;
    const lat = coord(signal.payload?.lat, -90, 90);
    const lon = coord(signal.payload?.lon, -180, 180);
    if (lat == null || lon == null) continue;
    return {
      lat,
      lon,
      quality: signal.payload?.quality ?? null,
      satellites: signal.payload?.satellites ?? null,
      ntrip: signal.payload?.ntrip ?? null,
      updatedAt: signal.updatedAt || null,
    };
  }
  return null;
}

export function googleMapEmbed(lat, lon) {
  const latitude = coord(lat, -90, 90);
  const longitude = coord(lon, -180, 180);
  if (latitude == null || longitude == null) return null;
  const q = `${latitude.toFixed(6)},${longitude.toFixed(6)}`;
  return `https://www.google.com/maps?q=${encodeURIComponent(q)}&z=18&output=embed`;
}

export function googleMapLink(lat, lon) {
  const latitude = coord(lat, -90, 90);
  const longitude = coord(lon, -180, 180);
  if (latitude == null || longitude == null) return null;
  const q = `${latitude.toFixed(6)},${longitude.toFixed(6)}`;
  return `https://www.google.com/maps?q=${encodeURIComponent(q)}`;
}
