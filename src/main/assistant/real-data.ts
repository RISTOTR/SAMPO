import DatabaseConstructor, { type Database } from 'better-sqlite3'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSchemaVersion } from '../storage/migrations'

export type RealDatabaseHandle = {
  database: Database
  path: string
  snapshot: boolean
  close: () => void
}

class NotSampoDatabaseError extends Error {}

// Mirrors the application database configuration without importing the
// Electron-bound module: the development override is honoured first, then the
// macOS application support location that follows the packaged app name.
export function resolveApplicationDatabasePath(): string {
  const override = process.env['SAMPO_DATABASE_PATH']?.trim()
  if (override) return override
  if (process.platform !== 'darwin') {
    throw new Error(
      'Cannot resolve the application database path on this platform; pass --db <path> explicitly.'
    )
  }
  return join(homedir(), 'Library', 'Application Support', 'sampo-desktop', 'sampo.sqlite3')
}

export function openRealDatabaseReadOnly(path: string): RealDatabaseHandle {
  if (!existsSync(path)) {
    throw new Error('Sampo database not found at ' + path)
  }
  try {
    return openReadOnlyConnection(path)
  } catch (error) {
    if (error instanceof NotSampoDatabaseError) throw error
    return openSnapshotFallback(path, error)
  }
}

function openReadOnlyConnection(path: string): RealDatabaseHandle {
  const database = new DatabaseConstructor(path, { readonly: true, fileMustExist: true })
  try {
    database.pragma('foreign_keys = ON')
    database.pragma('busy_timeout = 5000')
    assertSampoSchema(database)
  } catch (error) {
    database.close()
    throw error
  }
  return { database, path, snapshot: false, close: () => database.close() }
}

// When the live database cannot be opened read-only (for example an active
// write-ahead log), copy the database together with its sidecar files into a
// temporary directory and open that consistent snapshot instead. The snapshot
// is disposable and is removed when the handle closes; the live database is
// never opened for writing.
function openSnapshotFallback(path: string, cause: unknown): RealDatabaseHandle {
  const snapshotDirectory = mkdtempSync(join(tmpdir(), 'sampo-real-snapshot-'))
  const snapshotPath = join(snapshotDirectory, 'sampo.sqlite3')
  try {
    copyFileSync(path, snapshotPath)
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = path + suffix
      if (existsSync(sidecar)) copyFileSync(sidecar, snapshotPath + suffix)
    }
  } catch (error) {
    rmSync(snapshotDirectory, { recursive: true, force: true })
    throw new Error(
      'Could not open the Sampo database read-only and could not create a consistent snapshot: ' +
        messageOf(cause) +
        '; ' +
        messageOf(error)
    )
  }
  try {
    const database = new DatabaseConstructor(snapshotPath)
    database.pragma('foreign_keys = ON')
    database.pragma('busy_timeout = 5000')
    assertSampoSchema(database)
    return {
      database,
      path,
      snapshot: true,
      close: () => {
        database.close()
        rmSync(snapshotDirectory, { recursive: true, force: true })
      }
    }
  } catch (error) {
    rmSync(snapshotDirectory, { recursive: true, force: true })
    throw new Error(
      'Could not open the Sampo database read-only: ' +
        messageOf(cause) +
        ' (snapshot fallback failed: ' +
        messageOf(error) +
        ')'
    )
  }
}

function assertSampoSchema(database: Database): void {
  const table = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'transactions'")
    .get()
  if (!table) {
    throw new NotSampoDatabaseError('The file at the given path is not a Sampo database.')
  }
  if (getSchemaVersion(database) < 1) {
    throw new NotSampoDatabaseError('The Sampo database has an unsupported schema version.')
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
