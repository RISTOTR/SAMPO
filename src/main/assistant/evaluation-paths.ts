import { existsSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import type { LauncherOptions } from './launcher'

export function resolveFixturePath(options: LauncherOptions, defaultFileName: string): string {
  const path = options.dbPath ?? join(tmpdir(), defaultFileName)
  if (basename(path) === 'sampo.sqlite3') {
    throw new Error('Refusing to use the real Sampo database path for synthetic fixtures.')
  }
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = path + suffix
    if (existsSync(candidate)) rmSync(candidate)
  }
  return path
}
