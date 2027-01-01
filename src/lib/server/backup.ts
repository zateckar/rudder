import { db, sqlite } from '#lib/db/index.ts';
import { backupConfig } from '#lib/db/schema.ts';
import { decrypt } from '#lib/server/encryption.ts';
import { createHmac } from 'crypto';
import { unlinkSync, existsSync, mkdirSync, chmodSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { resolveDbPath } from './paths';
import { hasPendingDatabaseRestore, stageDatabaseRestoreStream } from './database-restore';

/**
 * The database this backs up, and the scratch directory it stages through.
 *
 * Resolved the same way `#lib/db/index.ts` resolves the file it opens — `DATABASE_URL`
 * first, the directory beside the bundle as a fallback. These used to be
 * `join(__dirname, '../../../data/rudder.db')` outright, which ignored
 * `DATABASE_URL` entirely: on any deployment that pointed it somewhere else,
 * `performBackup` uploaded a file nothing writes to (or failed to copy at all)
 * and `restoreBackup` wrote the downloaded database to a path nothing reads —
 * and then reported success, so the failure only surfaced after a restart, when
 * the data that was supposed to have been restored was still missing.
 *
 * It happened to agree with the shipped docker-compose, whose `DATABASE_URL`
 * resolves to the same `/app/data/rudder.db` the relative path landed on. That
 * is what kept it from being noticed.
 */
const DB_PATH = resolveDbPath(join(dirname(fileURLToPath(import.meta.url)), '../../../data'));
/** Beside the database, so the staging copy is always on the same volume. */
const TEMP_DIR = join(dirname(DB_PATH), 'tmp');
const AZURE_API_VERSION = '2020-10-02';

export function restoreIsPending(): boolean { return hasPendingDatabaseRestore(DB_PATH); }

function getConfig() {
  return db.select().from(backupConfig).get();
}

function formatDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function azureDate(): string {
  return new Date().toUTCString();
}

function buildSharedKeyAuth(
  method: string,
  account: string,
  accessKeyBase64: string,
  path: string,
  headers: Record<string, string>,
  contentLength: number,
  contentType: string,
): string {
  // Canonical headers: lowercase, sorted, trimmed
  const canonicalHeaders = Object.entries(headers)
    .filter(([k]) => k.startsWith('x-ms-'))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}:${v}`)
    .join('\n');

  // StringToSign for SharedKey
  const stringToSign = [
    method,                  // VERB
    '',                      // Content-Encoding
    '',                      // Content-Language
    contentLength > 0 ? String(contentLength) : '', // Content-Length
    '',                      // Content-MD5
    contentType || '',       // Content-Type
    '',                      // Date
    '',                      // If-Modified-Since
    '',                      // If-Match
    '',                      // If-None-Match
    '',                      // If-Unmodified-Since
    '',                      // Range
    canonicalHeaders,        // CanonicalizedHeaders
    `/${account}${path}`,    // CanonicalizedResource
  ].join('\n');

  const key = Buffer.from(accessKeyBase64, 'base64');
  const signature = createHmac('sha256', key).update(stringToSign, 'utf8').digest('base64');
  return `SharedKey ${account}:${signature}`;
}

let uploading = false;
const TRANSFER_TIMEOUT_MS = 30 * 60_000;

export async function performBackup(): Promise<{ success: boolean; message: string }> {
  if (uploading) return { success: false, message: 'A backup is already in progress.' };
  uploading = true;
  try { return await uploadSnapshot(); }
  finally { uploading = false; }
}

async function uploadSnapshot() {
  const config = getConfig();

  if (!config) {
    return { success: false, message: 'Backup not configured' };
  }

  if (!config.enabled) {
    return { success: false, message: 'Backup is disabled' };
  }

  let accessKey: string;
  try {
    accessKey = decrypt(config.accessKey);
  } catch (e: any) {
    const msg = 'Failed to decrypt access key: ' + e.message;
    await updateStatus('failed: ' + msg);
    return { success: false, message: msg };
  }

  // Stage a snapshot to upload from. The snapshot is a full copy of the database,
  // so the directory is private to this process. The mode is applied after
  // creation too, because mkdir ignores it for a directory that already exists.
  const now = new Date();
  // Numeric nonce keeps existing restore name validation compatible.
  const nonce = BigInt('0x' + crypto.randomUUID().replaceAll('-', ''));
  const blobName = `rudder-backup-${formatDate(now)}-${nonce}.db`;
  const tempPath = join(TEMP_DIR, blobName);

  try {
    mkdirSync(TEMP_DIR, { recursive: true, mode: 0o700 });
    chmodSync(TEMP_DIR, 0o700);
    // `VACUUM INTO`, not `copyFileSync`.
    //
    // The database runs in WAL mode (see #lib/db), so committed transactions
    // live in `rudder.db-wal` until a checkpoint moves them across. Copying the
    // main file alone therefore silently omitted every write since the last
    // checkpoint — and a copy taken *during* one is not a consistent snapshot at
    // all, only a file that happens to open. Both produce a backup that restores
    // to something that was never the state of the system.
    //
    // `VACUUM INTO` asks SQLite for the snapshot instead: it reads through the
    // same connection the application writes on, includes the WAL, and writes a
    // single self-contained file, all while other queries keep running.
    sqlite.run('VACUUM INTO ?', [tempPath]);
    // VACUUM INTO creates the file with the process umask, so it is made private
    // explicitly as well as through the directory.
    chmodSync(tempPath, 0o600);
    // Streamed from disk rather than read into memory: a database can be large,
    // and the whole copy used to be held in the heap for the duration of the
    // upload. Only the length is needed up front, for the signature and the
    // Content-Length Azure requires.
    const fileSize = statSync(tempPath).size;
    const account = config.storageAccountName;
    const container = config.containerName;
    const contentType = 'application/octet-stream';
    const date = azureDate();
    const path = `/${container}/${blobName}`;

    const msHeaders: Record<string, string> = {
      'x-ms-blob-type': 'BlockBlob',
      'x-ms-date': date,
      'x-ms-version': AZURE_API_VERSION,
    };

    const auth = buildSharedKeyAuth(
      'PUT',
      account,
      accessKey,
      path,
      msHeaders,
      fileSize,
      contentType,
    );

    const url = `https://${account}.blob.core.windows.net${path}`;

    const response = await fetch(url, {
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      method: 'PUT',
      headers: {
        'Content-Type': contentType,
        'Content-Length': String(fileSize),
        'Authorization': auth,
        ...msHeaders,
      },
      body: Bun.file(tempPath),
    });

    if (!response.ok) {
      const text = await response.text();
      const msg = `Azure upload failed (${response.status}): ${text.substring(0, 200)}`;
      await updateStatus('failed: ' + msg);
      return { success: false, message: msg };
    }

    await db.update(backupConfig).set({
      lastBackupAt: now,
      lastBackupStatus: 'success',
      updatedAt: now,
    });

    return { success: true, message: `Backup uploaded: ${blobName}` };
  } catch (e: any) {
    const msg = 'Backup failed: ' + e.message;
    await updateStatus('failed: ' + msg);
    return { success: false, message: msg };
  } finally {
    // Cleanup temp file
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch { /* ignore cleanup errors */ }
  }
}

