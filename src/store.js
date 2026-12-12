import { randomUUID } from "node:crypto";
import { iso, sql, withDb } from "./db.js";
import { browserViews } from "./views.js";

const LEVELS = new Set(["info", "warn", "alert"]);
const KINDS = new Set(["camera", "gnss", "voice", "agent", "external", "bot", "webhook"]);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SOURCE_LIMIT = 40;
const SIGNAL_LIMIT = 100;

function freshMs() {
  const n = Number(process.env.FRESH_MS);
  return Number.isFinite(n) && n >= 0 ? n : 120_000;
}

export const CATALOG = [
  {
    id: "visionbot",
    name: "VisionBot",
    kind: "camera",
    summary: "Raspberry Pi cameras. The C920 webcam and the CSI module report through pi-cameras.",
  },
  {
    id: "rtk",
    name: "RTK GNSS",
    kind: "gnss",
    summary: "Receiver fix, satellite count, and NTRIP caster status.",
  },
  {
    id: "alexa",
    name: "Alexa",
    kind: "voice",
    summary: "Spoken commands and device results posted by the Alexa bot.",
  },
  {
    id: "agents",
    name: "Grok agents",
    kind: "agent",
    summary: "Notes and results other bots choose to publish.",
  },
  {
    id: "weather",
    name: "Weather",
    kind: "external",
    summary: "Nearby conditions from Open-Meteo when latitude and longitude are set.",
  },
  {
    id: "bmp280",
    name: "BMP280",
    kind: "bot",
    summary: "Temperature, barometric pressure, and altitude from the BMP280.",
  },
  {
    id: "euler",
    name: "BNO055",
    kind: "bot",
    summary: "Heading, roll, pitch, and quaternion from BNO055 orientation packets.",
  },
];

const CATALOG_IDS = new Set(CATALOG.map((source) => source.id));

const SAMPLES = [
  {
    id: "sample-visionbot-c920",
    source: "visionbot",
    title: "C920 has not reported",
    body: "Sample row. With PI_CAMERAS_BASE_URL set, this becomes the webcam preset, frame rate, and frame age.",
    payload: { camera: "c920", preset: "balanced", streaming: false, sample: true },
  },
  {
    id: "sample-visionbot-pi",
    source: "visionbot",
    title: "CSI camera has not reported",
    body: "Sample row. The Pi camera is listed beside the C920 once the camera service answers.",
    payload: { camera: "pi", preset: "detail", streaming: false, sample: true },
  },
  {
    id: "sample-rtk",
    source: "rtk",
    title: "No fix posted",
    body: "Sample row. A receiver post replaces this with fix quality, satellite count, and NTRIP status.",
    payload: { quality: null, satellites: null, ntrip: null, sample: true },
  },
  {
    id: "sample-alexa",
    source: "alexa",
    title: "No Alexa event posted",
    body: "Sample row. Device commands show up here when the Alexa bot posts them.",
    payload: { device: null, sample: true },
  },
  {
    id: "sample-agents",
    source: "agents",
    title: "No agent note posted",
    body: "Sample row. Other bots publish a title and a short reading with the ingest token or the MCP tool.",
    payload: { sample: true },
  },
  {
    id: "sample-bmp280",
    source: "bmp280",
    title: "No BMP280 reading posted",
    body: "Sample row. Temperature, pressure, and altitude show on the BMP280 page when a reading is posted.",
    payload: { sample: true },
  },
  {
    id: "sample-euler",
    source: "euler",
    title: "No attitude posted",
    body: "Sample row. A BNO055 orientation packet on UDP replaces this with heading, roll, pitch, and calibration.",
    payload: { sample: true },
  },
];

export function normalizeSourceId(value) {
  const id = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  if (!ID_RE.test(id)) {
    throw Object.assign(new Error("Source id must be 1–40 letters, numbers, or hyphens."), { status: 400 });
  }
  return id;
}

function cleanText(value, max, fallback = "") {
  const text = String(value ?? fallback).replace(/\s+/g, " ").trim();
  return text.slice(0, max);
}

function cleanPayload(value) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("Payload must be a JSON object."), { status: 400 });
  }
  const encoded = JSON.stringify(value);
  if (encoded.length > 8000) {
    throw Object.assign(new Error("Payload is too large."), { status: 400 });
  }
  return JSON.parse(encoded);
}

