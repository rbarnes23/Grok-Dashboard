import { googleMapEmbed, googleMapLink, latestRtkFix } from "/map.js";

const STATUS = {
  online: "live",
  reported: "reported",
  stale: "stale",
  offline: "down",
  sample: "sample",
  idle: "quiet",
};

const STATE_LABEL = {
  online: "Live",
  reported: "Reported",
  stale: "Stale",
  offline: "Down",
  sample: "Sample",
  idle: "Quiet",
};

const KIND = {
  camera: "Cameras",
  gnss: "GNSS",
  voice: "Voice",
  agent: "Agents",
  external: "Outside",
  bot: "Bot",
  webhook: "Posted",
};

const zone = "America/New_York";
let board = null;
let sourceFilter = "all";
let selectedId = null;

const clock = document.querySelector("#clock");
const counts = document.querySelector("#counts");
const banner = document.querySelector("#banner");
const sourcesEl = document.querySelector("#sources");
const logEl = document.querySelector("#log");
const logNote = document.querySelector("#log-note");
const readingEl = document.querySelector("#reading-body");
const viewsEl = document.querySelector("#views");
const mapHost = document.querySelector("#map-host");
const mapNote = document.querySelector("#map-note");
const foot = document.querySelector("#foot");
let viewKey = "";
let mapKey = "";

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === "class") node.className = value;
    else node.setAttribute(key, String(value));
  }
  for (const child of children) {
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function when(value, withDate = false) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    weekday: withDate ? "short" : undefined,
    month: withDate ? "short" : undefined,
    day: withDate ? "numeric" : undefined,
    hour: "numeric",
    minute: "2-digit",
    second: withDate ? undefined : "2-digit",
    timeZoneName: withDate ? "short" : undefined,
  }).format(date);
}

function hemisphere(value, positive, negative) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return `${Math.abs(n).toFixed(5)}° ${n >= 0 ? positive : negative}`;
}

function sourceName(id) {
  return board?.sources.find((source) => source.id === id)?.name || id;
}

function visibleSignals() {
  const rows = board?.signals || [];
  if (sourceFilter === "all") return rows;
  return rows.filter((signal) => signal.sourceId === sourceFilter);
}

function renderClock() {
  clock.textContent = when(new Date().toISOString(), true);
}

function renderBanner() {
  if (!board || board.mode === "live") {
    banner.hidden = true;
    banner.textContent = "";
    return;
  }
  banner.hidden = false;
  banner.textContent = board.mode === "sample"
    ? "These rows are samples. A live poll or a bot post replaces the samples for that source."
    : "Some sources are still samples. A live reading replaces the samples for that source only.";
}

function renderCounts() {
  if (!board) {
    counts.textContent = "Loading";
    return;
  }
  const live = board.sources.filter((source) => source.status === "online").length;
  const reported = board.sources.filter((source) => source.status === "reported").length;
  const down = board.sources.filter((source) => source.status === "offline").length;
  const parts = [`${board.sources.length} sources`, `${live} live`];
  if (reported) parts.push(`${reported} reported`);
  if (down) parts.push(`${down} down`);
  if (board.mode !== "live") parts.push("samples showing");
  counts.textContent = parts.join(" · ");
}

function renderSources() {
  sourcesEl.replaceChildren();
  const all = el("button", {
    class: "source",
    type: "button",
    "aria-pressed": sourceFilter === "all" ? "true" : "false",
  }, [
    el("span", { class: "lamp" }),
    el("span", { class: "name" }, ["All sources"]),
    el("span", { class: "state" }, [String((board?.signals || []).length)]),
  ]);
  all.addEventListener("click", () => {
    sourceFilter = "all";
    render();
  });
  sourcesEl.append(all);
  for (const source of board?.sources || []) {
    const button = el("button", {
      class: "source",
      type: "button",
      "aria-pressed": sourceFilter === source.id ? "true" : "false",
    }, [
      el("span", { class: `lamp ${source.status}` }),
      el("span", { class: "name" }, [source.name]),
      el("span", { class: "state" }, [STATUS[source.status] || source.status]),
    ]);
    if (source.lastError && source.status === "offline") {
      button.append(el("span", { class: "hint" }, [source.lastError]));
    }
    button.addEventListener("click", () => {
      sourceFilter = source.id;
      render();
    });
    sourcesEl.append(button);
  }
}