async function updateStatus(status: string) {
  try {
    await db.update(backupConfig).set({
      lastBackupStatus: status,
      updatedAt: new Date(),
    });
  } catch { /* ignore */ }
}

export async function listBackups(): Promise<{ name: string; size: number; lastModified: string }[]> {
  const config = getConfig();
  if (!config) throw new Error('Backup not configured');

  let accessKey: string;
  try {
    accessKey = decrypt(config.accessKey);
  } catch {
    throw new Error('Failed to decrypt Azure access key');
  }

  const account = config.storageAccountName;
  const container = config.containerName;
  const seen = new Set<string>();
  const blobs: ReturnType<typeof parseListBlobsXml> = [];
  let marker = '';
  const signal = AbortSignal.timeout(60_000);
  try {
    do {
      const headers = { 'x-ms-date': azureDate(), 'x-ms-version': AZURE_API_VERSION };
      const params = new URLSearchParams({ restype: 'container', comp: 'list', prefix: 'rudder-backup-' });
      if (marker) params.set('marker', marker);
      // Shared Key signs decoded query values in alphabetical key order.
      const resource = '/' + container + [...params.keys()].sort().map(key => '\n' + key + ':' + params.get(key)).join('');
      const auth = buildSharedKeyAuth('GET', account, accessKey, resource, headers, 0, '');
      const url = `https://${account}.blob.core.windows.net/${container}?${params}`;
      const response = await fetch(url, { method: 'GET', signal, headers: { Authorization: auth, ...headers } });
      if (!response.ok) throw new Error(`Azure list failed (${response.status})`);
      const xml = await response.text();
      blobs.push(...parseListBlobsXml(xml));
      const next = /<NextMarker\s*(?:\/>|>([^<]*)<\/NextMarker>)/.exec(xml);
      if (!next && xml.includes('<NextMarker')) throw new Error('Malformed Azure continuation marker');
      marker = (next?.[1] ?? '').replaceAll('&lt;', '<').replaceAll('&gt;', '>')
        .replaceAll('&quot;', '"').replaceAll('&apos;', "'").replaceAll('&amp;', '&');
      if (marker && seen.has(marker)) throw new Error('Repeated Azure continuation marker');
      seen.add(marker);
    } while (marker);
    return blobs.sort((a, b) => Date.parse(b.lastModified) - Date.parse(a.lastModified));
  } catch (error) {
    throw new Error(`Could not list Azure backups: ${(error as Error).message}`);
  }
}

