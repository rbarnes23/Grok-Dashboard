import { cogReadout, latestCog, markerPresentation } from "/cog.js";

const mapEl = document.querySelector("#cog-map");
const wait = document.querySelector("#cog-wait");
const noteEl = document.querySelector("#cog-note");
const whenEl = document.querySelector("#cog-when");
const fields = {
  lat: document.querySelector("#cog-lat"),
  lon: document.querySelector("#cog-lon"),
  alt: document.querySelector("#cog-alt"),
  sep: document.querySelector("#cog-sep"),
  quality: document.querySelector("#cog-fix"),
  satellites: document.querySelector("#cog-sv"),
  hdop: document.querySelector("#cog-hdop"),
  diffAge: document.querySelector("#cog-diff"),
  cog: document.querySelector("#cog-cog"),
  speed: document.querySelector("#cog-speed"),
  utc: document.querySelector("#cog-utc"),
  ver: document.querySelector("#cog-ver"),
  flags: document.querySelector("#cog-flags"),
  station: document.querySelector("#cog-station"),
  reserved: document.querySelector("#cog-reserved"),
};

const ARROW_SVG = `<svg viewBox="0 0 48 48" width="48" height="48" aria-hidden="true"><path d="M24 4 L36 42 L24 32 L12 42 Z" fill="#e4b15a" stroke="#1a1408" stroke-width="2" stroke-linejoin="round"/></svg>`;
const DOT_SVG = `<svg viewBox="0 0 48 48" width="48" height="48" aria-hidden="true"><circle cx="24" cy="24" r="8" fill="#e4b15a" stroke="#1a1408" stroke-width="2"/></svg>`;

let mapsKey = "";
let mapProvider = "osm";
let engine = null;
let booting = null;
let shown = null;
let loading = false;

function when(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function fill(reading) {
  const view = cogReadout(reading);
  const row = view || {
    ...Object.fromEntries(Object.keys(fields).map((key) => [key, "—"])),
    note: "",
    host: "",
  };
  for (const [key, node] of Object.entries(fields)) node.textContent = row[key];
  noteEl.textContent = row.note;
  if (reading?.updatedAt) {
    const stamp = when(reading.updatedAt);
    whenEl.textContent = row.host ? `Updated ${stamp} · ${row.host}` : `Updated ${stamp}`;
  } else {
    whenEl.textContent = "";
  }
  wait.hidden = Boolean(reading);
}

function remember(presentation) {
  if (!presentation) {
    mapEl.dataset.lat = "";
    mapEl.dataset.lon = "";
    mapEl.dataset.shape = "";
    mapEl.dataset.rotation = "";
    mapEl.dataset.held = "";
    return;
  }
  mapEl.dataset.lat = String(presentation.lat);
  mapEl.dataset.lon = String(presentation.lon);
  mapEl.dataset.shape = presentation.shape;
  mapEl.dataset.rotation = presentation.rotation == null ? "" : String(presentation.rotation);
  mapEl.dataset.held = presentation.held ? "true" : "false";
}

function googleIcon(presentation) {
  if (presentation.shape === "arrow") {
    return {
      path: google.maps.SymbolPath.FORWARD_CLOSED_ARROW,
      scale: 7,
      rotation: presentation.rotation,
      fillColor: "#e4b15a",
      fillOpacity: 1,
      strokeColor: "#1a1408",
      strokeWeight: 1.5,
    };
  }
  return {
    path: google.maps.SymbolPath.CIRCLE,
    scale: 9,
    fillColor: "#e4b15a",
    fillOpacity: 1,
    strokeColor: "#1a1408",
    strokeWeight: 1.5,
  };
}

function leafletIcon(L, presentation) {
  if (presentation.shape === "arrow") {
    return L.divIcon({
      className: "cog-marker",
      html: `<div class="cog-arrow" style="transform:rotate(${presentation.rotation}deg)">${ARROW_SVG}</div>`,
      iconSize: [48, 48],
      iconAnchor: [24, 24],
    });
  }
  return L.divIcon({
    className: "cog-marker",
    html: `<div class="cog-dot">${DOT_SVG}</div>`,
    iconSize: [48, 48],
    iconAnchor: [24, 24],
  });
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.append(script);
  });
}

