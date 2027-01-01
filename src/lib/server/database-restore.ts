import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { SQLiteTable } from 'drizzle-orm/sqlite-core';
import * as schema from '../db/schema';
import { resolveMigrationsDir } from './paths';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** Never unlink this sibling. SQLite releases the writer lock even after a crash.
 * The live database itself can be replaced while this handle remains locked. */
export function acquireDatabaseGuard(path: string): Database {
  const guard = new Database(path + '.instance-lock');
  try {
    guard.run('BEGIN IMMEDIATE');
    return guard;
  } catch (cause) {
    guard.close(true);
    throw new Error('Cannot acquire exclusive database guard. Stop the other Rudder instance before startup.', { cause });
  }
}

interface RestoreJournal {
  version: 1;
  candidate: string;
  sha256: string;
  phase: 'staged' | 'prepared';
}

const REQUIRED_TABLES = ['users', 'teams', 'applications', 'workers'];
const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const journalPath = (dbPath: string) => `${dbPath}.restore-pending.json`;
export const hasPendingDatabaseRestore = (dbPath: string): boolean => existsSync(journalPath(dbPath));
function checksum(path: string): string {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(256 * 1024);
  const fd = openSync(path, 'r');
  try {
    let count: number;
    while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest('hex');
  } finally { closeSync(fd); }
}