function renderLog() {
  const rows = visibleSignals();
  const active = board?.sources.find((source) => source.id === sourceFilter);
  logNote.textContent = active ? active.name : "Newest first";
  logEl.replaceChildren();
  if (rows.length === 0) {
    logEl.append(el("p", { class: "empty" }, ["Nothing in this source yet."]));
    return;
  }
  if (!rows.some((row) => row.id === selectedId)) selectedId = rows[0].id;
  for (const signal of rows) {
    const tags = [];
    if (signal.sample) tags.push(el("span", { class: "tag sample" }, ["Sample"]));
    if (signal.level === "warn") tags.push(el("span", { class: "tag warn" }, ["Warn"]));
    if (signal.level === "alert") tags.push(el("span", { class: "tag alert" }, ["Alert"]));
    const button = el("button", {
      class: `log-row ${signal.level === "info" ? "" : signal.level}`.trim(),
      type: "button",
      "aria-pressed": signal.id === selectedId ? "true" : "false",
    }, [
      el("span", { class: "when" }, [when(signal.updatedAt)]),
      el("span", {}, [
        el("span", { class: "meta" }, [sourceName(signal.sourceId)]),
        document.createTextNode(" "),
        ...tags,
        el("span", { class: "title" }, [signal.title]),
        el("span", { class: "excerpt" }, [signal.body]),
      ]),
    ]);
    button.addEventListener("click", () => {
      selectedId = signal.id;
      render();
    });
    logEl.append(button);
  }
}

function addFact(parent, label, value) {
  if (value == null || value === "") return;
  parent.append(el("span", {}, [label]), el("b", {}, [String(value)]));
}

function renderReading() {
  const signal = visibleSignals().find((row) => row.id === selectedId);
  readingEl.replaceChildren();
  if (!signal) {
    readingEl.append(el("p", { class: "empty" }, ["Select a row."]));
    return;
  }
  const source = board.sources.find((row) => row.id === signal.sourceId);
  const state = signal.sample ? "Sample" : (STATE_LABEL[source?.status] || "Live");
  const kicker = [source?.name || signal.sourceId, KIND[source?.kind] || "", state]
    .filter(Boolean)
    .join(" · ");
  readingEl.append(el("p", { class: "reading-kicker" }, [kicker]));
  readingEl.append(el("h3", {}, [signal.title]));
  readingEl.append(el("p", { class: "reading-body" }, [signal.body || "No detail."]));
  readingEl.append(el("p", { class: "meta" }, [
    `Updated ${when(signal.updatedAt, true)}`,
  ]));

  const payload = signal.payload || {};
  const lat = hemisphere(payload.lat, "N", "S");
  const lon = hemisphere(payload.lon, "E", "W");
  if (lat || lon || payload.temperatureF != null) {
    const fix = el("div", { class: "fix" });
    addFact(fix, "Latitude", lat);
    addFact(fix, "Longitude", lon);
    addFact(fix, "Altitude", payload.altitude);
    addFact(fix, "Quality", payload.quality);
    addFact(fix, "Satellites", payload.satellites);
    addFact(fix, "NTRIP", payload.ntrip);
    addFact(fix, "Temperature", payload.temperatureF != null ? `${payload.temperatureF} °F` : null);
    addFact(fix, "Wind", payload.windMph != null ? `${payload.windMph} mph` : null);
    readingEl.append(fix);
  }

  const skip = new Set(["lat", "lon", "altitude", "quality", "satellites", "ntrip", "temperatureF", "windMph", "sample"]);
  const entries = Object.entries(payload).filter(([key, value]) => !skip.has(key) && value != null && value !== "");
  if (entries.length) {
    const list = el("dl", { class: "payload" });
    for (const [key, value] of entries) {
      const shown = typeof value === "object" ? JSON.stringify(value) : String(value);
      list.append(el("dt", {}, [key]), el("dd", {}, [shown]));
    }
    readingEl.append(list);
  }
  if (source?.summary) {
    readingEl.append(el("p", { class: "meta" }, [source.summary]));
  }
}