function rowSignal(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.payload || "{}");
  } catch {
    payload = {};
  }
  return {
    id: row.id,
    sourceId: row.source_id,
    title: row.title,
    body: row.body,
    level: row.level,
    payload,
    sample: Boolean(row.sample),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

export async function ensureCatalog() {
  return withDb(async () => {
  for (const source of CATALOG) {
    await sql(
      `insert into sources (id, name, kind, summary)
       values ($1, $2, $3, $4)
       on conflict (id) do update set
         name = excluded.name,
         kind = excluded.kind,
         summary = excluded.summary`,
      [source.id, source.name, source.kind, source.summary],
    );
  }
  const existing = await sql("select count(*)::int as count from signals");
  if (Number(existing[0]?.count) > 0) return;
  for (const sample of SAMPLES) {
    await sql(
      `insert into signals (id, source_id, title, body, level, payload, sample)
       values ($1, $2, $3, $4, 'info', $5, true)
       on conflict (id) do nothing`,
      [sample.id, sample.source, sample.title, sample.body, JSON.stringify(sample.payload)],
    );
  }
  for (const id of new Set(SAMPLES.map((sample) => sample.source))) {
    await sql(
      `update sources set status = 'sample' where id = $1 and status = 'idle'`,
      [id],
    );
  }
  });
}

async function ensureSource(input) {
  const id = normalizeSourceId(input.source);
  const existing = await sql("select id from sources where id = $1", [id]);
  if (existing.length === 0) {
    const count = await sql("select count(*)::int as count from sources");
    if (Number(count[0]?.count) >= SOURCE_LIMIT) {
      throw Object.assign(new Error("The board is at its source limit."), { status: 400 });
    }
    const kind = KINDS.has(input.kind) ? input.kind : "webhook";
    const name = cleanText(input.name, 80, id) || id;
    await sql(
      `insert into sources (id, name, kind, summary, status)
       values ($1, $2, $3, $4, 'idle')`,
      [id, name, kind, cleanText(input.summary, 240, "Posted by a bot.")],
    );
  } else if (!CATALOG_IDS.has(id)) {
    const name = cleanText(input.name, 80);
    const kind = KINDS.has(input.kind) ? input.kind : "";
    if (name || kind) {
      await sql(
        `update sources set
           name = case when $2 = '' then name else $2 end,
           kind = case when $3 = '' then kind else $3 end
         where id = $1`,
        [id, name, kind],
      );
    }
  }
  return id;
}

export async function publishSignal(input, { sample = false } = {}) {
  return withDb(async () => {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw Object.assign(new Error("Expected a JSON object."), { status: 400 });
  }
  const title = cleanText(input.title, 160);
  if (!title) throw Object.assign(new Error("A title is required."), { status: 400 });
  const body = cleanText(input.body, 2000);
  const level = LEVELS.has(input.level) ? input.level : "info";
  const payload = cleanPayload(input.payload);
  const sourceId = await ensureSource(input);

  if (!sample) {
    const latest = await sql(
      `select id from signals
       where source_id = $1 and sample = false and title = $2
       order by updated_at desc
       limit 1`,
      [sourceId, title],
    );
    if (latest.length === 1) {
      const updated = await sql(
        `update signals
         set body = $2, level = $3, payload = $4, updated_at = now()
         where id = $1
         returning id, source_id, title, body, level, payload, sample, created_at, updated_at`,
        [latest[0].id, body, level, JSON.stringify(payload)],
      );
      await sql(
        `update sources set status = 'online', last_seen = now(), last_error = '' where id = $1`,
        [sourceId],
      );
      return { created: false, signal: rowSignal(updated[0]) };
    }
  }

  const inserted = await sql(
    `insert into signals (id, source_id, title, body, level, payload, sample)
     values ($1, $2, $3, $4, $5, $6, $7)
     returning id, source_id, title, body, level, payload, sample, created_at, updated_at`,
    [randomUUID(), sourceId, title, body, level, JSON.stringify(payload), sample],
  );
  if (!sample) {
    await sql(
      `update sources set status = 'online', last_seen = now(), last_error = '' where id = $1`,
      [sourceId],
    );
    await sql(
      `delete from signals
       where source_id = $1 and sample = false and id not in (
         select id from signals
         where source_id = $1 and sample = false
         order by updated_at desc
         limit ${SIGNAL_LIMIT}
       )`,
      [sourceId],
    );
  }
  return { created: true, signal: rowSignal(inserted[0]) };
  });
}

export async function markSource(id, { status, error = "" }) {
  return withDb(async () => {
  const sourceId = normalizeSourceId(id);
  await sql(
    `update sources set
       status = $2,
       last_error = $3,
       last_seen = case when $2 = 'online' then now() else last_seen end
     where id = $1`,
    [sourceId, status, cleanText(error, 300)],
  );
  });
}

function presentStatus(row, hasLive) {
  if (row.status === "offline") return "offline";
  if (row.status === "online") {
    const seen = iso(row.last_seen);
    if (seen && Date.now() - new Date(seen).getTime() > freshMs()) return "reported";
    return "online";
  }
  if (!hasLive && row.status === "sample") return "sample";
  return row.status || "idle";
}

export async function board() {
  return withDb(async () => {
  const sources = await sql(
    `select id, name, kind, summary, status, last_seen, last_error from sources order by name`,
  );
  const signals = await sql(
    `select id, source_id, title, body, level, payload, sample, created_at, updated_at
     from signals
     where sample = false
        or not exists (
          select 1 from signals live
          where live.source_id = signals.source_id and live.sample = false
        )
     order by updated_at desc
     limit 80`,
  );
  const liveIds = new Set(
    (await sql("select distinct source_id from signals where sample = false")).map((row) => row.source_id),
  );
  const presentedSignals = signals.map(rowSignal);
  const presentedSources = sources.map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    summary: row.summary,
    status: presentStatus(row, liveIds.has(row.id)),
    lastSeen: iso(row.last_seen),
    lastError: row.last_error || "",
  }));
  const liveCount = presentedSignals.filter((signal) => !signal.sample).length;
  const sampleCount = presentedSignals.filter((signal) => signal.sample).length;
  let mode = "live";
  if (liveCount === 0) mode = "sample";
  else if (sampleCount > 0) mode = "mixed";
  return {
    now: new Date().toISOString(),
    mode,
    ingestEnabled: Boolean(process.env.INGEST_TOKEN),
    sources: presentedSources,
    signals: presentedSignals,
    views: browserViews(),
  };
  });
}

export async function recentSignals({ source, title, limit = 20 } = {}) {
  return withDb(async () => {
  const cap = Math.max(1, Math.min(50, Number(limit) || 20));
  const params = [];
  let where = "where sample = false";
  if (source) {
    params.push(normalizeSourceId(source));
    where += ` and source_id = $${params.length}`;
  }
  if (title) {
    params.push(cleanText(title, 160));
    where += ` and title = $${params.length}`;
  }
  params.push(cap);
  const rows = await sql(
    `select id, source_id, title, body, level, payload, sample, created_at, updated_at
     from signals ${where}
     order by updated_at desc
     limit $${params.length}`,
    params,
  );
  return rows.map(rowSignal);
  });
}
