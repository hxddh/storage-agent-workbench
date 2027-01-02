/**
 * Local state in one SQLite file (0600): connections with their secrets, settings, goals and the change
 * queue shared by the workbench, the CLI and the MCP server. Sessions stay as JSONL files.
 *
 * A damaged file is an error, never an empty configuration: nothing here recreates or resets it.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

const SCHEMA_VERSION = 70
const BUSY_MS = 8000
const SCHEMA = `
CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS connection (
  name TEXT PRIMARY KEY COLLATE NOCASE,
  position INTEGER NOT NULL,
  profile TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS change (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  status TEXT NOT NULL,
  owner TEXT,
  body TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS change_created ON change (created_at DESC);
CREATE TABLE IF NOT EXISTS goal (id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS bucket_fact (
  place TEXT NOT NULL, bucket TEXT NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (place, bucket)
) STRICT;
CREATE TABLE IF NOT EXISTS bucket_total (
  place TEXT NOT NULL, bucket TEXT NOT NULL, day TEXT NOT NULL,
  bytes INTEGER NOT NULL, objects INTEGER,
  PRIMARY KEY (place, bucket, day)
) STRICT;
CREATE TABLE IF NOT EXISTS listing (place TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS dismissal (
  place TEXT NOT NULL, bucket TEXT NOT NULL, code TEXT NOT NULL,
  PRIMARY KEY (place, bucket, code)
) STRICT;
`

export class StateError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'StateError'
  }
}

export function getHomeDir(): string {
  return process.env.SAGENT_HOME || join(homedir(), '.storage-agent')
}

export function getStatePath(): string {
  return join(getHomeDir(), 'state.db')
}

function loadSqlite(): typeof import('node:sqlite') {
  const emit = process.emitWarning
  // node:sqlite announces itself as experimental on load; that is noise for our users.
  process.emitWarning = ((warning: unknown, ...rest: unknown[]) => {
    if (!String(warning).includes('SQLite')) {
      ;(emit as (...args: unknown[]) => void).call(process, warning, ...rest)
    }
  }) as typeof process.emitWarning
  try {
    const mod = process.getBuiltinModule('node:sqlite')
    if (!mod)
      throw new StateError(
        'This runtime has no SQLite support. Node.js 22.16 or newer is required.',
      )
    return mod
  } finally {
    process.emitWarning = emit
  }
}

/**
 * Several programs can open a new file at the same moment. For this switch alone SQLite reports
 * "locked" at once instead of waiting for busy_timeout.
 */
function switchToWal(db: DatabaseSync): void {
  const until = Date.now() + BUSY_MS
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL')
      return
    } catch (err) {
      if (!/locked|busy/i.test(String(err)) || Date.now() > until) throw err
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20)
    }
  }
}

let open: { path: string; db: DatabaseSync } | null = null

export function getDb(): DatabaseSync {
  const path = getStatePath()
  if (open?.path === path && existsSync(path)) return open.db
  closeDb()
  mkdirSync(getHomeDir(), { recursive: true, mode: 0o700 })
  // The desktop app can have made our own folder first. One that a person chose keeps its rights.
  if (!process.env.SAGENT_HOME) {
    for (const dir of [getHomeDir(), join(getHomeDir(), 'sessions')]) {
      try {
        chmodSync(dir, 0o700)
      } catch {
        // It is not there yet, or belongs to someone else.
      }
    }
  }
  // Create it private first: SQLite gives the -wal and -shm files the same mode as the main file.
  closeSync(openSync(path, 'a', 0o600))
  try {
    chmodSync(path, 0o600)
  } catch {
    // Best-effort on filesystems that ignore POSIX modes.
  }
  const { DatabaseSync } = loadSqlite()
  const db = new DatabaseSync(path)
  try {
    db.exec(`PRAGMA busy_timeout = ${BUSY_MS}`)
    const version = Number(
      (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version,
    )
    if (version > SCHEMA_VERSION) {
      throw new StateError(
        `${path} was written by a newer version (schema ${version}). Update Storage Agent to open it.`,
      )
    }
    if (version < SCHEMA_VERSION) {
      switchToWal(db)
      db.exec(`BEGIN IMMEDIATE; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
    }
  } catch (err) {
    db.close()
    if (err instanceof StateError) throw err
    const reason = err instanceof Error ? err.message : String(err)
    throw new StateError(
      `Cannot open ${path}: ${reason}. It holds your connections and secrets, so it was left untouched. Restore it from a backup, or move it away to start over.`,
    )
  }
  open = { path, db }
  return db
}

export function closeDb(): void {
  open?.db.close()
  open = null
}

/** Run `fn` holding the write lock, so read-modify-write is safe across processes. */
export function transact<T>(fn: (db: DatabaseSync) => T): T {
  const db = getDb()
  if (db.isTransaction) return fn(db)
  db.exec('BEGIN IMMEDIATE')
  try {
    const out = fn(db)
    db.exec('COMMIT')
    return out
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

/** Where v60 and earlier kept connections, if it is still there. It is never read or changed. */
export function findLegacyHome(): string | undefined {
  if (process.env.SAGENT_HOME) return undefined
  const dir = join(homedir(), '.sagent')
  return existsSync(join(dir, 'config.json')) || existsSync(join(dir, 'secrets.json'))
    ? dir
    : undefined
}