function renderMap() {
  const fix = latestRtkFix(board?.signals || []);
  if (!fix) {
    mapKey = "";
    mapNote.textContent = "Waiting for a fix";
    if (mapHost.dataset.state === "empty") return;
    mapHost.dataset.state = "empty";
    mapHost.replaceChildren(el("p", { class: "map-empty" }, [
      "No RTK position yet. The map updates when the RTK bot posts a latitude and longitude.",
    ]));
    return;
  }
  const key = `${fix.lat.toFixed(6)},${fix.lon.toFixed(6)}`;
  const detail = [key];
  if (fix.quality != null && fix.quality !== "") detail.push(String(fix.quality));
  if (fix.satellites != null && fix.satellites !== "") detail.push(`${fix.satellites} sats`);
  mapNote.textContent = detail.join(" · ");
  if (key === mapKey && mapHost.dataset.state === "map") return;
  mapKey = key;
  mapHost.dataset.state = "map";
  const src = googleMapEmbed(fix.lat, fix.lon);
  const href = googleMapLink(fix.lat, fix.lon);
  mapHost.replaceChildren(
    el("iframe", {
      class: "map-canvas",
      src,
      title: `RTK position ${key}`,
      loading: "eager",
      referrerpolicy: "no-referrer-when-downgrade",
    }),
    el("p", { class: "map-open" }, [
      el("a", { href, target: "_blank", rel: "noopener noreferrer" }, ["Open in Google Maps"]),
    ]),
  );
}

function renderViews() {
  const views = board?.views || [];
  const key = views.map((view) => `${view.label}\n${view.url}`).join("|");
  if (key === viewKey && viewsEl.childElementCount === views.length) return;
  viewKey = key;
  viewsEl.replaceChildren();
  for (const view of views) {
    if (!/^https?:\/\//i.test(view.url)) continue;
    const open = el("a", { href: view.url, target: "_blank", rel: "noopener noreferrer" }, ["Open"]);
    const frame = el("iframe", {
      class: "browser-frame",
      src: view.url,
      title: view.label,
      loading: "lazy",
      referrerpolicy: "no-referrer",
    });
    viewsEl.append(el("article", { class: "browser" }, [
      el("div", { class: "browser-bar" }, [
        el("span", {}, [view.label]),
        open,
      ]),
      frame,
    ]));
  }
}

function renderFoot() {
  const ingest = board?.ingestEnabled
    ? "Ingest is on."
    : "Ingest is off until INGEST_TOKEN is set.";
  foot.replaceChildren(
    el("p", {}, [
      ingest,
      " Bots post JSON to ",
      el("code", {}, ["POST /api/ingest"]),
      ". The title is the slot: the same title refreshes that row, and a new title keeps history. Camera polls use PI_CAMERAS_BASE_URL. A receiver can post here, or set RTK_STATUS_URL. Course over ground is at /cog and reads UDP when COG_UDP_PORT is set. Weather uses WEATHER_LAT and WEATHER_LON.",
    ]),
  );
}

function render() {
  renderClock();
  renderBanner();
  renderCounts();
  renderSources();
  renderMap();
  renderLog();
  renderReading();
  renderViews();
  renderFoot();
}

async function load() {
  const response = await fetch("/api/board", { cache: "no-store" });
  if (!response.ok) throw new Error("board");
  board = await response.json();
  render();
}

renderClock();
setInterval(renderClock, 1000);
load().catch(() => {
  counts.textContent = "Board unavailable";
});
setInterval(() => {
  load().catch(() => {
    counts.textContent = "Board unavailable";
  });
}, 5000);
