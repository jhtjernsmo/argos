// The on-disk index: one SQLite file per repository in the user's cache folder (never in the repo).

import { createHash } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const SCHEMA_VERSION = 4

const TABLES = ['history_fts', 'section_fts', 'symbol_fts', 'file_fts', 'refs', 'imports', 'symbols', 'files', 'meta']

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS files (
  id INTEGER PRIMARY KEY, path TEXT UNIQUE NOT NULL, hash TEXT NOT NULL, lang TEXT,
  lines INTEGER NOT NULL, churn INTEGER NOT NULL DEFAULT 0, rank REAL NOT NULL DEFAULT 0,
  mtime REAL NOT NULL DEFAULT 0, size INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS symbols (
  id INTEGER PRIMARY KEY, file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  parent_id INTEGER, name TEXT NOT NULL, kind TEXT NOT NULL,
  start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, signature TEXT NOT NULL,
  is_test INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(name);
CREATE INDEX IF NOT EXISTS symbols_file ON symbols(file_id);
CREATE TABLE IF NOT EXISTS refs (
  file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE,
  symbol_id INTEGER, name TEXT NOT NULL, line INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS refs_name ON refs(name);
CREATE INDEX IF NOT EXISTS refs_file ON refs(file_id);
CREATE TABLE IF NOT EXISTS imports (file_id INTEGER NOT NULL REFERENCES files(id) ON DELETE CASCADE, target TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS symbol_fts USING fts5(name, words, path, signature, body, tokenize = 'unicode61 remove_diacritics 2');
-- Markdown sections are searched apart from code, so they never change how code symbols score.
CREATE VIRTUAL TABLE IF NOT EXISTS section_fts USING fts5(name, words, path, signature, body, tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS file_fts USING fts5(path, words, body, tokenize = 'unicode61 remove_diacritics 2');
CREATE VIRTUAL TABLE IF NOT EXISTS history_fts USING fts5(path UNINDEXED, words, tokenize = 'unicode61 remove_diacritics 2');
`

function realPath(dir) {
  try {
    return realpathSync.native(path.resolve(dir))
  } catch {
    return path.resolve(dir)
  }
}

/** Where the index for `root` lives: $ARGOS_CACHE_DIR, $XDG_CACHE_HOME/argos or ~/.cache/argos. */
export function indexPath(root, env = process.env) {
  const base = env.ARGOS_CACHE_DIR || path.join(env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'argos')
  // The real path, so /var/x and /private/var/x (macOS) or a symlinked checkout share one index.
  const id = createHash('sha1').update(realPath(root)).digest('hex').slice(0, 12)
  return path.join(base, `${path.basename(root)}-${id}.db`)
}

/** Opens (or creates) an index. An index from another schema version is rebuilt from scratch. */
export function openIndex(file) {
  if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA synchronous = NORMAL;')
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get()
  const version = hasMeta ? db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() : null
  if (version && Number(version.value) !== SCHEMA_VERSION) {
    for (const t of TABLES) db.exec(`DROP TABLE IF EXISTS ${t}`) // the index is a cache; it is rebuilt below
  }
  db.exec(SCHEMA)
  setMeta(db, 'schema', SCHEMA_VERSION)
  return db
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null
}

export function setMeta(db, key, value) {
  db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, String(value))
}

/** Runs `fn` in one transaction. */
export function transaction(db, fn) {
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}
