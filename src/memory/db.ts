import { createRequire } from "node:module";
import type { Database as DatabaseType } from "better-sqlite3";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { getAgentDir } from "../utils/paths.js";
import { DB_FILE_NAME, executeSchema } from "./schema.js";

export type { Episode } from "./schema.js";
export type { DatabaseType };

/**
 * `better-sqlite3` ships a native binding, so it is loaded lazily (first
 * `openDatabase` call) rather than at module top level. A broken or missing
 * native build must fail only the commands that touch the episodic store —
 * every other command, including `--help`, keeps working. `schema.ts`
 * already imports the type only, and this module is the single runtime
 * importer, so deferring here covers the whole CLI.
 */
type DatabaseConstructor = new (
  path: string,
  options?: Record<string, unknown>,
) => DatabaseType;

let cachedConstructor: DatabaseConstructor | null = null;

function nativeBindingError(cause: unknown): Error {
  return new Error(
    "The memory store needs the better-sqlite3 native binding, which could not be loaded. " +
      "Run `pnpm rebuild better-sqlite3` (then `pnpm approve-builds` if prompted) and retry. " +
      "Commands that do not touch agent memory are unaffected.",
    { cause },
  );
}

function loadDatabaseConstructor(): DatabaseConstructor {
  if (!cachedConstructor) {
    let loaded: unknown;
    try {
      const require = createRequire(import.meta.url);
      loaded = require("better-sqlite3");
    } catch (err) {
      throw nativeBindingError(err);
    }
    const ctor = (loaded as { default?: DatabaseConstructor }).default ?? (loaded as DatabaseConstructor);
    // The binding itself loads on first construction, not on require
    // (`bindings()` runs inside the constructor), so probe it now: a broken
    // build must fail here with guidance, not deep inside a command.
    try {
      const probe = new ctor(":memory:");
      probe.close();
    } catch (err) {
      throw nativeBindingError(err);
    }
    cachedConstructor = ctor;
  }
  return cachedConstructor;
}

export interface DatabaseOptions {
  agentName: string;
  path?: string;
  inMemory?: boolean;
  /** Open the database without mutating it (no WAL/mkdir/schema DDL). */
  readonly?: boolean;
}

export function openDatabase(options: DatabaseOptions): DatabaseType {
  const dbPath = options.inMemory ? ":memory:" : (options.path ?? getDbPath(options.agentName));
  // Prove the native binding first: a broken/missing better-sqlite3 must fail
  // fast without leaving freshly mkdir'd agent directories behind.
  const Database = loadDatabaseConstructor();
  if (dbPath !== ":memory:" && !options.readonly) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath, options.readonly ? { readonly: true } : undefined);
  if (!options.readonly) {
    applyWalAndSchema(db);
  }
  return db;
}

export function getDbPath(agentName: string): string {
  return `${getAgentDir(agentName)}/${DB_FILE_NAME}`;
}

function applyWalAndSchema(db: DatabaseType): void {
  db.pragma("busy_timeout = 5000");
  try {
    db.pragma("journal_mode = WAL");
  } catch {
    // :memory: databases ignore WAL; safe to skip
  }
  db.pragma("foreign_keys = ON");
  db.pragma("synchronous = NORMAL");
  db.pragma("wal_autocheckpoint = 1000");
  executeSchema(db);
}