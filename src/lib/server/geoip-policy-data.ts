import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Reader, type CityResponse } from 'maxmind';
import { allCountries } from 'country-region-data';
import { LOCATION_CODE, normalizeLocationSelector } from '#lib/network-access.ts';
import { resolveDataDir } from './paths';
import {
  formatAddress, MAPPED_V4_START, type AddressBits, type GeographicIndex, type Interval,
} from './geo-network-policy';

export const PUBLIC_CITY_DATABASE = 'dbip-city-lite.mmdb';
const LOCAL_CITY_DATABASE = 'GeoLite2-City.mmdb';
const DAILY = 24 * 60 * 60 * 1000;
const RETRY_WITHOUT_DATA = 15 * 60 * 1000;
const MAX_DOWNLOAD_BYTES = 256 * 1024 * 1024;
const V4_END = 1n << 32n;
const DOWNLOAD_URL = 'https://download.db-ip.com/free/dbip-city-lite-';

export type GeographicDataset = {
  index: GeographicIndex;
  buildTime: Date;
  source: 'db-ip' | 'maxmind';
  /** The DB-IP monthly release (`YYYY-MM`) last downloaded while this dataset was active. */
  release?: string;
};
let active: GeographicDataset | undefined;
let loading: Promise<void> | undefined;
let revision = 0;
let started = false;
let fileVersion: string | undefined;

export function geographyRevision() {
  return revision;
}

/** Store millions of bounds without retaining boxed integers and tuples per range. */
class PackedIntervals implements Iterable<Interval> {
  private bounds = new BigUint64Array(8);
  private used = 0;
  private readonly words: number;

  constructor(bits: AddressBits) {
    this.words = bits === 32 ? 1 : 2;
  }

  private get(offset: number) {
    return this.words === 1 ? this.bounds[offset] : (this.bounds[offset] << 64n) | this.bounds[offset + 1];
  }

  private set(offset: number, value: bigint) {
    if (this.words === 1) {
      this.bounds[offset] = value;
    } else {
      this.bounds[offset] = value >> 64n;
      this.bounds[offset + 1] = value;
    }
  }

  append(start: bigint, end: bigint) {
    const last = this.used - this.words;
    if (last >= 0) {
      const bound = this.get(last);
      if (bound === 0n || start <= bound) {
        if (bound !== 0n && end > bound) this.set(last, end);
        return;
      }
    }
    if (this.used === this.bounds.length) {
      const larger = new BigUint64Array(this.bounds.length * 2);
      larger.set(this.bounds);
      this.bounds = larger;
    }
    this.set(this.used, start);
    this.set(this.used + this.words, end);
    this.used += this.words * 2;
  }

  *[Symbol.iterator](): Generator<Interval> {
    for (let offset = 0; offset < this.used; offset += this.words * 2) {
      // 2^128 wraps to zero in the packed representation and can only be an end.
      yield [this.get(offset), this.get(offset + this.words) || (1n << 128n)];
    }
  }
}

function cityReader(buffer: Buffer): Reader<CityResponse> {
  // A bounded cache avoids repeatedly decoding shared country and subdivision fields.
  const cache: [string | number, unknown][] = [];
  const slot = (key: string | number) => Number(key) % 32768;
  const reader = new Reader<CityResponse>(buffer, { cache: {
    get(key) {
      const item = cache[slot(key)];
      return item?.[0] === key ? item[1] : undefined;
    },
    set(key, value: unknown) {
      cache[slot(key)] = [key, value];
    },
  } });
  const { databaseType, buildEpoch } = reader.metadata;
  if (!['DBIP-City-Lite', 'GeoLite2-City', 'GeoIP2-City'].includes(databaseType) || !Number.isFinite(buildEpoch.getTime())) {
    throw new Error('Expected a DB-IP or MaxMind City database.');
  }
  return reader;
}

function regionNameKey(name: string) {
  return name.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
}

const regionCodes = new Map<string, string>();
for (const [, country, regions] of allCountries) {
  for (const [name, suffix] of regions) {
    const key = `${country}:${regionNameKey(name)}`;
    const code = `${country}-${suffix}`;
    if (!LOCATION_CODE.test(code)) continue;
    const existing = regionCodes.get(key);
    regionCodes.set(key, existing !== undefined && existing !== code ? '' : code);
  }
}
// DB-IP uses this first-level UK subdivision. The addressing dataset lists counties.
regionCodes.set('GB:ENGLAND', 'GB-ENG');
regionCodes.set('GB:SCOTLAND', 'GB-SCT');
regionCodes.set('GB:WALES', 'GB-WLS');
regionCodes.set('GB:NORTHERN IRELAND', 'GB-NIR');

export function indexCityDatabase(buffer: Buffer): Promise<GeographicDataset> {
  return indexReader(cityReader(buffer), buffer);
}