function syncDirectory(path: string): void {
  // Windows does not expose directory fsync through Node's filesystem API.
  if (process.platform === 'win32') return;
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeDurably(path: string, data: string | Uint8Array): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

function saveJournal(dbPath: string, journal: RestoreJournal): void {
  const path = journalPath(dbPath);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeDurably(temporary, JSON.stringify(journal));
    renameSync(temporary, path);
    syncDirectory(dirname(dbPath));
  } finally {
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

/** Opens a standalone snapshot read-only, before any live file is touched. */
export function validateRestoreDatabase(path: string, requireCurrentSchema = true): void {
  const header = Buffer.alloc(MAGIC.length);
  const fd = openSync(path, 'r');
  try {
    if (readSync(fd, header, 0, header.length, 0) !== header.length || !header.equals(MAGIC)) {
      throw new Error('Backup is not a SQLite database (wrong header)');
    }
  } finally { closeSync(fd); }
  const candidate = new Database(path, { readonly: true, create: false });
  try {
    const result = candidate.query('PRAGMA integrity_check').all() as Record<string, unknown>[];
    if (result.length !== 1 || Object.values(result[0])[0] !== 'ok') {
      throw new Error('Backup failed SQLite integrity checking');
    }
    const tables = new Set(
      (candidate.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])
        .map((row) => row.name),
    );
    const missing = REQUIRED_TABLES.filter((table) => !tables.has(table));
    if (missing.length) throw new Error(`Backup is missing Rudder tables: ${missing.join(', ')}`);
    if (requireCurrentSchema) {
      for (const table of Object.values(schema)) {
        if (!is(table, SQLiteTable)) continue;
        const name = getTableName(table);
        const present = new Set((candidate.query(`PRAGMA table_info("${name}")`).all() as { name: string }[]).map((row) => row.name));
        const absent = Object.values(getTableColumns(table)).filter((column) => !present.has(column.name));
        if (absent.length) throw new Error(`Backup has an incompatible schema: missing ${name}.${absent[0].name}`);
      }
    }
  } finally { candidate.close(true); }
}

/** Upgrade only the isolated candidate; malformed existing tables cannot pass. */
function prepareRestoreDatabase(path: string): void {
  validateRestoreDatabase(path, false);
  const candidate = new Database(path, { readwrite: true, create: false });
  try {
    candidate.run('PRAGMA journal_mode = DELETE');
    migrate(drizzle(candidate, { schema }), { migrationsFolder: resolveMigrationsDir() });
    // The backup's process never owned this installation. A recent or
    // future-dated heartbeat must not prevent startup after replacement.
    candidate.run('DELETE FROM instance_lease');
  } finally { candidate.close(true); }
  validateRestoreDatabase(path);
  const fd = openSync(path, 'r+');
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function requireNoRestore(dbPath: string): void {
  if (hasPendingDatabaseRestore(dbPath)) {
    throw new Error('A database restore is already pending. Restart the server to apply it first.');
  }
}

/** Stage Azure chunks directly on the database volume. The journal owns only a complete, validated file. */
export async function stageDatabaseRestoreStream(
  dbPath: string, body: ReadableStream<Uint8Array>, length?: number,
): Promise<void> {
  const candidate = `${basename(dbPath)}.restore-${randomUUID()}.db`;
  const path = join(dirname(dbPath), candidate);
  const reader = body.getReader();
  let created = false;
  let publishing = false;
  try {
    requireNoRestore(dbPath);
    mkdirSync(dirname(dbPath), { recursive: true });
    const fd = openSync(path, 'wx', 0o600);
    created = true;
    try {
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (length !== undefined && received > length) throw new Error('Backup exceeds advertised length');
        writeFileSync(fd, value);
      }
      if (length !== undefined && received !== length) throw new Error('Backup length mismatch');
      fsyncSync(fd);
    } finally { closeSync(fd); }

    // Another request could have finished during a read. No await through publication.
    requireNoRestore(dbPath);
    prepareRestoreDatabase(path);
    const sha256 = checksum(path);
    publishing = true;
    saveJournal(dbPath, { version: 1, candidate, sha256, phase: 'staged' });
  } finally {
    // A directory sync may fail after the journal rename. Leave that candidate for startup.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
    if (created && (!publishing || !hasPendingDatabaseRestore(dbPath))) unlinkSync(path);
  }
}

function readJournal(dbPath: string): RestoreJournal {
  const value = JSON.parse(readFileSync(journalPath(dbPath), 'utf8')) as RestoreJournal;
  const prefix = `${basename(dbPath)}.restore-`;
  if (value.version !== 1 || typeof value.candidate !== 'string' ||
      !value.candidate.startsWith(prefix) ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db$/.test(value.candidate.slice(prefix.length)) ||
      !/^[0-9a-f]{64}$/.test(value.sha256) ||
      (value.phase !== 'staged' && value.phase !== 'prepared')) {
    throw new Error('Invalid database restore journal. Refusing to replace the database.');
  }
  return value;
}

/** Keep the current journal/candidate pair usable until the new pair is durable. */
function preparePendingCandidate(dbPath: string, journal: RestoreJournal, path: string): string {
  const candidate = `${basename(dbPath)}.restore-${randomUUID()}.db`;
  const copy = join(dirname(dbPath), candidate);
  let publishing = false;
  try {
    copyFileSync(path, copy, constants.COPYFILE_EXCL);
    prepareRestoreDatabase(copy);
    const sha256 = checksum(copy);
    if (sha256 === journal.sha256) return path;

    // If publishing throws after the rename, startup may already own the copy.
    publishing = true;
    saveJournal(dbPath, { ...journal, candidate, sha256 });
    journal.candidate = candidate;
    journal.sha256 = sha256;
    unlinkSync(path);
    return copy;
  } finally {
    if (!publishing && existsSync(copy)) unlinkSync(copy);
  }
}

/**
 * Startup-only: call before the application's SQLite connection is opened.
 * The journal makes replacement resumable across interruption at any rename.
 */
export function applyPendingDatabaseRestore(dbPath: string): boolean {
  const marker = journalPath(dbPath);
  if (!existsSync(marker)) return false;
  const journal = readJournal(dbPath);
  let path = join(dirname(dbPath), journal.candidate);
  const recovery = `${dbPath}.pre-restore`;

  if (!existsSync(path)) {
    // An atomic rename completed, but the process stopped before removing the
    // marker. Never apply it again or replace the recovery snapshot in this case.
    if (journal.phase !== 'prepared' || !existsSync(dbPath) || checksum(dbPath) !== journal.sha256) {
      throw new Error('Pending restore file is missing and replacement cannot be verified.');
    }
    validateRestoreDatabase(dbPath, false);
    validateRestoreDatabase(recovery, false);
    unlinkSync(marker);
    syncDirectory(dirname(dbPath));
    return true;
  }

  if (checksum(path) !== journal.sha256) throw new Error('Pending restore file changed after validation.');
  // A new application version may have shipped between staging and restart.
  // Recheck its migrations on the candidate, before altering the live file.
  path = preparePendingCandidate(dbPath, journal, path);

  // Candidate presence proves the atomic rename has not occurred. Legacy
  // processes could have committed after the first snapshot was prepared.
  const retry = journal.phase === 'prepared';
  if (retry) validateRestoreDatabase(recovery, false);
  {
    if (!existsSync(dbPath)) throw new Error('Cannot preserve the current database: it is missing.');
    const previous = `${recovery}.${randomUUID()}.tmp`;
    // VACUUM reads committed WAL transactions too. Closing this temporary
    // connection before replacement also finishes SQLite's normal checkpoint.
    try {
      const current = new Database(dbPath, { readwrite: true, create: false });
      try {
        // Checkpoint WAL and refuse replacement if even a pre-guard release
        // still holds the database. Never unlink another connection's WAL.
        const mode = current.query('PRAGMA journal_mode = DELETE').get() as { journal_mode: string };
        if (mode.journal_mode !== 'delete') throw new Error('Cannot obtain exclusive restore access.');
        current.run('VACUUM INTO ?', [previous]);
      }
      finally { current.close(true); }
      validateRestoreDatabase(previous, false);
      const fd = openSync(previous, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      if (retry && checksum(previous) !== checksum(recovery)) {
        const earlier = recovery + '.prior-' + randomUUID();
        copyFileSync(recovery, earlier, constants.COPYFILE_EXCL);
        const copy = openSync(earlier, 'r+');
        try { fsyncSync(copy); } finally { closeSync(copy); }
        syncDirectory(dirname(dbPath));
      }
      renameSync(previous, recovery);
      syncDirectory(dirname(dbPath));
    } finally { if (existsSync(previous)) unlinkSync(previous); }
    journal.phase = 'prepared';
    saveJournal(dbPath, journal);
  }
  if (existsSync(dbPath + '-wal') || existsSync(dbPath + '-shm')) {
    throw new Error('Database sidecars remain after checkpoint. Stop all connections before restoring.');
  }
  renameSync(path, dbPath);
  syncDirectory(dirname(dbPath));
  unlinkSync(marker);
  syncDirectory(dirname(dbPath));
  return true;
}
