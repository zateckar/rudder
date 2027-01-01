import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { acquireDatabaseGuard, applyPendingDatabaseRestore, stageDatabaseRestoreStream } from './database-restore';
import { resolveMigrationsDir } from './paths';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'rudder-restore-'));
  directories.push(directory);
  const path = join(directory, 'live.db');
  const live = new Database(path);
  live.run('PRAGMA journal_mode=WAL');
  live.run('PRAGMA wal_autocheckpoint=0');
  migrate(drizzle(live), { migrationsFolder: resolveMigrationsDir() });
  live.run("INSERT INTO teams (id,name,slug,created_at,updated_at) VALUES ('backup','backup','backup',0,0)");
  const snapshot = join(directory, 'snapshot.db');
  live.run('VACUUM INTO ?', [snapshot]);
  live.run("INSERT INTO teams (id,name,slug,created_at,updated_at) VALUES ('latest','latest','latest',0,0)");
  return { path, live, bytes: readFileSync(snapshot) };
}

function ids(path: string) {
  const db = new Database(path, { readonly: true });
  try { return db.query('SELECT id FROM teams ORDER BY id').all(); }
  finally { db.close(true); }
}

function stageDatabaseRestore(path: string, bytes: Uint8Array) {
  return stageDatabaseRestoreStream(path, new Response(new Uint8Array(bytes)).body!, bytes.length);
}