async function indexReader(reader: Reader<CityResponse>, buffer: Buffer): Promise<GeographicDataset> {
  const { buildEpoch, ipVersion, databaseType, nodeCount, nodeByteSize, recordSize } = reader.metadata;
  const source = databaseType === 'DBIP-City-Lite' ? 'db-ip' : 'maxmind';
  const index: GeographicIndex = { 32: new Map(), 128: new Map() };
  const labels = new Map<string, string[]>();
  // MMDB search-tree pointers are fixed-width big-endian records. For 28-bit
  // records the middle byte holds the high nibble of each pointer.
  const child = (node: number, right: boolean) => {
    const offset = node * nodeByteSize;
    if (recordSize === 24) return buffer.readUIntBE(offset + (right ? 3 : 0), 3);
    if (recordSize === 32) return buffer.readUInt32BE(offset + (right ? 4 : 0));
    const middle = buffer[offset + 3];
    return right
      ? ((middle & 0xf) << 24) | buffer.readUIntBE(offset + 4, 3)
      : ((middle & 0xf0) << 20) | buffer.readUIntBE(offset, 3);
  };
  let ipv4Root = 0;
  if (ipVersion === 6) {
    // The low IPv6 /96 contains the IPv4 tree.
    for (let i = 0; i < 96 && ipv4Root < nodeCount; i++) ipv4Root = child(ipv4Root, false);
  }
  const mappedEnd = MAPPED_V4_START + V4_END;
  const leaves: [number, string[]][] = [];
  let hasNamedSubdivision = false;
  const families: AddressBits[] = ipVersion === 6 ? [32, 128] : [32];
  for (const bits of families) {
    const ranges = new Map<string, PackedIntervals>();
    index[bits] = ranges;
    const sizes = Array.from({ length: bits + 1 }, (_, depth) => 1n << BigInt(bits - depth));
    const nodes = [bits === 32 ? ipv4Root : 0];
    const starts = [0n];
    const depths = [0];
    let iterations = 0;
    while (nodes.length) {
      if (++iterations % 16384 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      const node = nodes.pop()!;
      let start = starts.pop()!;
      const depth = depths.pop()!;
      if (node === nodeCount) continue;
      const end = start + sizes[depth];
      if (bits === 128 && (end <= V4_END || (start >= MAPPED_V4_START && end <= mappedEnd))) continue;
      if (node < nodeCount) {
        if (depth >= bits) throw new Error('Invalid City database search tree.');
        nodes.push(child(node, true), child(node, false));
        starts.push(start + sizes[depth + 1], start);
        depths.push(depth + 1, depth + 1);
        continue;
      }
      const slot = node % 131072;
      let codes = leaves[slot]?.[0] === node ? leaves[slot][1] : undefined;
      if (!codes) {
        const record = reader.get(formatAddress(start, bits));
        const country = record?.country?.iso_code;
        codes = [];
        if (country && /^[A-Z]{2}$/.test(country)) {
          codes.push(country);
          for (const { iso_code, names } of record.subdivisions ?? []) {
            const label = names?.en;
            const key = `${country}:${label ?? ''}:${iso_code ?? ''}`;
            let subdivisionCodes = labels.get(key);
            if (!subdivisionCodes) {
              const named = label && normalizeLocationSelector(`${country}:${label}`);
              const candidate = `${country}-${iso_code}`;
              const code = iso_code && LOCATION_CODE.test(candidate) ? candidate
                : label && regionCodes.get(`${country}:${regionNameKey(label)}`);
              subdivisionCodes = [named, code].filter((entry): entry is string => !!entry);
              if (named) hasNamedSubdivision = true;
              labels.set(key, subdivisionCodes);
            }
            codes.push(...subdivisionCodes);
          }
        }
        leaves[slot] = [node, codes];
      }
      if (bits === 128 && start < V4_END) start = V4_END;
      for (const code of codes) {
        let intervals = ranges.get(code);
        if (!intervals) ranges.set(code, intervals = new PackedIntervals(bits));
        if (bits === 32 || end <= MAPPED_V4_START || start >= mappedEnd) {
          intervals.append(start, end);
        } else {
          if (start < MAPPED_V4_START) intervals.append(start, MAPPED_V4_START);
          if (end > mappedEnd) intervals.append(mappedEnd, end);
        }
      }
    }
  }
  if ((!index[32].size && !index[128].size) || (source === 'db-ip' && !hasNamedSubdivision)) {
    throw new Error('City database has no usable country or subdivision records.');
  }
  return { index, buildTime: buildEpoch, source };
}

function databasePath(name: string) {
  return join(resolveDataDir(), 'geoip', name);
}

function publish(dataset: GeographicDataset) {
  active = dataset;
  revision++;
}

function loadLocalDatabase(): Promise<void> {
  return loading ??= (async () => {
    for (const name of [LOCAL_CITY_DATABASE, PUBLIC_CITY_DATABASE]) {
      try {
        const path = databasePath(name);
        const info = await stat(path);
        const version = `${path}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
        if (fileVersion === version) return;
        const dataset = await indexCityDatabase(await readFile(path));
        fileVersion = version;
        if (!active || dataset.source !== active.source || dataset.buildTime > active.buildTime) publish(dataset);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.warn(`[geoip] Could not load ${name}.`);
        }
      }
    }
  })().finally(() => { loading = undefined; });
}

export async function geographicDataset() {
  if (!active) await loadLocalDatabase();
  return active;
}

export function availableGeographicDataset() {
  return active;
}

// Countries every complete edition covers. Their absence means a truncated or wrong file.
const SENTINEL_COUNTRIES = ['US', 'DE', 'CN', 'JP', 'BR', 'IN'];

function countryCoverage(index: GeographicIndex): bigint {
  let total = 0n;
  for (const [code, intervals] of index[32]) {
    if (code.length !== 2) continue; // countries are disjoint; subdivisions would double count
    for (const [start, end] of intervals) total += end - start;
  }
  return total;
}

/**
 * The download has no signature, and a well-formed but gutted release would
 * silently change allow and deny decisions. Refuse a release that is missing a
 * major country or covers under 90% of the IPv4 space the installed one did.
 */
export function assertPlausibleUpdate(next: GeographicIndex, current?: GeographicIndex) {
  const missing = SENTINEL_COUNTRIES.find((code) => !next[32].has(code));
  if (missing) throw new Error(`DB-IP database has no IPv4 ranges for ${missing}.`);
  if (current && countryCoverage(next) * 10n < countryCoverage(current) * 9n) {
    throw new Error('DB-IP database covers much less IPv4 space than the installed one.');
  }
}

/** An unsuccessful update leaves the installed file and active index intact. */
export async function installPublicCityDatabase(
  response: Response, path: string, current?: GeographicDataset,
): Promise<GeographicDataset> {
  if (!response.ok || !response.body) throw new Error(`DB-IP returned HTTP ${response.status}.`);
  let size = 0;
  const stream = response.body.pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TransformStream({
    transform(chunk: Uint8Array, controller) {
      size += chunk.byteLength;
      if (size > MAX_DOWNLOAD_BYTES) throw new Error('DB-IP database exceeds the size limit.');
      controller.enqueue(chunk);
    },
  }));
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const input = Readable.fromWeb(stream as unknown as Parameters<typeof Readable.fromWeb>[0]);
    await pipeline(input, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    const buffer = await readFile(temporary);
    const reader = cityReader(buffer);
    if (reader.metadata.databaseType !== 'DBIP-City-Lite') throw new Error('Expected a DB-IP City Lite database.');
    if (current && reader.metadata.buildEpoch <= current.buildTime) return current;
    const dataset = await indexReader(reader, buffer);
    assertPlausibleUpdate(dataset.index, current?.index);
    await rename(temporary, path);
    return dataset;
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function refreshPublicCityDatabase(
  path: string, now: Date, current?: GeographicDataset, request = fetch,
) {
  const month = now.toISOString().slice(0, 7);
  // A release can be built late in the month before the one it is named for, so
  // the build date alone would re-download an unchanged release every day.
  if (current && (current.release === month || current.buildTime.toISOString().startsWith(month))) return current;
  const fetchMonth = (release: string) => request(`${DOWNLOAD_URL}${release}.mmdb.gz`, {
    signal: AbortSignal.timeout(120_000), redirect: 'error',
  });
  let release = month;
  let response = await fetchMonth(release);
  if (response.status === 404) {
    await response.body?.cancel();
    if (current) return current;
    release = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    response = await fetchMonth(release);
  }
  const dataset = await installPublicCityDatabase(response, path, current);
  // Also set on `current` when the release was not newer. Not a new object,
  // which would publish a revision and re-push every worker's routing.
  dataset.release = release;
  return dataset;
}

export function startGeographicRefresh() {
  if (started) return;
  started = true;
  async function refresh() {
    try {
      await loadLocalDatabase();
      if (active?.source === 'maxmind') return;
      const path = databasePath(PUBLIC_CITY_DATABASE);
      const dataset = await refreshPublicCityDatabase(path, new Date(), active);
      if (dataset !== active) {
        publish(dataset);
        // The downloaded archive has already been indexed.
        const info = await stat(path);
        fileVersion = `${path}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
      }
    } catch {
      console.warn('[geoip] Could not refresh DB-IP City Lite. Keeping the last usable dataset.');
    } finally {
      setTimeout(refresh, active ? DAILY : RETRY_WITHOUT_DATA).unref();
    }
  }
  void refresh();
}
