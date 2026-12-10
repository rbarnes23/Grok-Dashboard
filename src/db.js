import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
let pool;
let local;
let closing = null;
let acceptWrites = true;
let operations = 0;
let statements = 0;
let idleWaiters = [];

function busy() {
  return operations > 0 || statements > 0;
}

function settleIdle() {
  if (busy()) return;
  const waiters = idleWaiters;
  idleWaiters = [];
  for (const resolve of waiters) resolve();
}

function waitUntilIdle() {
  if (!busy()) return Promise.resolve();
  return new Promise((resolve) => {
    idleWaiters.push(resolve);
  });
}

export async function withDb(work) {
  if (!acceptWrites) {
    throw Object.assign(new Error("The database is closing."), { status: 503 });
  }
  operations += 1;
  try {
    return await work();
  } finally {
    operations -= 1;
    settleIdle();
  }
}

export function iso(value) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function sql(text, params = []) {
  if (!acceptWrites) {
    throw Object.assign(new Error("The database is closing."), { status: 503 });
  }
  statements += 1;
  try {
    if (databaseUrl !== "") {
      pool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
      return (await pool.query(text, params)).rows;
    }
    local ??= openLocal().catch((error) => {
      local = undefined;
      throw error;
    });
    return (await (await local).query(text, params)).rows;
  } finally {
    statements -= 1;
    settleIdle();
  }
}

async function openLocal() {
  const dir = process.env.BOARD_DATA_DIR?.trim() || path.join(root, "data");
  const db = new PGlite(dir);
  const migrationDir = path.join(root, "migrations");
  const files = (await readdir(migrationDir).catch(() => []))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of files) {
    await db.exec(await readFile(path.join(migrationDir, file), "utf8"));
  }
  return db;
}

const DB_CLOSE_MS = 20000;

export function closeDb() {
  if (closing) return closing;
  acceptWrites = false;
  closing = (async () => {
    let timer;
    const deadline = new Promise((resolve) => {
      timer = setTimeout(resolve, DB_CLOSE_MS);
    });
    await Promise.race([waitUntilIdle(), deadline]);
    clearTimeout(timer);
    try {
      if (pool) {
        const ending = pool;
        pool = undefined;
        await ending.end();
      }
      if (local) {
        const opening = local;
        const db = await opening;
        await db.close();
        local = undefined;
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
    }
  })();
  return closing;
}
