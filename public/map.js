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