function parseListBlobsXml(xml: string): { name: string; size: number; lastModified: string }[] {
  if (!/<EnumerationResults(?:\s|>)/.test(xml) || !/<\/EnumerationResults\s*>/.test(xml)) {
    throw new Error('Azure returned an unexpected backup listing');
  }
  const blobs: { name: string; size: number; lastModified: string }[] = [];
  const blobRegex = /<Blob>[\s\S]*?<\/Blob>/g;
  let match;
  while ((match = blobRegex.exec(xml)) !== null) {
    const blobXml = match[0];
    const nameMatch = /<Name>(.*?)<\/Name>/.exec(blobXml);
    const sizeMatch = /<Content-Length>(\d+)<\/Content-Length>/.exec(blobXml);
    const dateMatch = /<Last-Modified>(.*?)<\/Last-Modified>/.exec(blobXml);
    if (nameMatch) {
      blobs.push({
        name: nameMatch[1],
        size: sizeMatch ? parseInt(sizeMatch[1]) : 0,
        lastModified: dateMatch ? dateMatch[1] : '',
      });
    }
  }
  return blobs;
}

export async function restoreBackup(blobName: string): Promise<{ success: boolean; message: string }> {
  const config = getConfig();
  if (!config) {
    return { success: false, message: 'Backup not configured' };
  }

  // The blob name is put straight into the request path, so `..` in it would
  // reach a different container in the same storage account. Restores are
  // admin-only, but a restore is also the one operation that overwrites the
  // whole database, and the caller has no business naming anything but a backup.
  if (!/^rudder-backup-[0-9-]+\.db$/.test(blobName)) {
    return {
      success: false,
      message: `"${blobName}" is not a Rudder backup name. Pick one from the list of backups.`,
    };
  }

  let accessKey: string;
  try {
    accessKey = decrypt(config.accessKey);
  } catch (e: any) {
    return { success: false, message: 'Failed to decrypt access key: ' + e.message };
  }

  const account = config.storageAccountName;
  const container = config.containerName;
  const date = azureDate();
  const path = `/${container}/${blobName}`;

  const msHeaders: Record<string, string> = {
    'x-ms-date': date,
    'x-ms-version': AZURE_API_VERSION,
  };

  const auth = buildSharedKeyAuth(
    'GET',
    account,
    accessKey,
    path,
    msHeaders,
    0,
    '',
  );

  const url = `https://${account}.blob.core.windows.net${path}`;

  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(TRANSFER_TIMEOUT_MS),
      method: 'GET',
      headers: {
        'Authorization': auth,
        ...msHeaders,
      },
    });

    if (!response.ok) {
      const text = await response.text();
      return { success: false, message: `Download failed (${response.status}): ${text.substring(0, 200)}` };
    }

    if (!response.body) throw new Error('Backup download has no body');
    const length = response.headers.get('content-length');
    await stageDatabaseRestoreStream(DB_PATH, response.body, length === null ? undefined : Number(length));

    return {
      success: true,
      message: `Backup ${blobName} validated and staged. Restart the server to apply it. The current database will be preserved as a recovery snapshot before replacement.`,
    };
  } catch (e: any) {
    return { success: false, message: 'Restore failed: ' + e.message };
  }
}

export async function testConnection(): Promise<{ success: boolean; message: string }> {
  const config = getConfig();
  if (!config) {
    return { success: false, message: 'Backup not configured' };
  }

  try {
    const blobs = await listBackups();
    return { success: true, message: `Connection successful. Found ${blobs.length} existing backup(s).` };
  } catch (e: any) {
    return { success: false, message: 'Connection test failed: ' + e.message };
  }
}

// ── Scheduler ─────────────────────────────────────────────────────────────────

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

export function startBackupScheduler() {
  // Check on startup if backup is overdue
  setTimeout(async () => {
    try {
      const config = getConfig();
      if (config && config.enabled) {
        const lastBackup = config.lastBackupAt ? new Date(config.lastBackupAt).getTime() : 0;
        if (Date.now() - lastBackup > TWENTY_FOUR_HOURS_MS) {
          console.log('[backup] Running overdue startup backup...');
          const result = await performBackup();
          console.log('[backup] Startup backup result:', result.message);
        }
      }
    } catch (e) {
      console.error('[backup] Startup backup check failed:', e);
    }
  }, 5000); // 5s delay to let DB fully initialize

  // Schedule daily backup
  setInterval(async () => {
    try {
      const config = getConfig();
      if (config && config.enabled) {
        console.log('[backup] Running scheduled daily backup...');
        const result = await performBackup();
        console.log('[backup] Daily backup result:', result.message);
      }
    } catch (e) {
      console.error('[backup] Scheduled backup failed:', e);
    }
  }, TWENTY_FOUR_HOURS_MS);
}