function loadGoogle(key) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Google Maps timed out")), 8000);
    globalThis.cogGoogleMapsReady = () => {
      clearTimeout(timer);
      resolve();
    };
    const script = document.createElement("script");
    script.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(key)}&callback=cogGoogleMapsReady`;
    script.async = true;
    script.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Google Maps failed to load"));
    };
    document.head.append(script);
  });
}

async function loadLeaflet() {
  if (globalThis.L) return globalThis.L;
  if (!document.querySelector("link[data-cog-leaflet]")) {
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
    css.dataset.cogLeaflet = "1";
    document.head.append(css);
  }
  await loadScript("https://unpkg.com/leaflet@1.9.4/dist/leaflet.js");
  if (!globalThis.L) throw new Error("Leaflet failed to load");
  return globalThis.L;
}

function move(map, latlng, zoom) {
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduce) map.setView(latlng, zoom, { animate: false });
  else map.panTo(latlng);
}

function bootGoogle(presentation) {
  mapEl.replaceChildren();
  const position = { lat: presentation.lat, lng: presentation.lon };
  const map = new google.maps.Map(mapEl, {
    center: position,
    zoom: 18,
    mapTypeId: "hybrid",
    gestureHandling: "greedy",
  });
  const marker = new google.maps.Marker({
    position,
    map,
    icon: googleIcon(presentation),
    title: "GNSS",
  });
  mapEl.dataset.engine = "google";
  return {
    update(next) {
      const position = { lat: next.lat, lng: next.lon };
      marker.setPosition(position);
      marker.setIcon(googleIcon(next));
      map.panTo(position);
    },
  };
}

function bootLeaflet(L, presentation) {
  mapEl.replaceChildren();
  const latlng = [presentation.lat, presentation.lon];
  const map = L.map(mapEl, { zoomControl: true }).setView(latlng, 18);
  const satellite = L.tileLayer(
    "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { attribution: "Tiles &copy; Esri", maxZoom: 20 },
  );
  const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap",
    maxZoom: 19,
  });
  osm.addTo(map);
  L.control.layers({ Map: osm, Satellite: satellite }, null, { collapsed: true }).addTo(map);
  const marker = L.marker(latlng, {
    icon: leafletIcon(L, presentation),
    keyboard: false,
    zIndexOffset: 600,
  }).addTo(map);
  const settle = () => map.invalidateSize();
  requestAnimationFrame(settle);
  setTimeout(settle, 250);
  mapEl.dataset.engine = "leaflet";
  mapEl.dataset.base = "osm";
  return {
    update(next) {
      const nextLatLng = [next.lat, next.lon];
      marker.setLatLng(nextLatLng);
      marker.setIcon(leafletIcon(L, next));
      move(map, nextLatLng, map.getZoom());
      requestAnimationFrame(settle);
    },
  };
}

async function boot(presentation) {
  if (mapProvider === "google" && mapsKey) {
    try {
      await loadGoogle(mapsKey);
      return bootGoogle(presentation);
    } catch (error) {
      console.error(error);
    }
  }
  const L = await loadLeaflet();
  return bootLeaflet(L, presentation);
}

function ensureMap(presentation) {
  if (engine) return Promise.resolve(engine);
  if (!booting) {
    booting = boot(presentation)
      .then((created) => {
        engine = created;
        return created;
      })
      .finally(() => {
        booting = null;
      });
  }
  return booting;
}

function showMapError() {
  mapEl.dataset.map = "unavailable";
  if (mapEl.dataset.engine) return;
  mapEl.replaceChildren();
  const message = document.createElement("p");
  message.className = "cog-map-empty";
  message.textContent = "Map library did not load. The fix is in the readout.";
  mapEl.append(message);
}

async function show(reading) {
  fill(reading);
  const presentation = markerPresentation(reading);
  shown = presentation;
  remember(presentation);
  if (!presentation) return;
  try {
    const map = await ensureMap(presentation);
    if (shown) map.update(shown);
  } catch (error) {
    console.error(error);
    showMapError();
  }
}

async function loadConfig() {
  try {
    const response = await fetch("/api/config", { cache: "no-store" });
    if (!response.ok) return;
    const body = await response.json();
    mapProvider = body.mapProvider === "google" ? "google" : "osm";
    mapsKey = mapProvider === "google" ? String(body.googleMapsKey || "") : "";
  } catch {
    mapProvider = "osm";
    mapsKey = "";
  }
}

async function load() {
  if (loading) return;
  loading = true;
  try {
    const response = await fetch("/api/board", { cache: "no-store" });
    if (!response.ok) throw new Error("board");
    const board = await response.json();
    await show(latestCog(board.signals));
  } finally {
    loading = false;
  }
}

await loadConfig();
load().catch(() => {
  wait.hidden = false;
  wait.textContent = "Course page unavailable.";
});
setInterval(() => {
  load().catch(() => {});
}, 1000);
