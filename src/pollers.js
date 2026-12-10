import { markSource, publishSignal } from "./store.js";

const CAMERA_URL = "PI_CAMERAS_BASE_URL";
const CAMERA_TOKEN = "PI_CAMERAS_TOKEN";

export function weatherLabel(code) {
  const n = Number(code);
  if (!Number.isFinite(n)) return "Weather";
  if (n === 0) return "Clear";
  if (n <= 3) return "Cloudy";
  if (n <= 49) return "Fog";
  if (n <= 59) return "Drizzle";
  if (n <= 69) return "Rain";
  if (n <= 79) return "Snow";
  if (n <= 84) return "Showers";
  if (n <= 94) return "Snow showers";
  return "Thunderstorm";
}

function coord(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function httpUrl(value, { stripQuery = false } = {}) {
  let url;
  try {
    url = new URL(String(value || "").trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  if (stripQuery) url.search = "";
  return url;
}

async function readJson(response) {
  const text = await response.text();
  if (text.length > 65_536) throw new Error("Response was too large.");
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Response was not JSON.");
  }
}

async function getJson(fetchImpl, url, headers) {
  const response = await fetchImpl(url, {
    headers,
    redirect: "manual",
    signal: AbortSignal.timeout(4000),
  });
  if (response.status >= 300 && response.status < 400) {
    throw new Error(`Refused a redirect (${response.status}).`);
  }
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readJson(response);
}

function cameraSignal(camera, streams) {
  const id = String(camera.id || camera.kind || "camera");
  const stream = streams.find((row) => row && row.camera === id);
  const streaming = Boolean(camera.streaming || (stream && stream.alive !== false));
  const width = stream?.width;
  const height = stream?.height;
  const fps = stream?.fps_actual ?? stream?.fps;
  const parts = [];
  if (width && height) parts.push(`${width}×${height}`);
  if (fps != null) parts.push(`${fps} fps`);
  if (stream?.age_ms != null) parts.push(`frame ${stream.age_ms} ms old`);
  if (stream?.preset) parts.push(String(stream.preset));
  return {
    source: "visionbot",
    title: `${id} ${streaming ? "streaming" : "idle"}`,
    body: parts.join(" · ") || (streaming ? "Stream is up." : "Listed, no stream running."),
    level: stream && stream.alive === false ? "warn" : "info",
    payload: {
      camera: id,
      kind: camera.kind || "",
      streaming,
      preset: stream?.preset || "",
      width: width ?? null,
      height: height ?? null,
      fps: fps ?? null,
      ageMs: stream?.age_ms ?? null,
      viewers: stream?.viewers ?? 0,
    },
  };
}

function positionSignal(json, source) {
  if (typeof json === "string") {
    return {
      source,
      title: "NMEA sentence",
      body: json.replace(/\s+/g, " ").trim().slice(0, 240),
      level: "info",
      payload: { sentence: json.slice(0, 500) },
    };
  }
  const lat = json.lat ?? json.latitude ?? json.position?.lat ?? json.position?.latitude;
  const lon = json.lon ?? json.lng ?? json.longitude ?? json.position?.lon ?? json.position?.longitude;
  const satellites = json.satellites ?? json.sats ?? json.num_sats ?? json.satelliteCount;
  const quality = json.quality ?? json.fix ?? json.fix_quality ?? json.fixQuality;
  const ntrip = json.ntrip ?? json.ntrip_status ?? json.ntripStatus;
  const parts = [];
  if (satellites != null) parts.push(`${satellites} satellites`);
  if (ntrip != null && ntrip !== "") parts.push(`NTRIP ${ntrip}`);
  const title = quality != null && quality !== "" ? `Fix ${quality}` : "GNSS update";
  return {
    source,
    title: String(title).slice(0, 160),
    body: parts.join(" · ") || "Position update",
    level: "info",
    payload: {
      lat: lat ?? null,
      lon: lon ?? null,
      satellites: satellites ?? null,
      quality: quality ?? null,
      ntrip: ntrip ?? null,
      altitude: json.alt ?? json.altitude ?? null,
    },
  };
}

async function pollCameras(env, fetchImpl) {
  const base = httpUrl(env[CAMERA_URL], { stripQuery: true });
  if (!base) {
    if (String(env[CAMERA_URL] || "").trim()) {
      await markSource("visionbot", { status: "offline", error: "PI_CAMERAS_BASE_URL is not an http(s) URL." });
    }
    return;
  }
  const headers = { accept: "application/json" };
  const token = String(env[CAMERA_TOKEN] || "").trim();
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const listed = await getJson(fetchImpl, new URL("/api/cameras", base), headers);
    const cameras = Array.isArray(listed?.cameras) ? listed.cameras : [];
    const streams = Array.isArray(listed?.streams) ? listed.streams : [];
    if (cameras.length === 0) {
      await publishSignal({
        source: "visionbot",
        title: "No cameras reported",
        body: "The camera service answered, and the camera list was empty.",
        level: "warn",
        payload: { notes: Array.isArray(listed?.notes) ? listed.notes.slice(0, 4) : [] },
      });
      return;
    }
    for (const camera of cameras) {
      await publishSignal(cameraSignal(camera, streams));
    }
  } catch (error) {
    await markSource("visionbot", {
      status: "offline",
      error: error instanceof Error ? error.message : "Camera poll failed.",
    });
  }
}

async function pollRtk(env, fetchImpl) {
  const base = httpUrl(env.RTK_STATUS_URL);
  if (!base) {
    if (String(env.RTK_STATUS_URL || "").trim()) {
      await markSource("rtk", { status: "offline", error: "RTK_STATUS_URL is not an http(s) URL." });
    }
    return;
  }
  const headers = { accept: "application/json" };
  const token = String(env.RTK_STATUS_TOKEN || "").trim();
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const body = await getJson(fetchImpl, base, headers);
    await publishSignal(positionSignal(body, "rtk"));
  } catch (error) {
    await markSource("rtk", {
      status: "offline",
      error: error instanceof Error ? error.message : "RTK poll failed.",
    });
  }
}