describe('staged database restoration', () => {
  test('leaves the open database and committed writes untouched until startup', async () => {
    const { path, live, bytes } = fixture();
    try {
      await stageDatabaseRestore(path, bytes);
      expect(live.query('SELECT count(*) AS n FROM teams').get()).toEqual({ n: 2 });
      live.run("INSERT INTO teams (id,name,slug,created_at,updated_at) VALUES ('after-staging','after-staging','after-staging',0,0)");
    } finally { live.close(true); }
    expect(applyPendingDatabaseRestore(path)).toBe(true);
    expect(ids(path)).toEqual([{ id: 'backup' }]);
    expect(ids(`${path}.pre-restore`)).toEqual([{ id: 'after-staging' }, { id: 'backup' }, { id: 'latest' }]);
    expect(applyPendingDatabaseRestore(path)).toBe(false);
  });

  test('recovery snapshot includes transactions left in WAL by an interrupted process', async () => {
    const { path, live, bytes } = fixture();
    const interrupted = join(dirname(path), 'interrupted.db');
    try {
      expect(existsSync(`${path}-wal`)).toBe(true);
      copyFileSync(path, interrupted);
      copyFileSync(`${path}-wal`, `${interrupted}-wal`);
    } finally { live.close(true); }
    await stageDatabaseRestore(interrupted, bytes);
    expect(applyPendingDatabaseRestore(interrupted)).toBe(true);
    expect(ids(interrupted)).toEqual([{ id: 'backup' }]);
    expect(ids(`${interrupted}.pre-restore`)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
  });

  test('rejects an error document, truncated SQLite, and an unrelated SQLite database', async () => {
    const { path, live } = fixture();
    live.close(true);
    for (const bytes of [Buffer.from('<Error>Forbidden</Error>'), Buffer.from('SQLite format 3\0')]) {
      await expect(stageDatabaseRestore(path, bytes)).rejects.toThrow();
      expect(existsSync(`${path}.restore-pending.json`)).toBe(false);
      expect(ids(path)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
    }
    const unrelated = join(dirname(path), 'unrelated.db');
    const db = new Database(unrelated); db.run('CREATE TABLE unrelated (id TEXT)'); db.close(true);
    await expect(stageDatabaseRestore(path, readFileSync(unrelated))).rejects.toThrow('missing Rudder tables');
  });

  test('does not overwrite a pending restore with a second request', async () => {
    const { path, live, bytes } = fixture(); live.close(true);
    await stageDatabaseRestore(path, bytes);
    const marker = readFileSync(`${path}.restore-pending.json`, 'utf8');
    await expect(stageDatabaseRestore(path, bytes)).rejects.toThrow('already pending');
    expect(readFileSync(`${path}.restore-pending.json`, 'utf8')).toBe(marker);
    expect(applyPendingDatabaseRestore(path)).toBe(true);
  });

  test('rejects a database with core table names but incompatible columns', async () => {
    const { path, live } = fixture(); live.close(true);
    const unrelated = join(dirname(path), 'bad-layout.db');
    const db = new Database(unrelated);
    for (const table of ['users', 'teams', 'applications', 'workers']) db.run(`CREATE TABLE ${table} (id TEXT PRIMARY KEY)`);
    db.close(true);
    await expect(stageDatabaseRestore(path, readFileSync(unrelated))).rejects.toThrow();
    expect(existsSync(`${path}.restore-pending.json`)).toBe(false);
    expect(ids(path)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
  });

  test('fails closed if the staged database is changed or disappears', async () => {
    const { path, live, bytes } = fixture(); live.close(true);
    await stageDatabaseRestore(path, bytes);
    const journal = JSON.parse(readFileSync(`${path}.restore-pending.json`, 'utf8'));
    const candidate = join(dirname(path), journal.candidate);
    writeFileSync(candidate, 'modified');
    expect(() => applyPendingDatabaseRestore(path)).toThrow('changed after validation');
    expect(ids(path)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
    rmSync(candidate);
    expect(() => applyPendingDatabaseRestore(path)).toThrow('replacement cannot be verified');
  });

  test('preserves prior recovery and late commits on prepared retry', async () => {
    const { path, live, bytes } = fixture(); live.close(true);
    await stageDatabaseRestore(path, bytes);
    copyFileSync(path, `${path}.pre-restore`);
    const marker = `${path}.restore-pending.json`;
    const journal = JSON.parse(readFileSync(marker, 'utf8')); journal.phase = 'prepared';
    writeFileSync(marker, JSON.stringify(journal));
    const late = new Database(path);
    late.run("INSERT INTO teams (id,name,slug,created_at,updated_at) VALUES ('late','late','late',0,0)");
    late.close(true);
    expect(applyPendingDatabaseRestore(path)).toBe(true);
    expect(ids(path)).toEqual([{ id: 'backup' }]);
    expect(ids(`${path}.pre-restore`)).toEqual([{ id: 'backup' }, { id: 'late' }, { id: 'latest' }]);
    const earlier = readdirSync(dirname(path)).find(name => name.includes('.pre-restore.prior-'));
    expect(ids(join(dirname(path), earlier!))).toEqual([{ id: 'backup' }, { id: 'latest' }]);
  });

  test('an open WAL connection blocks replacement before creating the prepared journal', async () => {
    const { path, live, bytes } = fixture();
    try {
      await stageDatabaseRestore(path, bytes);
      expect(() => applyPendingDatabaseRestore(path)).toThrow();
      expect(JSON.parse(readFileSync(path + '.restore-pending.json','utf8')).phase).toBe('staged');
      live.run("INSERT INTO teams (id,name,slug,created_at,updated_at) VALUES ('late','late','late',0,0)");
    } finally { live.close(true); }
    expect(applyPendingDatabaseRestore(path)).toBe(true);
    expect(ids(path + '.pre-restore')).toContainEqual({ id: 'late' });
  });

  test('competing startup cannot prepare a restore while the instance guard is held', async () => {
    const { path, live, bytes } = fixture();
    const guard = acquireDatabaseGuard(path);
    try {
      await stageDatabaseRestore(path, bytes);
      const child = Bun.spawnSync([process.execPath, '-e',
        "import { acquireDatabaseGuard } from './src/lib/server/database-restore'; acquireDatabaseGuard(process.env.TEST_PATH)"],
        { env: { ...process.env, TEST_PATH: path } });
      expect(child.exitCode).not.toBe(0);
      expect(child.stderr.toString()).toContain('exclusive database guard');
      expect(JSON.parse(readFileSync(path + '.restore-pending.json','utf8')).phase).toBe('staged');
    } finally { live.close(true); guard.close(true); }
    acquireDatabaseGuard(path).close(true);
  });

  test('keeps the journal and candidate intact when post-migration validation fails', async () => {
    const { path, live, bytes } = fixture(); live.close(true);
    await stageDatabaseRestore(path, bytes);
    const markerPath = `${path}.restore-pending.json`;
    const marker = readFileSync(markerPath, 'utf8');
    const candidate = join(dirname(path), JSON.parse(marker).candidate);
    const original = readFileSync(candidate);
    const migrations = join(dirname(path), 'upgraded-migrations');
    cpSync(resolveMigrationsDir(), migrations, { recursive: true });
    const journalPath = join(migrations, 'meta', '_journal.json');
    const journal = JSON.parse(readFileSync(journalPath, 'utf8'));
    const last = journal.entries.at(-1);
    journal.entries.push({ ...last, idx: last.idx + 1, when: last.when + 1, tag: 'incompatible_upgrade' });
    writeFileSync(journalPath, JSON.stringify(journal));
    writeFileSync(join(migrations, 'incompatible_upgrade.sql'), 'ALTER TABLE users RENAME COLUMN full_name TO invalid_name;');

    const priorMigrations = process.env.MIGRATIONS_DIR;
    try {
      process.env.MIGRATIONS_DIR = migrations;
      expect(() => applyPendingDatabaseRestore(path)).toThrow('missing users.full_name');
      expect(readFileSync(markerPath, 'utf8')).toBe(marker);
      expect(readFileSync(candidate).equals(original)).toBe(true);
      expect(ids(path)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
    } finally {
      if (priorMigrations === undefined) delete process.env.MIGRATIONS_DIR;
      else process.env.MIGRATIONS_DIR = priorMigrations;
    }
    expect(applyPendingDatabaseRestore(path)).toBe(true);
  });

  test('recognizes a committed rename interrupted before journal cleanup', async () => {
    const { path, live, bytes } = fixture(); live.close(true);
    await stageDatabaseRestore(path, bytes);
    copyFileSync(path, `${path}.pre-restore`);
    const marker = `${path}.restore-pending.json`;
    const journal = JSON.parse(readFileSync(marker, 'utf8')); journal.phase = 'prepared';
    writeFileSync(marker, JSON.stringify(journal));
    renameSync(join(dirname(path), journal.candidate), path);
    expect(applyPendingDatabaseRestore(path)).toBe(true);
    expect(ids(`${path}.pre-restore`)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
    expect(existsSync(marker)).toBe(false);
  });

  test('restoring a fresh backup drops the source process lease', async () => {
    const { path, live } = fixture();
    live.run('INSERT INTO instance_lease VALUES (1, ?, ?, 1, ?)', ['other', 'backup-host', Date.now()]);
    live.close(true);
    await stageDatabaseRestore(path, readFileSync(path));
    expect(applyPendingDatabaseRestore(path)).toBe(true);
    const restored = new Database(path);
    try { expect(restored.query('SELECT * FROM instance_lease').all()).toEqual([]); }
    finally { restored.close(true); }
  });

  test('rejects journal paths outside the database directory', async () => {
    const { path, live, bytes } = fixture(); live.close(true);
    await stageDatabaseRestore(path, bytes);
    const marker = `${path}.restore-pending.json`;
    const journal = JSON.parse(readFileSync(marker, 'utf8'));
    journal.candidate = `${basename(path)}.restore-../../other.db`;
    writeFileSync(marker, JSON.stringify(journal));
    expect(() => applyPendingDatabaseRestore(path)).toThrow('Invalid database restore journal');
    expect(ids(path)).toEqual([{ id: 'backup' }, { id: 'latest' }]);
  });
});

test('interrupted or length-mismatched downloads leave no journal or partial database', async () => {
  const { path, live, bytes } = fixture();
  live.close(true);
  const files = () => readdirSync(dirname(path)).sort();
  const before = files();
  for (const length of [bytes.length - 1, bytes.length + 1]) {
    await expect(stageDatabaseRestoreStream(path, new Response(bytes).body!, length)).rejects.toThrow('length');
    expect(files()).toEqual(before);
  }
  const interrupted = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(bytes.subarray(0, 100)); },
    pull(controller) { controller.error(new Error('interrupted')); },
  });
  await expect(stageDatabaseRestoreStream(path, interrupted)).rejects.toThrow('interrupted');
  expect(files()).toEqual(before);
});

test('overlapping streams cannot overwrite an accepted restore', async () => {
  const { path, live, bytes } = fixture();
  live.close(true);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const slow = stageDatabaseRestoreStream(path, new ReadableStream({ start(c) { stream = c; } }));
  await stageDatabaseRestore(path, bytes);
  const journal = readFileSync(path + '.restore-pending.json', 'utf8');
  stream.enqueue(bytes);
  stream.close();
  await expect(slow).rejects.toThrow('already pending');
  expect(readFileSync(path + '.restore-pending.json', 'utf8')).toBe(journal);
  expect(readdirSync(dirname(path)).filter(file => file.endsWith('.db') && file.includes('.restore-'))).toHaveLength(1);
});
