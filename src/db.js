import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
let pool;
let local;

export function iso(value) {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export async function sql(text, params = []) {
  if (databaseUrl !== "") {
    pool ??= new pg.Pool({ connectionString: databaseUrl, max: 5 });
    return (await pool.query(text, params)).rows;
  }
  local ??= openLocal().catch((error) => {
    local = undefined;
    throw error;
  });
  return (await (await local).query(text, params)).rows;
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

export async function closeDb() {
  if (pool) {
    await pool.end();
    pool = undefined;
  }
  if (local) {
    const db = await local;
    local = undefined;
    await db.close();
  }
}