async function pollWeather(env, fetchImpl) {
  const rawLat = String(env.WEATHER_LAT || "").trim();
  const rawLon = String(env.WEATHER_LON || "").trim();
  if (!rawLat && !rawLon) return;
  const lat = coord(rawLat, -90, 90);
  const lon = coord(rawLon, -180, 180);
  if (lat == null || lon == null) {
    await markSource("weather", { status: "offline", error: "WEATHER_LAT or WEATHER_LON is not a coordinate." });
    return;
  }
  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(lat));
  url.searchParams.set("longitude", String(lon));
  url.searchParams.set("current", "temperature_2m,weather_code,wind_speed_10m");
  url.searchParams.set("temperature_unit", "fahrenheit");
  url.searchParams.set("wind_speed_unit", "mph");
  url.searchParams.set("timezone", "America/New_York");
  try {
    const body = await getJson(fetchImpl, url, { accept: "application/json" });
    const current = body.current || {};
    const label = weatherLabel(current.weather_code);
    const temp = current.temperature_2m;
    const wind = current.wind_speed_10m;
    const parts = [];
    if (temp != null) parts.push(`${temp}°F`);
    if (wind != null) parts.push(`wind ${wind} mph`);
    await publishSignal({
      source: "weather",
      name: "Weather",
      kind: "external",
      title: label,
      body: parts.join(" · ") || label,
      level: "info",
      payload: {
        temperatureF: temp ?? null,
        windMph: wind ?? null,
        weatherCode: current.weather_code ?? null,
        observedAt: current.time || null,
      },
    });
  } catch (error) {
    await markSource("weather", {
      status: "offline",
      error: error instanceof Error ? error.message : "Weather poll failed.",
    });
  }
}

export async function pollOnce({ env = process.env, fetchImpl = globalThis.fetch } = {}) {
  await pollCameras(env, fetchImpl);
  await pollRtk(env, fetchImpl);
  await pollWeather(env, fetchImpl);
}

export function startPollers({ poll = pollOnce } = {}) {
  if (process.env.POLL === "0") return { async stop() {} };
  const ms = Math.max(5000, Number(process.env.POLL_MS) || 15000);
  let stopped = false;
  const inflight = new Set();
  const run = () => {
    if (stopped) return;
    const job = Promise.resolve()
      .then(() => poll())
      .catch((error) => {
        console.error("poll failed", error instanceof Error ? error.message : error);
      })
      .finally(() => inflight.delete(job));
    inflight.add(job);
  };
  const timer = setInterval(run, ms);
  timer.unref?.();
  run();
  return {
    async stop(timeoutMs = 8000) {
      stopped = true;
      clearInterval(timer);
      await Promise.race([
        Promise.allSettled([...inflight]),
        new Promise((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    },
  };
}
